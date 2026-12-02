import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import type { WorkspaceConfig } from "../config/schema.ts";

export async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => rejectPort(new Error("Failed to allocate free TCP port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else resolvePort(port);
      });
    });
  });
}

export interface RunningPreview {
  runId: string;
  port: number;
  previewUrl: string;
  pid: number;
  process: ChildProcess;
  logs: string[];
}

function killDetachedProcess(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return;
  try {
    if (child.pid !== undefined) {
      process.kill(-child.pid, "SIGTERM");
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore already exited
    }
  }
}

export class WorkspaceHookSupervisor {
  private readonly activePreviews = new Map<string, RunningPreview>();

  async runSetupHook(options: {
    worktreePath: string;
    runId: string;
    workspace: WorkspaceConfig;
    env: Record<string, string>;
  }): Promise<{ ran: boolean; output: string }> {
    const cmd = options.workspace.hooks.setup;
    if (!cmd) {
      return { ran: false, output: "" };
    }
    const output = await this.execShellCommand(cmd, options.worktreePath, {
      ...options.env,
      ANIMUS_RUN_ID: options.runId,
    });
    return { ran: true, output };
  }

  async runPauseHook(
    options: Parameters<WorkspaceHookSupervisor["runSetupHook"]>[0],
  ): Promise<void> {
    this.stopPreview(options.runId);
    const command = options.workspace.hooks.pause;
    if (command) {
      await this.execShellCommand(command, options.worktreePath, {
        ...options.env,
        ANIMUS_RUN_ID: options.runId,
      });
    }
  }

  async runTeardownHook(options: {
    worktreePath: string;
    runId: string;
    workspace: WorkspaceConfig;
    env: Record<string, string>;
  }): Promise<void> {
    this.stopPreview(options.runId);
    const cmd = options.workspace.hooks.teardown;
    if (!cmd) return;
    await this.execShellCommand(cmd, options.worktreePath, {
      ...options.env,
      ANIMUS_RUN_ID: options.runId,
    });
  }

  async startPreview(options: {
    runId: string;
    worktreePath: string;
    workspace: WorkspaceConfig;
    env: Record<string, string>;
  }): Promise<{ previewUrl: string; port: number }> {
    const existing = this.activePreviews.get(options.runId);
    if (existing && existing.process.exitCode === null) {
      return { previewUrl: existing.previewUrl, port: existing.port };
    }

    const previewCfg = options.workspace.hooks.preview;
    if (!previewCfg) {
      throw new Error(
        "No `workspace.hooks.preview` is configured in .animus/factory.yaml for this Factory.",
      );
    }

    const port = await allocateFreePort();
    const apiPort = await allocateFreePort();
    const previewUrl = (previewCfg.ready_url ?? `http://127.0.0.1:${port}`)
      .replaceAll("$ANIMUS_PORT", String(port))
      .replaceAll("${ANIMUS_PORT}", String(port))
      .replaceAll("$ANIMUS_API_PORT", String(apiPort))
      .replaceAll("${ANIMUS_API_PORT}", String(apiPort));

    const child = spawn("sh", ["-c", previewCfg.command], {
      cwd: options.worktreePath,
      env: {
        ...options.env,
        ANIMUS_RUN_ID: options.runId,
        ANIMUS_PORT: String(port),
        ANIMUS_API_PORT: String(apiPort),
        PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    const logs: string[] = [];
    const appendLog = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      logs.push(text);
      if (logs.length > 200) logs.shift();
    };
    child.stdout?.on("data", appendLog);
    child.stderr?.on("data", appendLog);

    const record: RunningPreview = {
      runId: options.runId,
      port,
      previewUrl,
      pid: child.pid ?? -1,
      process: child,
      logs,
    };
    this.activePreviews.set(options.runId, record);

    // Wait for ready_url if provided, else small readiness grace check
    const deadline = Date.now() + previewCfg.timeout_seconds * 1000;
    if (previewCfg.ready_url) {
      let ready = false;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          this.activePreviews.delete(options.runId);
          throw new Error(
            `Preview hook exited early with code ${child.exitCode}.\nLogs:\n${logs.join("")}`,
          );
        }
        try {
          const res = await fetch(previewUrl, { signal: AbortSignal.timeout(1500) });
          if (res.status < 500) {
            ready = true;
            break;
          }
        } catch {
          // Not ready yet
        }
        await Bun.sleep(200);
      }
      if (!ready) {
        this.stopPreview(options.runId);
        throw new Error(
          `Preview hook timed out after ${previewCfg.timeout_seconds}s waiting for ${previewUrl}.\nLogs:\n${logs.join("")}`,
        );
      }
    } else {
      await Bun.sleep(300);
      if (child.exitCode !== null) {
        this.activePreviews.delete(options.runId);
        throw new Error(
          `Preview hook exited early with code ${child.exitCode}.\nLogs:\n${logs.join("")}`,
        );
      }
    }

    return { previewUrl, port };
  }

  getPreview(runId: string): RunningPreview | undefined {
    return this.activePreviews.get(runId);
  }

  stopPreview(runId: string): boolean {
    const running = this.activePreviews.get(runId);
    if (!running) return false;
    killDetachedProcess(running.process);
    this.activePreviews.delete(runId);
    return true;
  }

  stopAll(): void {
    for (const runId of [...this.activePreviews.keys()]) {
      this.stopPreview(runId);
    }
  }

  private async execShellCommand(
    command: string,
    cwd: string,
    env: Record<string, string>,
  ): Promise<string> {
    const proc = Bun.spawn(["sh", "-c", command], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    if (exitCode !== 0) {
      throw new Error(
        `Workspace hook failed (exit ${exitCode}): ${command}\n${stderr || stdout}`.trim(),
      );
    }
    return stdout.trim();
  }
}
