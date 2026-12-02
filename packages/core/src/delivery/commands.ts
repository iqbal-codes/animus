export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type DeliveryCommand = (
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  input?: string,
) => Promise<CommandResult>;

export const runDeliveryCommand: DeliveryCommand = async (argv, cwd, env, input) => {
  const child = Bun.spawn(argv, {
    cwd,
    env: { ...process.env, ...env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(60_000),
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

export class DeliveryCommandError extends Error {
  constructor(
    readonly result: CommandResult,
    operation: string,
  ) {
    super(
      `${operation} failed${
        result.stderr.trim()
          ? `: ${result.stderr
              .trim()
              .replace(/https?:\/\/[^/@\s]+@/g, "https://[redacted]@")
              .slice(0, 1_500)}`
          : "."
      }`,
    );
  }
}

export function commandOutput(result: CommandResult, operation: string): string {
  if (result.exitCode !== 0) throw new DeliveryCommandError(result, operation);
  return result.stdout;
}
