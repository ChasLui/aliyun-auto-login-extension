import extensionApi from "./utils/ext";

interface LiveReloadMessage {
  command?: string;
}

export function connectLiveReload(
  host = "localhost",
  port = 35729,
  onReload: () => void = () => {
    extensionApi.runtime?.reload();
  },
): WebSocket {
  const connection = new WebSocket(`ws://${host}:${port}/livereload`);

  connection.onerror = (error) => {
    console.log("reload connection got error:", error);
  };

  connection.onmessage = (event) => {
    if (typeof event.data !== "string" || event.data.length === 0) {
      return;
    }

    try {
      const data = JSON.parse(event.data) as LiveReloadMessage;
      if (data?.command === "reload") {
        onReload();
      }
    } catch {
      void 0;
    }
  };

  return connection;
}
