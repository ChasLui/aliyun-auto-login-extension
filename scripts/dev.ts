import { type FSWatcher, watch } from "node:fs";
import path from "node:path";
import type { ServerWebSocket } from "bun";
import { buildExtension } from "./build";

export function isAllowedLiveReloadOrigin(
  originHeader: string | null,
): boolean {
  if (!originHeader) {
    return true;
  }
  return (
    originHeader.startsWith("chrome-extension://") ||
    originHeader.startsWith("moz-extension://")
  );
}

const projectRoot = path.resolve(import.meta.dir, "..");
const sourceDirectory = path.join(projectRoot, "src");
const manifestFile = path.join(projectRoot, "manifest.json");

function parseTarget(argumentsList: string[]): string {
  for (const argument of argumentsList) {
    if (argument.startsWith("--target=")) {
      return argument.slice("--target=".length);
    }
  }
  return process.env.TARGET || "chrome";
}

if (import.meta.main) {
  const target = parseTarget(process.argv.slice(2));
  const parsedPort = Number(process.env.LIVERELOAD_PORT || "35729");
  const port =
    Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 35729;

  const connectedSockets = new Set<ServerWebSocket<undefined>>();
  let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  let isBuilding = false;
  let pendingRebuild = false;

  const broadcastReload = (): void => {
    const payload = JSON.stringify({ command: "reload" });
    for (const socket of connectedSockets) {
      try {
        socket.send(payload);
      } catch {
        connectedSockets.delete(socket);
      }
    }
  };

  const runRebuild = async (): Promise<void> => {
    if (isBuilding) {
      pendingRebuild = true;
      return;
    }
    isBuilding = true;
    try {
      const result = await buildExtension({ target, production: false });
      console.log(`Rebuilt ${target} -> ${result.buildDirectory}`);
      broadcastReload();
    } catch (error) {
      console.error("Rebuild failed:", error);
    } finally {
      isBuilding = false;
      if (pendingRebuild) {
        pendingRebuild = false;
        void runRebuild();
      }
    }
  };

  const scheduleRebuild = (): void => {
    if (rebuildTimer) {
      clearTimeout(rebuildTimer);
    }
    rebuildTimer = setTimeout(() => {
      rebuildTimer = null;
      void runRebuild();
    }, 150);
  };

  await buildExtension({ target, production: false });

  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port,
    fetch(request, currentServer) {
      const requestUrl = new URL(request.url);
      if (requestUrl.pathname === "/livereload") {
        if (!isAllowedLiveReloadOrigin(request.headers.get("origin"))) {
          return new Response("Forbidden", { status: 403 });
        }
        if (currentServer.upgrade(request, { data: undefined })) {
          return;
        }
        return new Response("WebSocket upgrade failed", { status: 400 });
      }
      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      open(socket) {
        connectedSockets.add(socket);
      },
      close(socket) {
        connectedSockets.delete(socket);
      },
      message() {
        void 0;
      },
    },
  });

  const watchers: FSWatcher[] = [
    watch(sourceDirectory, { recursive: true }, () => {
      scheduleRebuild();
    }),
    watch(manifestFile, () => {
      scheduleRebuild();
    }),
  ];

  console.log(
    `Watching ${target} extension; livereload server listening at ws://localhost:${server.port}/livereload`,
  );

  const shutdown = (): void => {
    if (rebuildTimer) {
      clearTimeout(rebuildTimer);
      rebuildTimer = null;
    }
    for (const watcher of watchers) {
      watcher.close();
    }
    void server.stop(true);
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
