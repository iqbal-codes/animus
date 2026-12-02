# CLI-First Local Daemon Engine with SQLite and Thin UI Clients

Animus v1 runs as a local TypeScript/Bun CLI and background daemon backed by embedded SQLite, exposing a local HTTP and streaming API that both CLI commands and future Tauri desktop or web clients consume. Although this repository was initialized from a full-stack web/Postgres/Better Auth monorepo boilerplate, decoupling the headless CLI runtime removes Docker and login overhead for single-machine local factories while preserving a clean client-server boundary for desktop UIs and future remote execution.

## Considered Options

- **Embedded Tauri + Bun sidecar or Web/Postgres monolith**: Rejected for v1 because coupling execution to a UI shell or Dockerized Postgres slows headless CLI iteration and complicates local-first setup.
- **Pure Rust CLI daemon**: Rejected because TypeScript/Bun maximizes reuse of the existing monorepo packages, Zod schemas, Drizzle ORM, and ACP TypeScript ecosystem.
