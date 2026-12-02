import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { aui } from "@assistant-ui/vite";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { varlockVitePlugin } from "@varlock/vite-integration";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { defineConfig, type Plugin } from "vite-plus";

interface LocalDaemonState {
  port: number;
  baseUrl: string;
  token: string;
}

function readLocalAnimusDaemonState(): LocalDaemonState | null {
  const home = resolve(process.env["ANIMUS_HOME"] ?? join(homedir(), ".animus"));
  const statePath = join(home, "daemon.json");
  if (!existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<LocalDaemonState>;
    if (typeof parsed.port === "number" && typeof parsed.token === "string") {
      return {
        port: parsed.port,
        baseUrl: parsed.baseUrl ?? `http://127.0.0.1:${parsed.port}`,
        token: parsed.token,
      };
    }
  } catch {
    // Ignore malformed daemon.json
  }
  return null;
}

function animusDaemonProxyPlugin(): Plugin {
  return {
    name: "animus-daemon-proxy",
    configureServer(server) {
      server.middlewares.use("/animus-api", (req, res) => {
        const daemon = readLocalAnimusDaemonState();
        if (!daemon) {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: "Animus daemon is not running. Start it with `animus daemon start`.",
              code: "DAEMON_OFFLINE",
            }),
          );
          return;
        }

        const rawUrl = req.url ?? "/";
        const targetPath = `/api/v1${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
        const headers: Record<string, string | string[] | undefined> = {
          ...req.headers,
          authorization: `Bearer ${daemon.token}`,
          host: `127.0.0.1:${daemon.port}`,
        };

        const proxyReq = httpRequest(
          {
            hostname: "127.0.0.1",
            port: daemon.port,
            path: targetPath,
            method: req.method,
            headers,
          },
          (proxyRes) => {
            res.statusCode = proxyRes.statusCode ?? 502;
            for (const [key, value] of Object.entries(proxyRes.headers)) {
              if (value !== undefined) {
                res.setHeader(key, value);
              }
            }
            if ((proxyRes.headers["content-type"] ?? "").includes("text/event-stream")) {
              res.setHeader("Cache-Control", "no-cache");
              res.setHeader("Connection", "keep-alive");
              res.flushHeaders?.();
            }
            proxyRes.pipe(res);
          },
        );

        proxyReq.on("error", (err) => {
          if (!res.headersSent) {
            res.statusCode = 503;
            res.setHeader("Content-Type", "application/json");
          }
          res.end(
            JSON.stringify({
              error: `Failed to reach Animus daemon: ${err.message}`,
              code: "DAEMON_UNREACHABLE",
            }),
          );
        });

        res.on("close", () => {
          if (!res.writableEnded) {
            proxyReq.destroy();
          }
        });

        req.pipe(proxyReq);
      });

      server.httpServer?.on("upgrade", (req, socket, head) => {
        if (!req.url?.startsWith("/animus-api")) {
          return;
        }
        const daemon = readLocalAnimusDaemonState();
        if (!daemon) {
          socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }

        const rest = req.url.slice("/animus-api".length) || "/";
        const targetPath = `/api/v1${rest.startsWith("/") ? rest : `/${rest}`}`;
        const proxyReq = httpRequest({
          hostname: "127.0.0.1",
          port: daemon.port,
          path: targetPath,
          method: req.method ?? "GET",
          headers: {
            ...req.headers,
            authorization: `Bearer ${daemon.token}`,
            host: `127.0.0.1:${daemon.port}`,
          },
        });

        proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
          const headerLines: string[] = [
            `HTTP/1.1 ${proxyRes.statusCode ?? 101} ${proxyRes.statusMessage ?? "Switching Protocols"}`,
          ];
          for (let i = 0; i < proxyRes.rawHeaders.length; i += 2) {
            const k = proxyRes.rawHeaders[i];
            const v = proxyRes.rawHeaders[i + 1];
            if (k !== undefined && v !== undefined) {
              headerLines.push(`${k}: ${v}`);
            }
          }
          socket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
          if (proxyHead.length > 0) socket.write(proxyHead);
          if (head.length > 0) proxySocket.write(head);

          proxySocket.pipe(socket);
          socket.pipe(proxySocket);

          const teardown = () => {
            if (!proxySocket.destroyed) proxySocket.destroy();
            if (!socket.destroyed) socket.destroy();
          };
          proxySocket.on("error", teardown);
          socket.on("error", teardown);
          proxySocket.on("close", teardown);
          socket.on("close", teardown);
        });

        proxyReq.on("response", (proxyRes) => {
          proxyRes.resume();
          if (!socket.destroyed) {
            socket.write(
              `HTTP/1.1 ${proxyRes.statusCode ?? 502} ${proxyRes.statusMessage ?? "Bad Gateway"}\r\nConnection: close\r\n\r\n`,
            );
            socket.destroy();
          }
        });

        proxyReq.on("error", () => {
          if (!socket.destroyed) {
            socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
            socket.destroy();
          }
        });

        proxyReq.end();
      });
    },
  };
}

export default defineConfig({
  server: {
    port: 3001,
  },
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    animusDaemonProxyPlugin(),
    aui({ backendless: true }),
    varlockVitePlugin({ ssrInjectMode: "auto-load" }),
    tailwindcss(),
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
    }),
    react(),
    VitePWA({
      registerType: "autoUpdate",
      workbox: { globPatterns: ["**/*.{js,css,html,png,svg,ico}"] },
      manifest: {
        name: "animus",
        short_name: "animus",
        description: "animus - Local Software Factory",
        theme_color: "#0c0c0c",
      },
      pwaAssets: { disabled: false, config: true },
      devOptions: { enabled: true },
    }),
  ],
});
