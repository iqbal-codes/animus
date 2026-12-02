import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const ANIMUS_SYSTEMD_SERVICE_NAME = "animus-daemon.service";

export interface SystemdInstallOptions {
  execCommand: string;
  execArgs: string[];
  homeDir: string;
  workingDir?: string;
  unitDir?: string;
  skipSystemctl?: boolean;
}

export interface SystemdServiceStatus {
  supported: boolean;
  unitPath: string;
  installed: boolean;
  enabled: boolean;
  active: boolean;
  statusSummary: string;
}

function escapeSystemdArg(arg: string): string {
  if (/[\s"\\]/.test(arg)) {
    return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return arg;
}

export function resolveSystemdUserUnitPath(unitDirOverride?: string): string {
  const baseDir =
    unitDirOverride ??
    (process.env["XDG_CONFIG_HOME"]
      ? join(process.env["XDG_CONFIG_HOME"], "systemd", "user")
      : join(homedir(), ".config", "systemd", "user"));
  return join(resolve(baseDir), ANIMUS_SYSTEMD_SERVICE_NAME);
}

export function generateSystemdUnit(options: {
  execCommand: string;
  execArgs: string[];
  homeDir: string;
  workingDir?: string;
  pathEnv?: string;
}): string {
  const execStart = [options.execCommand, ...options.execArgs].map(escapeSystemdArg).join(" ");
  const pathEnv = options.pathEnv ?? process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
  const lines = [
    "[Unit]",
    "Description=Animus Local Software Factory Daemon",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    ...(options.workingDir ? [`WorkingDirectory=${resolve(options.workingDir)}`] : []),
    `Environment="ANIMUS_HOME=${resolve(options.homeDir)}"`,
    `Environment="PATH=${pathEnv}"`,
    "Restart=on-failure",
    "RestartSec=3",
    "StandardOutput=journal",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return lines.join("\n");
}

function runSystemctl(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const proc = Bun.spawnSync(["systemctl", "--user", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      ok: proc.exitCode === 0,
      stdout: proc.stdout.toString().trim(),
      stderr: proc.stderr.toString().trim(),
    };
  } catch (error) {
    return {
      ok: false,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

export function getSystemdServiceStatus(unitDirOverride?: string): SystemdServiceStatus {
  const unitPath = resolveSystemdUserUnitPath(unitDirOverride);
  const installed = existsSync(unitPath);
  if (process.platform !== "linux") {
    return {
      supported: false,
      unitPath,
      installed,
      enabled: false,
      active: false,
      statusSummary: `Unsupported platform (${process.platform})`,
    };
  }
  if (!Bun.which("systemctl")) {
    return {
      supported: false,
      unitPath,
      installed,
      enabled: false,
      active: false,
      statusSummary: "systemctl not found",
    };
  }
  if (!installed) {
    return {
      supported: true,
      unitPath,
      installed: false,
      enabled: false,
      active: false,
      statusSummary: "not installed",
    };
  }

  const enabledCheck = runSystemctl(["is-enabled", ANIMUS_SYSTEMD_SERVICE_NAME]);
  const activeCheck = runSystemctl(["is-active", ANIMUS_SYSTEMD_SERVICE_NAME]);
  const enabled = enabledCheck.ok && enabledCheck.stdout === "enabled";
  const active = activeCheck.ok && activeCheck.stdout === "active";

  return {
    supported: true,
    unitPath,
    installed: true,
    enabled,
    active,
    statusSummary: `${active ? "active" : activeCheck.stdout || "inactive"} (${enabled ? "enabled" : enabledCheck.stdout || "disabled"})`,
  };
}

export function installSystemdUserService(options: SystemdInstallOptions): {
  unitPath: string;
  unitContent: string;
  activated: boolean;
  message: string;
} {
  if (process.platform !== "linux" && !options.skipSystemctl) {
    throw new Error(`systemd --user is only supported on Linux (current: ${process.platform}).`);
  }

  const unitPath = resolveSystemdUserUnitPath(options.unitDir);
  const unitContent = generateSystemdUnit({
    execCommand: options.execCommand,
    execArgs: options.execArgs,
    homeDir: options.homeDir,
    workingDir: options.workingDir,
  });

  mkdirSync(dirname(unitPath), { recursive: true });
  writeFileSync(unitPath, unitContent, "utf8");

  if (options.skipSystemctl) {
    return {
      unitPath,
      unitContent,
      activated: false,
      message: `Wrote systemd user unit to ${unitPath} (systemctl skipped).`,
    };
  }

  const reload = runSystemctl(["daemon-reload"]);
  if (!reload.ok) {
    throw new Error(`systemctl --user daemon-reload failed: ${reload.stderr || reload.stdout}`);
  }

  const enable = runSystemctl(["enable", "--now", ANIMUS_SYSTEMD_SERVICE_NAME]);
  if (!enable.ok) {
    throw new Error(
      `systemctl --user enable --now ${ANIMUS_SYSTEMD_SERVICE_NAME} failed: ${enable.stderr || enable.stdout}`,
    );
  }

  return {
    unitPath,
    unitContent,
    activated: true,
    message: `Installed and started ${ANIMUS_SYSTEMD_SERVICE_NAME} at ${unitPath}.`,
  };
}

export function uninstallSystemdUserService(options?: {
  unitDir?: string;
  skipSystemctl?: boolean;
}): { unitPath: string; removed: boolean } {
  const unitPath = resolveSystemdUserUnitPath(options?.unitDir);

  if (!options?.skipSystemctl && process.platform === "linux" && Bun.which("systemctl")) {
    runSystemctl(["disable", "--now", ANIMUS_SYSTEMD_SERVICE_NAME]);
  }

  let removed = false;
  if (existsSync(unitPath)) {
    unlinkSync(unitPath);
    removed = true;
  }

  if (!options?.skipSystemctl && process.platform === "linux" && Bun.which("systemctl")) {
    runSystemctl(["daemon-reload"]);
  }

  return { unitPath, removed };
}
