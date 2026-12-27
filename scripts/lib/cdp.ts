import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  sessionId?: string;
}

export class CdpClient {
  private socket: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  private eventHandlers = new Map<
    string,
    Array<(message: CdpMessage) => void>
  >();

  constructor(webSocketUrl: string) {
    this.socket = new WebSocket(webSocketUrl);
    this.socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as CdpMessage;
      if (typeof message.id === "number") {
        const entry = this.pending.get(message.id);
        if (!entry) {
          return;
        }
        clearTimeout(entry.timeout);
        this.pending.delete(message.id);
        if (message.error) {
          entry.reject(
            new Error(`${message.error.code}: ${message.error.message}`),
          );
          return;
        }
        entry.resolve(message.result ?? {});
        return;
      }
      if (message.method) {
        const handlers = this.eventHandlers.get(message.method) ?? [];
        for (const handler of handlers) {
          handler(message);
        }
      }
    };
  }

  async waitOpen(): Promise<void> {
    if (this.socket.readyState === WebSocket.OPEN) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.socket.onopen = () => resolve();
      this.socket.onerror = () =>
        reject(new Error("CDP WebSocket open failed"));
    });
  }

  on(method: string, handler: (message: CdpMessage) => void): () => void {
    const handlers = this.eventHandlers.get(method) ?? [];
    handlers.push(handler);
    this.eventHandlers.set(method, handlers);
    return () => {
      const current = this.eventHandlers.get(method) ?? [];
      this.eventHandlers.set(
        method,
        current.filter((item) => item !== handler),
      );
    };
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId;
    this.nextId += 1;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout waiting for ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
        timeout,
      });
      this.socket.send(JSON.stringify(payload));
    });
  }

  close(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timeout);
      entry.reject(new Error("CDP connection closed"));
    }
    this.pending.clear();
    this.eventHandlers.clear();
    this.socket.close();
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

export function resolveBrowserBinary(): string {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/ego lite.app/Contents/MacOS/ego lite",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    Bun.which("google-chrome"),
    Bun.which("chromium"),
    Bun.which("chromium-browser"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "No Chromium browser binary found. Set CHROME_BIN to your ego-lite, Chrome, or Chromium executable.",
  );
}

export async function waitForActivePort(userDataDir: string): Promise<string> {
  const activePortFile = path.join(userDataDir, "DevToolsActivePort");
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (existsSync(activePortFile)) {
      const content = readFileSync(activePortFile, "utf8").trim().split("\n");
      if (content.length >= 2 && content[0] && content[1]) {
        return `ws://127.0.0.1:${content[0]}${content[1]}`;
      }
    }
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for DevToolsActivePort");
}

export async function evaluate<T>(
  cdp: CdpClient,
  sessionId: string,
  expression: string,
  awaitPromise = true,
): Promise<T> {
  const result = await cdp.send(
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise,
    },
    sessionId,
  );
  if (result.exceptionDetails) {
    throw new Error(
      `Runtime exception: ${JSON.stringify(result.exceptionDetails)}`,
    );
  }
  const valueContainer = result.result as { value?: T } | undefined;
  return valueContainer?.value as T;
}

export async function waitForCondition(
  predicate: () => Promise<boolean>,
  description: string,
  timeoutMs = 10000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(15);
  }
  throw new Error(`Timed out waiting for condition: ${description}`);
}

export interface IsolatedBrowserContext {
  cdp: CdpClient;
  browserBinary: string;
  tempWorkDir: string;
}

export async function withIsolatedBrowser<T>(
  options: { prefix: string; extraArgs?: string[] },
  callback: (context: IsolatedBrowserContext) => Promise<T>,
): Promise<T> {
  const { prefix, extraArgs = [] } = options;
  const browserBinary = resolveBrowserBinary();
  const tempWorkDir = mkdtempSync(path.join(tmpdir(), prefix));
  const userDataDir = path.join(tempWorkDir, "profile");
  mkdirSync(userDataDir, { recursive: true });

  const browserProcess = Bun.spawn(
    [
      browserBinary,
      `--user-data-dir=${userDataDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      ...extraArgs,
      "about:blank",
    ],
    {
      stdout: "ignore",
      stderr: "pipe",
    },
  );

  let cdp: CdpClient | null = null;
  try {
    const browserWsUrl = await waitForActivePort(userDataDir);
    cdp = new CdpClient(browserWsUrl);
    await cdp.waitOpen();
    return await callback({ cdp, browserBinary, tempWorkDir });
  } finally {
    cdp?.close();
    try {
      browserProcess.kill();
    } catch {
      void 0;
    }
    await browserProcess.exited.catch(() => {
      void 0;
    });
    rmSync(tempWorkDir, { recursive: true, force: true });
  }
}
