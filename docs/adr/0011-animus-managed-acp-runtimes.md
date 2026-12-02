# Animus-Managed ACP Adapter Runtimes

Animus acts as an Agent Client Protocol (ACP) client and installs its own isolated, version-pinned ACP harness adapters under a global Animus runtime directory rather than invoking host-installed desktop applications or building a custom LLM tool-calling loop. This prevents upstream IDE updates or host environment drift from breaking factory runs, guarantees a uniform streaming, diff, and permission contract across harnesses (such as Antigravity, Claude Code, Codex, and OpenCode), and keeps harness credentials explicitly scoped to Animus.
