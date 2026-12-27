import type { StorageAreaLike } from "./utils/storage";

export const PASSPORT_HOST_MARKER = "passport.aliyun.com";
export const LOGOUT_REFERRER_MARKER = "passport.aliyun.com/logout.htm";
export const SUB_ACCOUNT_LOGIN_URL = "https://signin.aliyun.com/login.htm";
export const SUB_ACCOUNT_LINK_TEXT = "子账号登录";
export const SUB_ACCOUNT_LINK_STYLE =
  "font-weight: 700;color: #f38; cursor: pointer";
export const SUB_ACCOUNT_LINK_MARKER_ATTR = "data-aalogin-sub-account";
export const SESSION_ATTEMPT_KEY = "aalogin_last_attempt_ts";
export const AUTO_LOGIN_COOLDOWN_MS = 15000;

const DEFAULT_WAIT_TIMEOUT_MS = 10000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const BUTTON_WAIT_TIMEOUT_MS = 3000;
const processedSigninDocuments = new WeakSet<Document>();

export interface SessionStoreLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ContentScriptDependencies {
  documentRef: Document;
  locationHref: string;
  topWindow: Window | null;
  storageArea: StorageAreaLike | undefined;
  sessionStore?: SessionStoreLike | null;
  now?: () => number;
  cooldownMs?: number;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
}

export function isPassportHost(locationHref: string): boolean {
  try {
    return (
      new URL(locationHref).hostname.toLowerCase() === PASSPORT_HOST_MARKER
    );
  } catch {
    return false;
  }
}

export function isLogoutContext(
  referrer: string,
  locationHref: string,
): boolean {
  if (referrer.includes(LOGOUT_REFERRER_MARKER)) {
    return true;
  }
  return (
    /[?&](logout|signout)=/i.test(locationHref) ||
    /\/logout\.htm/i.test(locationHref)
  );
}

export function extractPageTenant(
  locationHref: string,
  currentInputValue: string,
): string | null {
  if (currentInputValue.startsWith("@") && currentInputValue.length > 1) {
    return currentInputValue.slice(1).toLowerCase();
  }
  try {
    const pathname = new URL(locationHref).pathname;
    const match = pathname.match(/^\/([^/]+)\/login\.htm/i);
    const segment = match?.[1];
    if (segment && segment.includes(".")) {
      return segment.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

export function isAccountAllowedForPage(
  savedUsername: string,
  locationHref: string,
  currentInputValue: string,
): boolean {
  const pageTenant = extractPageTenant(locationHref, currentInputValue);
  if (pageTenant === null) {
    return true;
  }
  const atIndex = savedUsername.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === savedUsername.length - 1) {
    return false;
  }
  const accountTenant = savedUsername.slice(atIndex + 1).toLowerCase();
  return accountTenant === pageTenant;
}

function isWithinCooldown(
  sessionStore: SessionStoreLike | null | undefined,
  now: () => number,
  cooldownMs: number,
): boolean {
  if (!sessionStore || cooldownMs <= 0) {
    return false;
  }
  try {
    const rawTimestamp = sessionStore.getItem(SESSION_ATTEMPT_KEY);
    if (!rawTimestamp) {
      return false;
    }
    const lastTimestamp = Number(rawTimestamp);
    if (!Number.isFinite(lastTimestamp)) {
      return false;
    }
    const elapsed = now() - lastTimestamp;
    return elapsed >= 0 && elapsed < cooldownMs;
  } catch {
    return false;
  }
}

function recordAttemptTimestamp(
  sessionStore: SessionStoreLike | null | undefined,
  now: () => number,
): void {
  if (!sessionStore) {
    return;
  }
  try {
    sessionStore.setItem(SESSION_ATTEMPT_KEY, String(now()));
  } catch {
    void 0;
  }
}

export function setReactInputValue(
  inputElement: HTMLInputElement,
  value: string,
): void {
  if (
    typeof HTMLInputElement !== "undefined" &&
    inputElement instanceof HTMLInputElement
  ) {
    const valueDescriptor = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    );
    const descriptorSetter =
      valueDescriptor && typeof valueDescriptor.set === "function"
        ? Reflect.get(valueDescriptor, "set")
        : undefined;
    if (typeof descriptorSetter === "function") {
      Reflect.apply(descriptorSetter, inputElement, [value]);
    } else {
      inputElement.value = value;
    }
  } else {
    inputElement.value = value;
  }

  if (
    typeof inputElement.dispatchEvent === "function" &&
    typeof Event === "function"
  ) {
    inputElement.dispatchEvent(new Event("input", { bubbles: true }));
    inputElement.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

function hasHiddenAncestorInlineStyle(element: HTMLElement): boolean {
  let current: HTMLElement | null = element;
  while (current) {
    if (current.hidden) {
      return true;
    }
    if (current.style?.display === "none") {
      return true;
    }
    if (
      typeof current.getAttribute === "function" &&
      current.getAttribute("hidden") !== null
    ) {
      return true;
    }
    current = current.parentElement ?? null;
  }
  return false;
}

export function isElementVisible(element: HTMLElement | null): boolean {
  if (!element) {
    return false;
  }
  if (element.hidden || element.style?.display === "none") {
    return false;
  }
  const hasLayoutApi = typeof element.getBoundingClientRect === "function";
  if (hasLayoutApi && element.offsetParent === null) {
    return false;
  }
  if (hasHiddenAncestorInlineStyle(element)) {
    return false;
  }
  if (hasLayoutApi && typeof getComputedStyle === "function") {
    const computedStyle = getComputedStyle(element);
    if (
      computedStyle.display === "none" ||
      computedStyle.visibility === "hidden"
    ) {
      return false;
    }
  }
  return true;
}

function nextTick(): Promise<void> {
  return Promise.resolve();
}

function waitForCondition(
  predicate: () => boolean,
  rootNode: Node | null | undefined,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  if (predicate()) {
    return Promise.resolve(true);
  }

  if (timeoutMs <= 0) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    let settled = false;
    let observer: MutationObserver | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (result: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      observer?.disconnect();
      if (pollTimer !== null) {
        clearInterval(pollTimer);
      }
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
      }
      resolve(result);
    };

    const evaluate = () => {
      if (predicate()) {
        cleanup(true);
      }
    };

    if (typeof MutationObserver === "function" && rootNode) {
      try {
        observer = new MutationObserver(() => {
          evaluate();
        });
        observer.observe(rootNode, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["style", "class", "hidden", "disabled"],
        });
      } catch {
        observer = null;
      }
    }

    pollTimer = setInterval(evaluate, pollIntervalMs);
    timeoutTimer = setTimeout(() => {
      cleanup(predicate());
    }, timeoutMs);
  });
}

