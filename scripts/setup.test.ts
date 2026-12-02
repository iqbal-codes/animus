import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

test("Run setup uses its own published Postgres port when 5432 is occupied", () => {
  const root = mkdtempSync(join(tmpdir(), "animus-run-setup-"));
  try {
    for (const dir of ["bin", "scripts", "node_modules", "apps/server"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    cpSync(join(import.meta.dir, "setup.ts"), join(root, "scripts/setup.ts"));
    writeFileSync(join(root, "apps/server/.env.local"), "UPLOAD_DIR=./uploads\n");
    writeFileSync(
      join(root, "bin/docker"),
      `#!/bin/sh
case "$*" in
  "info"|"compose version") exit 0 ;;
  "compose --project-name run_regression up -d --wait postgres")
    [ "$ANIMUS_POSTGRES_PORT_MAPPING" = '127.0.0.1::5432' ] && exit 0 ;;
  "compose --project-name run_regression port postgres 5432")
    echo '127.0.0.1:43210'
    exit 0 ;;
esac
echo 'port is already allocated' >&2
exit 1
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(root, "bin/bun"),
      `#!/bin/sh
case "$*" in
  "scripts/env-init.ts") exit 0 ;;
  "run db:push"|"run db:seed") printf '%s %s\\n' "$2" "$DATABASE_URL" >> database-commands ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    const result = Bun.spawnSync([process.execPath, "scripts/setup.ts"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`,
        ANIMUS_RUN_ID: "run_regression",
        POSTGRES_DB: "app",
        POSTGRES_PASSWORD: "example_password",
      },
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);

    const url = "postgresql://postgres:example_password@127.0.0.1:43210/app";
    expect(readFileSync(join(root, "database-commands"), "utf8")).toBe(
      `db:push ${url}\ndb:seed ${url}\n`,
    );
    expect(readFileSync(join(root, "apps/server/.env.local"), "utf8")).toBe(
      `UPLOAD_DIR=./uploads\nDATABASE_URL=${url}\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
