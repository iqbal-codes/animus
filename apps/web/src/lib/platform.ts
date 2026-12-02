/**
 * Platform abstraction boundary between Web SPA (Vite dev proxy / `animus ui`)
 * and future Tauri v2 Desktop WebView. Keeping every host-specific detail here
 * ensures the React UI stays 100% portable without refactoring screens.
 */

export type AnimusRuntimeMode = "local" | "cloud";

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export function getAnimusMode(): AnimusRuntimeMode {
  const configured = import.meta.env.VITE_ANIMUS_MODE;
  return configured === "cloud" ? "cloud" : "local";
}

export function getDaemonApiBase(): string {
  const explicit = import.meta.env.VITE_ANIMUS_DAEMON_URL;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return `${explicit.replace(/\/+$/, "")}/api/v1`;
  }
  return "/animus-api";
}

export function getArtifactContentUrl(runId: string, artifactId: string): string {
  const base = getDaemonApiBase();
  return `${base}/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/content`;
}

export function openExternalUrl(url: string): void {
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}