function findModernSubmitButton(
  documentRef: Document,
): HTMLButtonElement | null {
  const selectors = [
    'button[data-testid="login-submit"]',
    'form button[type="submit"]',
    "form button.next-btn-primary",
  ];
  const modernForm = documentRef.querySelector(".next-form");
  const searchRoots: Array<Pick<Document, "querySelector">> = modernForm
    ? [modernForm, documentRef]
    : [documentRef];

  for (const root of searchRoots) {
    if (typeof root.querySelector !== "function") {
      continue;
    }
    for (const selector of selectors) {
      const candidate = root.querySelector<HTMLButtonElement>(selector);
      if (candidate && isElementVisible(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function isButtonReadyToClick(button: HTMLButtonElement | null): boolean {
  if (!button || !isElementVisible(button)) {
    return false;
  }
  if (button.disabled) {
    return false;
  }
  if (button.classList?.contains("next-btn-loading")) {
    return false;
  }
  return true;
}

async function handlePassportPage(
  documentRef: Document,
  topWindow: Window | null,
  waitTimeoutMs: number,
  pollIntervalMs: number,
): Promise<void> {
  const foundContainer = await waitForCondition(
    () => Boolean(documentRef.querySelector(".login-links")),
    documentRef.body ?? documentRef.documentElement,
    waitTimeoutMs,
    pollIntervalMs,
  );
  if (!foundContainer) {
    return;
  }

  const loginLinksContainer = documentRef.querySelector(".login-links");
  if (!loginLinksContainer) {
    return;
  }

  if (
    typeof loginLinksContainer.querySelector === "function" &&
    loginLinksContainer.querySelector(
      `[${SUB_ACCOUNT_LINK_MARKER_ATTR}="true"]`,
    )
  ) {
    return;
  }

  const redirectAnchor = documentRef.createElement("a");
  redirectAnchor.textContent = SUB_ACCOUNT_LINK_TEXT;
  redirectAnchor.href = SUB_ACCOUNT_LOGIN_URL;
  redirectAnchor.target = "_top";
  redirectAnchor.style.cssText = SUB_ACCOUNT_LINK_STYLE;
  if (typeof redirectAnchor.setAttribute === "function") {
    redirectAnchor.setAttribute(SUB_ACCOUNT_LINK_MARKER_ATTR, "true");
  }
  redirectAnchor.addEventListener("click", (event) => {
    if (topWindow) {
      try {
        event.preventDefault();
        topWindow.location.href = SUB_ACCOUNT_LOGIN_URL;
      } catch {
        void 0;
      }
    }
  });

  loginLinksContainer.appendChild(redirectAnchor);
}

async function clickReadySubmitButton(
  documentRef: Document,
  waitTimeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  await nextTick();
  const readyTimeoutMs = Math.min(waitTimeoutMs, BUTTON_WAIT_TIMEOUT_MS);
  const ready = await waitForCondition(
    () => isButtonReadyToClick(findModernSubmitButton(documentRef)),
    documentRef.body ?? documentRef.documentElement,
    readyTimeoutMs,
    pollIntervalMs,
  );
  if (!ready) {
    return false;
  }
  const submitButton = findModernSubmitButton(documentRef);
  if (submitButton && isButtonReadyToClick(submitButton)) {
    submitButton.click();
    return true;
  }
  return false;
}

async function handleModernSigninPage(
  documentRef: Document,
  locationHref: string,
  account: { username: string; password: string },
  skipSubmit: boolean,
  sessionStore: SessionStoreLike | null | undefined,
  now: () => number,
  waitTimeoutMs: number,
  pollIntervalMs: number,
): Promise<void> {
  const loginNameInput = documentRef.getElementById(
    "loginName",
  ) as HTMLInputElement | null;
  const currentInputValue = loginNameInput?.value ?? "";
  if (
    !isAccountAllowedForPage(account.username, locationHref, currentInputValue)
  ) {
    return;
  }

  if (loginNameInput && isElementVisible(loginNameInput)) {
    setReactInputValue(loginNameInput, account.username);
  }

  const initialPasswordInput = documentRef.getElementById(
    "loginPassword",
  ) as HTMLInputElement | null;
  const passwordVisibleInitially = isElementVisible(initialPasswordInput);

  if (passwordVisibleInitially && initialPasswordInput) {
    setReactInputValue(initialPasswordInput, account.password);
    if (skipSubmit) {
      return;
    }
    recordAttemptTimestamp(sessionStore, now);
    await clickReadySubmitButton(documentRef, waitTimeoutMs, pollIntervalMs);
    return;
  }

  if (skipSubmit) {
    return;
  }

  const advanced = await clickReadySubmitButton(
    documentRef,
    waitTimeoutMs,
    pollIntervalMs,
  );
  if (!advanced) {
    return;
  }

  const passwordAppeared = await waitForCondition(
    () => isElementVisible(documentRef.getElementById("loginPassword")),
    documentRef.body ?? documentRef.documentElement,
    waitTimeoutMs,
    pollIntervalMs,
  );
  if (!passwordAppeared) {
    return;
  }

  const passwordInput = documentRef.getElementById(
    "loginPassword",
  ) as HTMLInputElement | null;
  if (!passwordInput) {
    return;
  }

  setReactInputValue(passwordInput, account.password);
  recordAttemptTimestamp(sessionStore, now);
  await clickReadySubmitButton(documentRef, waitTimeoutMs, pollIntervalMs);
}

function handleLegacySigninPage(
  documentRef: Document,
  locationHref: string,
  account: { username: string; password: string },
  skipSubmit: boolean,
  sessionStore: SessionStoreLike | null | undefined,
  now: () => number,
): void {
  const usernameInput = documentRef.getElementById(
    "user_principal_name",
  ) as HTMLInputElement | null;
  const currentInputValue = usernameInput?.value ?? "";
  if (
    !isAccountAllowedForPage(account.username, locationHref, currentInputValue)
  ) {
    return;
  }

  if (usernameInput) {
    usernameInput.value = account.username;
  }

  const passwordInput = documentRef.getElementById(
    "password_ims",
  ) as HTMLInputElement | null;
  if (passwordInput) {
    passwordInput.value = account.password;
  }

  if (skipSubmit) {
    return;
  }

  const loginForm = documentRef.querySelector<HTMLFormElement>(".login-form");
  if (loginForm) {
    recordAttemptTimestamp(sessionStore, now);
    loginForm.submit();
  }
}

export async function runContentScript(
  dependencies: ContentScriptDependencies,
): Promise<void> {
  const {
    documentRef,
    locationHref,
    topWindow,
    storageArea,
    sessionStore = null,
    now = () => Date.now(),
    cooldownMs = AUTO_LOGIN_COOLDOWN_MS,
    waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  } = dependencies;

  if (isPassportHost(locationHref)) {
    await handlePassportPage(
      documentRef,
      topWindow,
      waitTimeoutMs,
      pollIntervalMs,
    );
    return;
  }

  if (processedSigninDocuments.has(documentRef)) {
    return;
  }
  processedSigninDocuments.add(documentRef);

  if (!storageArea) {
    return;
  }

  const storageResponse = await storageArea.get("account");
  const account = storageResponse?.account;
  if (!account?.username || !account.password) {
    return;
  }

  const hasAnyLoginInput = () =>
    Boolean(
      documentRef.getElementById("loginName") ||
      documentRef.getElementById("loginPassword") ||
      documentRef.getElementById("user_principal_name") ||
      documentRef.getElementById("password_ims"),
    );

  const inputsReady = await waitForCondition(
    hasAnyLoginInput,
    documentRef.body ?? documentRef.documentElement,
    waitTimeoutMs,
    pollIntervalMs,
  );
  if (!inputsReady) {
    return;
  }

  const skipSubmit =
    isLogoutContext(documentRef.referrer, locationHref) ||
    isWithinCooldown(sessionStore, now, cooldownMs);

  if (
    documentRef.getElementById("loginName") ||
    documentRef.getElementById("loginPassword")
  ) {
    await handleModernSigninPage(
      documentRef,
      locationHref,
      account,
      skipSubmit,
      sessionStore,
      now,
      waitTimeoutMs,
      pollIntervalMs,
    );
    return;
  }

  handleLegacySigninPage(
    documentRef,
    locationHref,
    account,
    skipSubmit,
    sessionStore,
    now,
  );
}
