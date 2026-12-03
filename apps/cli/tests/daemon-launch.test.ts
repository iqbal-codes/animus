import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "bun:test";

it("starts and restarts a daemon using the bundled CLI", async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), "animus-bundled-cli-"));
  const bundlePath = join(tmpHome, "dist", "index.js");
  const statePath = join(tmpHome, "daemon.json");
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, bundlePath, "daemon", ...args], {
      cwd: tmpHome,
      env: { ...process.env, ANIMUS_HOME: tmpHome, ANIMUS_DISABLE_NOTIFICATIONS: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
    return stdout;
  };

  try {
    await Bun.build({
      entrypoints: [resolve(import.meta.dir, "../src/index.ts")],
      outdir: join(tmpHome, "dist"),
      target: "bun",
    });
    expect(await run("start")).toContain("Animus daemon running at http://127.0.0.1:");
    expect(await run("status")).toContain("Animus daemon running at http://127.0.0.1:");
    expect(await run("restart")).toContain("Animus daemon restarted at http://127.0.0.1:");
    expect(await run("status")).toContain("Animus daemon running at http://127.0.0.1:");
  } finally {
    if (existsSync(statePath)) {
      await run("stop");
      for (let attempt = 0; attempt < 50 && existsSync(statePath); attempt++) {
        await Bun.sleep(20);
      }
    }
    rmSync(tmpHome, { recursive: true, force: true });
  }
}, 15_000);
