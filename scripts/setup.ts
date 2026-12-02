#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// One-shot local bootstrap: dependencies, env files, Postgres, schema, seed.
// Every step is idempotent, so re-running `bun run setup` after a schema change
// or `docker compose down` is safe.
const ROOT = join(import.meta.dir, "..");

type RunOptions = { allowFailure?: boolean; env?: NodeJS.ProcessEnv };

function run(label: string, cmd: string[], { allowFailure = false, env }: RunOptions = {}) {
  console.log(`\n[setup] ${label}`);
  const result = Bun.spawnSync(cmd, {
    cwd: ROOT,
    env,
    stdio: ["inherit", "inherit", "inherit"],
  });

  if (result.exitCode !== 0 && !allowFailure) {
    console.error(`[setup] ${cmd.join(" ")} exited with code ${result.exitCode}`);
    console.error("[setup] fix the error above, then run `bun run setup` again.");
    process.exit(result.exitCode ?? 1);
  }

  return result.exitCode === 0;
}

function configureRunDatabase(
  compose: string[],
  env: NodeJS.ProcessEnv & { POSTGRES_PASSWORD: string; POSTGRES_DB: string },
): string {
  const result = Bun.spawnSync([...compose, "port", "postgres", "5432"], {
    cwd: ROOT,
    env,
    stderr: "inherit",
  });
  const port = result.stdout
    .toString()
    .trim()
    .match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  if (result.exitCode !== 0 || !port) {
    throw new Error("Could not resolve the Run workspace's Postgres port.");
  }

  const password = encodeURIComponent(env.POSTGRES_PASSWORD);
  const database = encodeURIComponent(env.POSTGRES_DB);
  const databaseUrl = `postgresql://postgres:${password}@127.0.0.1:${port}/${database}`;
  const envPath = join(ROOT, "apps/server/.env.local");
  const previous = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const otherValues = previous.replace(
    /^[ \t]*(?:export[ \t]+)?DATABASE_URL[ \t]*=.*(?:\r?\n|$)/gm,
    "",
  );
  const separator = otherValues && !otherValues.endsWith("\n") ? "\n" : "";
  writeFileSync(envPath, `${otherValues}${separator}DATABASE_URL=${databaseUrl}\n`, {
    mode: 0o600,
  });
  return databaseUrl;
}

// A fresh clone has no workspace links yet; `bun install` also runs env init and
// Varlock codegen through the root postinstall hook.
if (!existsSync(join(ROOT, "node_modules"))) {
  run("Installing workspace dependencies", ["bun", "install"]);
}

// Idempotent: existing .env files are kept, a committed secret placeholder is
// replaced with a generated value.
run("Preparing app env files", ["bun", "scripts/env-init.ts"]);

if (!Bun.which("docker")) {
  console.error("[setup] docker is required to start the bundled Postgres.");
  console.error(
    "[setup] install Docker, or point DATABASE_URL in apps/server/.env at your own Postgres.",
  );
  process.exit(1);
}

if (!run("Checking Docker Compose", ["docker", "compose", "version"], { allowFailure: true })) {
  console.error("[setup] Docker Compose v2 is required (`docker compose version` failed).");
  process.exit(1);
}

if (!run("Checking the Docker daemon", ["docker", "info"], { allowFailure: true })) {
  console.error(
    "[setup] the Docker daemon is not reachable; start Docker and run `bun run setup` again.",
  );
  process.exit(1);
}

const runId = process.env.ANIMUS_RUN_ID;
const compose = runId ? ["docker", "compose", "--project-name", runId] : ["docker", "compose"];
const composeEnv = runId
  ? {
      ...process.env,
      ANIMUS_POSTGRES_PORT_MAPPING: "127.0.0.1::5432",
      POSTGRES_DB: process.env.POSTGRES_DB || "app",
      POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || "password",
    }
  : undefined;

// --wait blocks until the Postgres health check passes, so the schema push
// starts against a ready database.
run("Starting Postgres", [...compose, "up", "-d", "--wait", "postgres"], { env: composeEnv });
const databaseEnv = composeEnv
  ? { ...process.env, DATABASE_URL: configureRunDatabase(compose, composeEnv) }
  : undefined;

// Migrations are still empty in this template, so push applies the schema
// directly. It is a no-op once the database is in sync.
run("Applying the database schema", ["bun", "run", "db:push"], { env: databaseEnv });

run("Seeding 53 deterministic customers", ["bun", "run", "db:seed"], { env: databaseEnv });

console.log(`
[setup] ready.
  web     http://localhost:3001
  api     http://localhost:3000

[setup] start development with: bun run dev
`);
