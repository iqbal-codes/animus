import { createInterface } from "node:readline";

export async function runStdioMcpBridge(url: string, token: string): Promise<void> {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: trimmed,
      });

      const body = await response.text();
      if (body.trim().length > 0) {
        // Handle JSON or SSE data lines cleanly
        if (body.trim().startsWith("{") || body.trim().startsWith("[")) {
          process.stdout.write(`${body.trim()}\n`);
        } else {
          for (const sseLine of body.split(/\r?\n/)) {
            if (sseLine.startsWith("data:")) {
              const payload = sseLine.slice(5).trim();
              if (payload) {
                process.stdout.write(`${payload}\n`);
              }
            }
          }
        }
      }
    } catch (error) {
      let id: unknown = null;
      try {
        const parsed = JSON.parse(trimmed) as { id?: unknown };
        id = parsed.id ?? null;
      } catch {
        // Ignore malformed input id
      }
      const errResp = {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
      process.stdout.write(`${JSON.stringify(errResp)}\n`);
    }
  }
}
