const extensionApiNames = [
  "action",
  "browserAction",
  "runtime",
  "storage",
  "tabs",
] as const;

type ExtensionApiName = (typeof extensionApiNames)[number];

export interface ExtensionNamespace {
  action?: typeof chrome.action | null;
  browserAction?: Record<string, unknown> | null;
  runtime?: typeof chrome.runtime | null;
  storage?: typeof chrome.storage | null;
  tabs?: typeof chrome.tabs | null;
}

type GlobalWithExtensionNamespaces = typeof globalThis & {
  chrome?: Partial<Record<ExtensionApiName, unknown>>;
  browser?: Partial<Record<ExtensionApiName, unknown>>;
} & Partial<Record<ExtensionApiName, unknown>>;

export function resolveExtensionApi(
  targetGlobal: unknown = globalThis,
): ExtensionNamespace {
  const globalObject = targetGlobal as GlobalWithExtensionNamespaces;
  const resolved: Record<string, unknown> = {};
  const chromeNamespace = globalObject.chrome;
  const browserNamespace = globalObject.browser;

  for (const apiName of extensionApiNames) {
    resolved[apiName] = null;

    for (const candidate of [
      chromeNamespace?.[apiName],
      globalObject[apiName],
      browserNamespace?.[apiName],
    ]) {
      try {
        if (candidate) {
          resolved[apiName] = candidate;
        }
      } catch {
        void 0;
      }
    }
  }

  return resolved;
}

export const extensionApi = resolveExtensionApi();

export default extensionApi;
