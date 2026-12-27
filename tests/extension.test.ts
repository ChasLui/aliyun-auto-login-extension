import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildExtension } from "../scripts/build";
import { isAllowedLiveReloadOrigin } from "../scripts/dev";
import { findDisallowedComments } from "../scripts/lib/comment-scanner";
import {
  matchesAnyPattern,
  matchesChromePattern,
} from "../scripts/lib/match-pattern";
import { validateCiWorkflowSource } from "../scripts/verify-extension";
import {
  AUTO_LOGIN_COOLDOWN_MS,
  extractPageTenant,
  isAccountAllowedForPage,
  isLogoutContext,
  isPassportHost,
  runContentScript,
  SESSION_ATTEMPT_KEY,
  SUB_ACCOUNT_LINK_MARKER_ATTR,
  SUB_ACCOUNT_LINK_STYLE,
  SUB_ACCOUNT_LINK_TEXT,
  SUB_ACCOUNT_LOGIN_URL,
  type SessionStoreLike,
} from "../src/scripts/content-logic";
import { connectLiveReload } from "../src/scripts/livereload";
import { initializePopup } from "../src/scripts/popup-logic";
import { resolveExtensionApi } from "../src/scripts/utils/ext";
import {
  type AccountStorageData,
  createAccountStorage,
  type StorageAreaLike,
} from "../src/scripts/utils/storage";

interface FakeListenerEvent {
  preventDefault(): void;
  type?: string;
}

class FakeElement {
  value = "";
  href = "";
  target = "";
  textContent = "";
  hidden = false;
  disabled = false;
  style: { cssText: string; display?: string } = { cssText: "" };
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  submitCount = 0;
  clickCount = 0;
  dispatchedEvents: string[] = [];
  attributes = new Map<string, string>();
  private listeners = new Map<
    string,
    Array<(event: FakeListenerEvent) => void>
  >();
  private clickHandler: (() => void) | null = null;

  onClick(handler: () => void): void {
    this.clickHandler = handler;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  querySelector(selector: string): FakeElement | null {
    const attrMatch = selector.match(/^\[([^=]+)="([^"]+)"\]$/);
    if (attrMatch) {
      const [, attrName, attrValue] = attrMatch;
      for (const child of this.children) {
        if (child.getAttribute(attrName) === attrValue) {
          return child;
        }
      }
    }
    return null;
  }

  addEventListener(
    eventName: string,
    listener: (event: FakeListenerEvent) => void,
  ): void {
    const existing = this.listeners.get(eventName) ?? [];
    existing.push(listener);
    this.listeners.set(eventName, existing);
  }

  dispatchEvent(event: Event): boolean {
    this.dispatchedEvents.push(event.type);
    for (const listener of this.listeners.get(event.type) ?? []) {
      listener({
        type: event.type,
        preventDefault() {
          void 0;
        },
      });
    }
    return true;
  }

  click(): void {
    this.clickCount += 1;
    this.clickHandler?.();
    this.dispatchClick();
  }

  dispatchClick(): { defaultPrevented: boolean } {
    let defaultPrevented = false;
    const event: FakeListenerEvent = {
      type: "click",
      preventDefault() {
        defaultPrevented = true;
      },
    };
    for (const listener of this.listeners.get("click") ?? []) {
      listener(event);
    }
    return { defaultPrevented };
  }

  submit(): void {
    this.submitCount += 1;
  }
}

function createFakeStorage(initialData: AccountStorageData = {}): {
  storage: StorageAreaLike;
  state: AccountStorageData;
} {
  const state: AccountStorageData = { ...initialData };
  const storage: StorageAreaLike = {
    get() {
      return Promise.resolve({ ...state });
    },
    set(items) {
      Object.assign(state, items);
      return Promise.resolve();
    },
    remove(key) {
      if (key === "account") {
        delete state.account;
      }
      return Promise.resolve();
    },
  };
  return { storage, state };
}

function createFakeDocument(options: {
  elementsById?: Record<string, FakeElement>;
  elementsBySelector?: Record<string, FakeElement>;
  referrer?: string;
}): Document {
  const { elementsById = {}, elementsBySelector = {}, referrer = "" } = options;
  return {
    referrer,
    body: null,
    documentElement: null,
    getElementById(id: string) {
      return elementsById[id] ?? null;
    },
    querySelector(selector: string) {
      return elementsBySelector[selector] ?? null;
    },
    createElement() {
      return new FakeElement();
    },
  } as unknown as Document;
}

function withTempDirectory<T>(
  callback: (dir: string) => Promise<T>,
): Promise<T> {
  const tempDir = mkdtempSync(path.join(tmpdir(), "aalogin-test-"));
  return callback(tempDir).finally(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });
}

describe("popup logic", () => {
  test("does not throw and leaves inputs empty when storage has no account", async () => {
    const usernameInput = new FakeElement();
    const passwordInput = new FakeElement();
    const saveButton = new FakeElement();
    const { storage } = createFakeStorage();

    await initializePopup({
      documentRef: createFakeDocument({
        elementsById: {
          username: usernameInput,
          password: passwordInput,
          save: saveButton,
        },
      }),
      storageArea: storage,
      closeWindow: () => {
        void 0;
      },
    });

    expect(usernameInput.value).toBe("");
    expect(passwordInput.value).toBe("");
  });

  test("populates username and password from saved account", async () => {
    const usernameInput = new FakeElement();
    const passwordInput = new FakeElement();
    const saveButton = new FakeElement();
    const { storage } = createFakeStorage({
      account: {
        username: "sub-user@example.aliyun.com",
        password: "secret-value",
      },
    });

    await initializePopup({
      documentRef: createFakeDocument({
        elementsById: {
          username: usernameInput,
          password: passwordInput,
          save: saveButton,
        },
      }),
      storageArea: storage,
      closeWindow: () => {
        void 0;
      },
    });

    expect(usernameInput.value).toBe("sub-user@example.aliyun.com");
    expect(passwordInput.value).toBe("secret-value");
  });

  test("prevents default link navigation, saves account, and closes popup", async () => {
    const usernameInput = new FakeElement();
    const passwordInput = new FakeElement();
    const saveButton = new FakeElement();
    const { storage, state } = createFakeStorage();
    let closeCalled = false;

    await initializePopup({
      documentRef: createFakeDocument({
        elementsById: {
          username: usernameInput,
          password: passwordInput,
          save: saveButton,
        },
      }),
      storageArea: storage,
      closeWindow: () => {
        closeCalled = true;
      },
    });

    usernameInput.value = "alice@12345.onaliyun.com";
    passwordInput.value = "hunter2";
    const clickOutcome = saveButton.dispatchClick();
    await Bun.sleep(0);

    expect(clickOutcome.defaultPrevented).toBe(true);
    expect(state.account).toEqual({
      username: "alice@12345.onaliyun.com",
      password: "hunter2",
    });
    expect(closeCalled).toBe(true);
  });

  test("submits account form on Enter, trims username, and preserves password whitespace", async () => {
    const accountForm = new FakeElement();
    const usernameInput = new FakeElement();
    const passwordInput = new FakeElement();
    const saveButton = new FakeElement();
    const { storage, state } = createFakeStorage();
    let closeCalled = false;

    await initializePopup({
      documentRef: createFakeDocument({
        elementsById: {
          "account-form": accountForm,
          username: usernameInput,
          password: passwordInput,
          save: saveButton,
        },
      }),
      storageArea: storage,
      closeWindow: () => {
        closeCalled = true;
      },
    });

    usernameInput.value = "  alice@12345.onaliyun.com  ";
    passwordInput.value = "  hunter2  ";
    let defaultPrevented = false;
    accountForm.dispatchEvent({
      type: "submit",
      preventDefault() {
        defaultPrevented = true;
      },
    } as unknown as Event);
    await Bun.sleep(0);

    expect(state.account).toEqual({
      username: "alice@12345.onaliyun.com",
      password: "  hunter2  ",
    });
    expect(closeCalled).toBe(true);
    expect(defaultPrevented).toBe(false);
  });

  test("clear button removes saved account, empties inputs, and shows status without closing", async () => {
    const usernameInput = new FakeElement();
    const passwordInput = new FakeElement();
    const clearButton = new FakeElement();
    const statusElement = new FakeElement();
    const { storage, state } = createFakeStorage({
      account: { username: "alice@demo.onaliyun.com", password: "secret" },
    });
    let closeCalled = false;

    await initializePopup({
      documentRef: createFakeDocument({
        elementsById: {
          username: usernameInput,
          password: passwordInput,
          clear: clearButton,
          status: statusElement,
        },
      }),
      storageArea: storage,
      closeWindow: () => {
        closeCalled = true;
      },
    });

    clearButton.dispatchClick();
    await Bun.sleep(0);

    expect(usernameInput.value).toBe("");
    expect(passwordInput.value).toBe("");
    expect(state.account).toBeUndefined();
    expect(statusElement.textContent).toBe("已清空");
    expect(statusElement.getAttribute("data-state")).toBe("info");
    expect(closeCalled).toBe(false);
  });

  test("displays error status instead of throwing when storage read fails", async () => {
    const statusElement = new FakeElement();
    const failingStorage: StorageAreaLike = {
      get() {
        return Promise.reject(new Error("storage unavailable"));
      },
      set() {
        return Promise.reject(new Error("storage unavailable"));
      },
    };

    await initializePopup({
      documentRef: createFakeDocument({
        elementsById: {
          status: statusElement,
        },
      }),
      storageArea: failingStorage,
      closeWindow: () => {
        void 0;
      },
    });

    expect(statusElement.textContent).toBe("读取已保存账号失败");
    expect(statusElement.getAttribute("data-state")).toBe("error");
  });
});

describe("content script logic", () => {
  test("validates tenant matching and refuses bare or mismatched usernames on tenant pages", () => {
    expect(
      extractPageTenant(
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm",
        "@example-company.onaliyun.com",
      ),
    ).toBe("example-company.onaliyun.com");
    expect(
      extractPageTenant("https://signin.aliyun.com/login.htm", ""),
    ).toBeNull();
    expect(
      isAccountAllowedForPage(
        "alice@example-company.onaliyun.com",
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm",
        "@example-company.onaliyun.com",
      ),
    ).toBe(true);
    expect(
      isAccountAllowedForPage(
        "alice@other-company.onaliyun.com",
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm",
        "@example-company.onaliyun.com",
      ),
    ).toBe(false);
    expect(
      isAccountAllowedForPage(
        "alice",
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm",
        "@example-company.onaliyun.com",
      ),
    ).toBe(false);
    expect(
      isAccountAllowedForPage(
        "alice@other-company.onaliyun.com",
        "https://signin.aliyun.com/login.htm",
        "",
      ),
    ).toBe(true);
  });

  test("blocks cross-tenant auto-fill and submission on mismatched company login page", async () => {
    const loginNameInput = new FakeElement();
    loginNameInput.value = "@other-company.onaliyun.com";
    const loginPasswordInput = new FakeElement();
    const submitButton = new FakeElement();
    const { storage } = createFakeStorage({
      account: {
        username: "alice@example-company.onaliyun.com",
        password: "ram-password-42",
      },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          loginName: loginNameInput,
          loginPassword: loginPasswordInput,
        },
        elementsBySelector: {
          'button[data-testid="login-submit"]': submitButton,
        },
      }),
      locationHref:
        "https://signin.aliyun.com/other-company.onaliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 5,
      pollIntervalMs: 1,
    });

    expect(loginNameInput.value).toBe("@other-company.onaliyun.com");
    expect(loginPasswordInput.value).toBe("");
    expect(submitButton.clickCount).toBe(0);
  });

  test("enforces anti-loop cooldown via sessionStore and detects logout URLs", async () => {
    expect(
      isLogoutContext(
        "https://passport.aliyun.com/logout.htm",
        "https://signin.aliyun.com/login.htm",
      ),
    ).toBe(true);
    expect(
      isLogoutContext("", "https://signin.aliyun.com/login.htm?logout=1"),
    ).toBe(true);

    const backingMap = new Map<string, string>();
    const sessionStore: SessionStoreLike = {
      getItem: (key) => backingMap.get(key) ?? null,
      setItem: (key, value) => {
        backingMap.set(key, value);
      },
    };
    const { storage } = createFakeStorage({
      account: {
        username: "alice@example-company.onaliyun.com",
        password: "ram-password-42",
      },
    });

    let fakeNow = 100000;
    const firstSubmit = new FakeElement();
    const firstUser = new FakeElement();
    const firstPass = new FakeElement();
    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: { loginName: firstUser, loginPassword: firstPass },
        elementsBySelector: {
          'button[data-testid="login-submit"]': firstSubmit,
        },
      }),
      locationHref: "https://signin.aliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      sessionStore,
      now: () => fakeNow,
      cooldownMs: AUTO_LOGIN_COOLDOWN_MS,
      waitTimeoutMs: 5,
      pollIntervalMs: 1,
    });
    expect(firstSubmit.clickCount).toBe(1);
    expect(backingMap.get(SESSION_ATTEMPT_KEY)).toBe(String(fakeNow));

    fakeNow += 5000;
    const secondSubmit = new FakeElement();
    const secondUser = new FakeElement();
    const secondPass = new FakeElement();
    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: { loginName: secondUser, loginPassword: secondPass },
        elementsBySelector: {
          'button[data-testid="login-submit"]': secondSubmit,
        },
      }),
      locationHref: "https://signin.aliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      sessionStore,
      now: () => fakeNow,
      cooldownMs: AUTO_LOGIN_COOLDOWN_MS,
      waitTimeoutMs: 5,
      pollIntervalMs: 1,
    });
    expect(secondUser.value).toBe("alice@example-company.onaliyun.com");
    expect(secondPass.value).toBe("ram-password-42");
    expect(secondSubmit.clickCount).toBe(0);

    fakeNow += AUTO_LOGIN_COOLDOWN_MS;
    const thirdSubmit = new FakeElement();
    const thirdUser = new FakeElement();
    const thirdPass = new FakeElement();
    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: { loginName: thirdUser, loginPassword: thirdPass },
        elementsBySelector: {
          'button[data-testid="login-submit"]': thirdSubmit,
        },
      }),
      locationHref: "https://signin.aliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      sessionStore,
      now: () => fakeNow,
      cooldownMs: AUTO_LOGIN_COOLDOWN_MS,
      waitTimeoutMs: 5,
      pollIntervalMs: 1,
    });
    expect(thirdSubmit.clickCount).toBe(1);
  });

  test("injects sub-account login link on passport.aliyun.com and prevents duplicate injection", async () => {
    const loginLinks = new FakeElement();
    const topWindow = {
      location: {
        href: "https://passport.aliyun.com/havanaone/login/login.htm?lang=zh_CN",
      },
    } as unknown as Window;

    const fakeDocument = createFakeDocument({
      elementsBySelector: { ".login-links": loginLinks },
    });

    await runContentScript({
      documentRef: fakeDocument,
      locationHref:
        "https://passport.aliyun.com/havanaone/login/login.htm?lang=zh_CN",
      topWindow,
      storageArea: undefined,
      waitTimeoutMs: 200,
    });

    await runContentScript({
      documentRef: fakeDocument,
      locationHref:
        "https://passport.aliyun.com/havanaone/login/login.htm?lang=zh_CN",
      topWindow,
      storageArea: undefined,
      waitTimeoutMs: 200,
    });

    expect(loginLinks.children.length).toBe(1);
    const injectedLink = loginLinks.children[0];
    expect(injectedLink.textContent).toBe(SUB_ACCOUNT_LINK_TEXT);
    expect(injectedLink.href).toBe(SUB_ACCOUNT_LOGIN_URL);
    expect(injectedLink.target).toBe("_top");
    expect(injectedLink.style.cssText).toBe(SUB_ACCOUNT_LINK_STYLE);
    expect(injectedLink.getAttribute(SUB_ACCOUNT_LINK_MARKER_ATTR)).toBe(
      "true",
    );

    const clickOutcome = injectedLink.dispatchClick();
    expect(clickOutcome.defaultPrevented).toBe(true);
    expect(topWindow.location.href).toBe(SUB_ACCOUNT_LOGIN_URL);
  });

  test("distinguishes exact passport hostname from callback query strings", async () => {
    expect(
      isPassportHost("https://passport.aliyun.com/havanaone/login/login.htm"),
    ).toBe(true);
    expect(
      isPassportHost(
        "https://signin.aliyun.com/login.htm?callback=https://passport.aliyun.com/mini_login.htm",
      ),
    ).toBe(false);
    expect(isPassportHost("not-a-valid-url")).toBe(false);

    const loginNameInput = new FakeElement();
    const loginPasswordInput = new FakeElement();
    const submitButton = new FakeElement();
    const { storage } = createFakeStorage({
      account: { username: "alice@demo.onaliyun.com", password: "secret" },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          loginName: loginNameInput,
          loginPassword: loginPasswordInput,
        },
        elementsBySelector: {
          'button[data-testid="login-submit"]': submitButton,
        },
      }),
      locationHref:
        "https://signin.aliyun.com/login.htm?callback=https://passport.aliyun.com/mini_login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 200,
    });

    expect(loginNameInput.value).toBe("alice@demo.onaliyun.com");
    expect(loginPasswordInput.value).toBe("secret");
    expect(submitButton.clickCount).toBe(1);
  });

  test("does not throw when .login-links is missing on passport page", async () => {
    await runContentScript({
      documentRef: createFakeDocument({}),
      locationHref: "https://passport.aliyun.com/mini_login.htm",
      topWindow: null,
      storageArea: undefined,
      waitTimeoutMs: 5,
      pollIntervalMs: 1,
    });
  });

  test("completes 2026 two-step RAM SPA login with pre-filled domain and React events", async () => {
    const loginNameInput = new FakeElement();
    loginNameInput.value = "@example-company.onaliyun.com";
    const passwordContainer = new FakeElement();
    passwordContainer.style.display = "none";
    const loginPasswordInput = new FakeElement();
    passwordContainer.appendChild(loginPasswordInput);

    const submitButton = new FakeElement();
    let step = 1;
    let submittedUsername = "";
    let submittedPassword = "";
    submitButton.onClick(() => {
      if (step === 1) {
        step = 2;
        passwordContainer.style.display = "block";
        return;
      }
      submittedUsername = loginNameInput.value;
      submittedPassword = loginPasswordInput.value;
    });

    const { storage } = createFakeStorage({
      account: {
        username: "alice@example-company.onaliyun.com",
        password: "ram-password-42",
      },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          loginName: loginNameInput,
          loginPassword: loginPasswordInput,
        },
        elementsBySelector: {
          'button[data-testid="login-submit"]': submitButton,
        },
        referrer: "https://www.aliyun.com/",
      }),
      locationHref:
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 500,
    });

    expect(loginNameInput.value).toBe("alice@example-company.onaliyun.com");
    expect(loginNameInput.dispatchedEvents).toEqual(["input", "change"]);
    expect(loginPasswordInput.value).toBe("ram-password-42");
    expect(loginPasswordInput.dispatchedEvents).toEqual(["input", "change"]);
    expect(submitButton.clickCount).toBe(2);
    expect(submittedUsername).toBe("alice@example-company.onaliyun.com");
    expect(submittedPassword).toBe("ram-password-42");
  });

  test("completes 2026 single-step RAM SPA login when password is already visible", async () => {
    const loginNameInput = new FakeElement();
    loginNameInput.value = "@example-company.onaliyun.com";
    const loginPasswordInput = new FakeElement();
    const submitButton = new FakeElement();
    const { storage } = createFakeStorage({
      account: {
        username: "bob@example-company.onaliyun.com",
        password: "ram-password-99",
      },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          loginName: loginNameInput,
          loginPassword: loginPasswordInput,
        },
        elementsBySelector: {
          'button[data-testid="login-submit"]': submitButton,
        },
      }),
      locationHref: "https://signin.aliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 500,
    });

    expect(loginNameInput.value).toBe("bob@example-company.onaliyun.com");
    expect(loginPasswordInput.value).toBe("ram-password-99");
    expect(submitButton.clickCount).toBe(1);
  });

  test("fills username without clicking next on logout referrer in 2026 RAM SPA", async () => {
    const loginNameInput = new FakeElement();
    loginNameInput.value = "@example-company.onaliyun.com";
    const passwordContainer = new FakeElement();
    passwordContainer.style.display = "none";
    const loginPasswordInput = new FakeElement();
    passwordContainer.appendChild(loginPasswordInput);
    const submitButton = new FakeElement();
    const { storage } = createFakeStorage({
      account: {
        username: "alice@example-company.onaliyun.com",
        password: "ram-password-42",
      },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          loginName: loginNameInput,
          loginPassword: loginPasswordInput,
        },
        elementsBySelector: {
          'button[data-testid="login-submit"]': submitButton,
        },
        referrer: "https://passport.aliyun.com/logout.htm",
      }),
      locationHref:
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 200,
    });

    expect(loginNameInput.value).toBe("alice@example-company.onaliyun.com");
    expect(loginPasswordInput.value).toBe("");
    expect(submitButton.clickCount).toBe(0);
  });

  test("fills credentials and submits legacy login form on signin page", async () => {
    const usernameInput = new FakeElement();
    const passwordInput = new FakeElement();
    const loginForm = new FakeElement();
    const { storage } = createFakeStorage({
      account: { username: "bob@demo.onaliyun.com", password: "demo-password" },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          user_principal_name: usernameInput,
          password_ims: passwordInput,
        },
        elementsBySelector: {
          ".login-form": loginForm,
        },
        referrer: "https://www.aliyun.com/",
      }),
      locationHref: "https://signin.aliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 200,
    });

    expect(usernameInput.value).toBe("bob@demo.onaliyun.com");
    expect(passwordInput.value).toBe("demo-password");
    expect(loginForm.submitCount).toBe(1);
  });

  test("fills credentials without submitting when coming from logout referrer on legacy page", async () => {
    const usernameInput = new FakeElement();
    const passwordInput = new FakeElement();
    const loginForm = new FakeElement();
    const { storage } = createFakeStorage({
      account: { username: "bob@demo.onaliyun.com", password: "demo-password" },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          user_principal_name: usernameInput,
          password_ims: passwordInput,
        },
        elementsBySelector: {
          ".login-form": loginForm,
        },
        referrer: "https://passport.aliyun.com/logout.htm",
      }),
      locationHref: "https://signin.aliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 200,
    });

    expect(usernameInput.value).toBe("bob@demo.onaliyun.com");
    expect(passwordInput.value).toBe("demo-password");
    expect(loginForm.submitCount).toBe(0);
  });

  test("returns early when account credentials are missing or incomplete", async () => {
    const usernameInput = new FakeElement();
    const passwordInput = new FakeElement();
    const loginForm = new FakeElement();
    const { storage } = createFakeStorage({
      account: { username: "only-username", password: "" },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          user_principal_name: usernameInput,
          password_ims: passwordInput,
        },
        elementsBySelector: {
          ".login-form": loginForm,
        },
      }),
      locationHref: "https://signin.aliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 200,
    });

    expect(usernameInput.value).toBe("");
    expect(passwordInput.value).toBe("");
    expect(loginForm.submitCount).toBe(0);
  });

  test("does not throw when .login-form is missing on legacy page", async () => {
    const usernameInput = new FakeElement();
    const passwordInput = new FakeElement();
    const { storage } = createFakeStorage({
      account: { username: "bob@demo.onaliyun.com", password: "demo-password" },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          user_principal_name: usernameInput,
          password_ims: passwordInput,
        },
      }),
      locationHref: "https://signin.aliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 200,
    });

    expect(usernameInput.value).toBe("bob@demo.onaliyun.com");
    expect(passwordInput.value).toBe("demo-password");
  });

  test("ignores post-login password reset screen sharing signin login URL", async () => {
    const newPasswordInput = new FakeElement();
    const confirmPasswordInput = new FakeElement();
    const confirmResetButton = new FakeElement();
    const { storage } = createFakeStorage({
      account: { username: "alice", password: "ram-password-42" },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          newPassword: newPasswordInput,
          confirmPassword: confirmPasswordInput,
        },
        elementsBySelector: {
          "form button.next-btn-primary": confirmResetButton,
        },
      }),
      locationHref:
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 5,
      pollIntervalMs: 1,
    });

    expect(newPasswordInput.value).toBe("");
    expect(confirmPasswordInput.value).toBe("");
    expect(confirmResetButton.clickCount).toBe(0);
  });

  test("stops cleanly without retrying when step 1 does not reveal password input", async () => {
    const loginNameInput = new FakeElement();
    loginNameInput.value = "@example-company.onaliyun.com";
    const passwordContainer = new FakeElement();
    passwordContainer.style.display = "none";
    const loginPasswordInput = new FakeElement();
    passwordContainer.appendChild(loginPasswordInput);
    const submitButton = new FakeElement();
    const { storage } = createFakeStorage({
      account: {
        username: "alice@example-company.onaliyun.com",
        password: "ram-password-42",
      },
    });

    await runContentScript({
      documentRef: createFakeDocument({
        elementsById: {
          loginName: loginNameInput,
          loginPassword: loginPasswordInput,
        },
        elementsBySelector: {
          'button[data-testid="login-submit"]': submitButton,
        },
      }),
      locationHref:
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm",
      topWindow: null,
      storageArea: storage,
      waitTimeoutMs: 5,
      pollIntervalMs: 1,
    });

    expect(loginNameInput.value).toBe("alice@example-company.onaliyun.com");
    expect(loginPasswordInput.value).toBe("");
    expect(submitButton.clickCount).toBe(1);
  });
});

describe("account storage security and migration", () => {
  test("migrates legacy sync credentials to local storage and deletes cloud copy", async () => {
    const local = createFakeStorage();
    const sync = createFakeStorage({
      account: {
        username: "alice@example-company.onaliyun.com",
        password: "pw",
      },
    });
    const store = createAccountStorage({
      local: local.storage,
      sync: sync.storage,
    });
    expect(store).toBeDefined();

    const loaded = await store?.get("account");
    expect(loaded?.account).toEqual({
      username: "alice@example-company.onaliyun.com",
      password: "pw",
    });
    expect(local.state.account).toEqual({
      username: "alice@example-company.onaliyun.com",
      password: "pw",
    });
    expect(sync.state.account).toBeUndefined();
  });

  test("writes to local and removes legacy sync copy on set and remove", async () => {
    const local = createFakeStorage();
    const sync = createFakeStorage({
      account: {
        username: "old@example-company.onaliyun.com",
        password: "old",
      },
    });
    const store = createAccountStorage({
      local: local.storage,
      sync: sync.storage,
    });

    await store?.set({
      account: {
        username: "new@example-company.onaliyun.com",
        password: "new",
      },
    });
    expect(local.state.account?.username).toBe(
      "new@example-company.onaliyun.com",
    );
    expect(sync.state.account).toBeUndefined();

    await store?.remove?.("account");
    expect(local.state.account).toBeUndefined();
    expect(sync.state.account).toBeUndefined();
  });
});

describe("livereload origin guard", () => {
  test("allows empty and extension origins while rejecting web origins", () => {
    expect(isAllowedLiveReloadOrigin(null)).toBe(true);
    expect(isAllowedLiveReloadOrigin("")).toBe(true);
    expect(isAllowedLiveReloadOrigin("chrome-extension://abcdef")).toBe(true);
    expect(isAllowedLiveReloadOrigin("moz-extension://abcdef")).toBe(true);
    expect(isAllowedLiveReloadOrigin("https://evil.example")).toBe(false);
    expect(isAllowedLiveReloadOrigin("http://localhost:3000")).toBe(false);
    expect(isAllowedLiveReloadOrigin("null")).toBe(false);
  });
});

describe("comment scanner", () => {
  test("detects real comments and ignores strings, template URLs, regexes, and machine directives", () => {
    const sample = [
      '/// <reference types="bun" />',
      "// @ts-expect-error allowed",
      'const pattern = "https://*.aliyun.com/*";',
      "const socketUrl = `ws://127.0.0.1:${port}/livereload`;",
      "const regex = /https?:\\/\\/|\\/\\*/g;",
      "const ratio = a / b;",
      "const bad = 1; // disallowed comment",
      "const nested = `${(() => { /* inside template */ return 1; })()}`;",
    ].join("\n");

    const findings = findDisallowedComments(sample);
    expect(findings.length).toBe(2);
    expect(findings[0].line).toBe(7);
    expect(findings[0].text).toBe("// disallowed comment");
    expect(findings[1].line).toBe(8);
    expect(findings[1].text).toBe("/* inside template */");
  });

  test("handles escaped quotes, regex character classes, and multiline comments accurately", () => {
    const sample = [
      'const escaped = "quote: \\" // not a comment";',
      "const classRegex = /[/*]+/g;",
      "const multi = 1; /* line three",
      "still comment */",
      "const ok = 2;",
    ].join("\n");

    const findings = findDisallowedComments(sample);
    expect(findings.length).toBe(1);
    expect(findings[0].line).toBe(3);
    expect(findings[0].text).toBe("/* line three\nstill comment */");
  });
});

describe("chrome match pattern helper", () => {
  test("matches ports, fragments, uppercase schemes, and <all_urls> identically to URL rules", () => {
    expect(
      matchesChromePattern(
        "<all_urls>",
        "https://signin.aliyun.com:8443/login.htm#section",
      ),
    ).toBe(true);
    expect(matchesChromePattern("<all_urls>", "ftp://example.com/file")).toBe(
      false,
    );
    expect(
      matchesChromePattern(
        "https://signin.aliyun.com/login.htm",
        "HTTPS://SIGNIN.ALIYUN.COM:443/login.htm#frag",
      ),
    ).toBe(true);
    expect(
      matchesChromePattern(
        "https://signin.aliyun.com/*",
        "https://signin.aliyun.com?callback=1",
      ),
    ).toBe(true);
    expect(
      matchesChromePattern(
        "https://signin.aliyun.com/*",
        "https://signin.aliyun.com:abc/login.htm",
      ),
    ).toBe(false);
    expect(
      matchesChromePattern("https://signin.aliyun.com/*", "not-a-url"),
    ).toBe(false);
  });
  test("matches exact hosts, subdomain wildcards, and path globs while rejecting spoofs", () => {
    expect(
      matchesChromePattern(
        "https://signin.aliyun.com/*/login.htm*",
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm?callback=foo",
      ),
    ).toBe(true);
    expect(
      matchesChromePattern(
        "https://passport.aliyun.com/havanaone/login/login.htm*",
        "https://passport.aliyun.com/havanaone/login/login.htm?lang=zh_CN",
      ),
    ).toBe(true);
    expect(
      matchesChromePattern(
        "https://*.aliyun.com/*",
        "https://aliyun.com/console",
      ),
    ).toBe(true);
    expect(
      matchesChromePattern(
        "https://*.aliyun.com/*",
        "https://evil-aliyun.com/login.htm",
      ),
    ).toBe(false);
    expect(
      matchesChromePattern(
        "https://signin.aliyun.com/login.htm",
        "http://signin.aliyun.com/login.htm",
      ),
    ).toBe(false);
    expect(
      matchesAnyPattern(
        ["https://passport.aliyun.com/havanaone/login/login.htm*"],
        "https://passport.aliyun.com.evil.com/havanaone/login/login.htm",
      ),
    ).toBe(false);
  });
});

describe("extension namespace resolver", () => {
  test("resolves chrome APIs in service worker global without window", () => {
    const chromeStorage = { sync: { marker: "chrome-sync" } };
    const chromeRuntime = { id: "chrome-runtime" };
    const resolved = resolveExtensionApi({
      chrome: { storage: chromeStorage, runtime: chromeRuntime },
    });

    expect(resolved.storage).toBe(chromeStorage as never);
    expect(resolved.runtime).toBe(chromeRuntime as never);
    expect(resolved.tabs).toBeNull();
  });

  test("prefers browser namespace over chrome namespace", () => {
    const chromeRuntime = { id: "chrome-runtime" };
    const browserRuntime = { id: "browser-runtime" };
    const browserAction = { marker: "browser-action" };
    const chromeAction = { marker: "chrome-action" };
    const resolved = resolveExtensionApi({
      chrome: { runtime: chromeRuntime, action: chromeAction },
      browser: { runtime: browserRuntime, action: browserAction },
    });

    expect(resolved.runtime).toBe(browserRuntime as never);
    expect(resolved.action).toBe(browserAction as never);
  });

  test("resolves browserAction when provided by browser namespace", () => {
    const legacyBrowserAction = { marker: "legacy-browser-action" };
    const resolved = resolveExtensionApi({
      browser: { browserAction: legacyBrowserAction },
    });

    expect(resolved.browserAction).toBe(legacyBrowserAction);
  });
});

describe("livereload client", () => {
  test("triggers reload only on valid reload command message", async () => {
    let reloadCount = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, currentServer) {
        if (currentServer.upgrade(request)) {
          return;
        }
        return new Response("Not Found", { status: 404 });
      },
      websocket: {
        open(socket) {
          socket.send("not-json");
          socket.send(JSON.stringify({ command: "noop" }));
          socket.send(JSON.stringify({ command: "reload" }));
        },
        message() {
          void 0;
        },
      },
    });

    let clientSocket: WebSocket | undefined;
    try {
      const reloadedPromise = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Timed out waiting for reload")),
          3000,
        );
        clientSocket = connectLiveReload("127.0.0.1", server.port, () => {
          reloadCount += 1;
          clearTimeout(timeout);
          resolve();
        });
      });
      await reloadedPromise;
      await Bun.sleep(10);
      expect(reloadCount).toBe(1);
    } finally {
      clientSocket?.close();
      void server.stop(true);
    }
  });
});

describe("build and dist artifacts", () => {
  test("development build emits sourcemaps and injects livereload service worker", async () => {
    await withTempDirectory(async (tempOutputRoot) => {
      const result = await buildExtension({
        target: "chrome",
        production: false,
        outputRoot: tempOutputRoot,
      });
      const manifestPath = path.join(result.buildDirectory, "manifest.json");
      const devManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        background?: { service_worker?: string };
      };
      expect(devManifest.background?.service_worker).toBe(
        "scripts/background.js",
      );
      const backgroundPath = path.join(
        result.buildDirectory,
        "scripts",
        "background.js",
      );
      const backgroundMapPath = path.join(
        result.buildDirectory,
        "scripts",
        "background.js.map",
      );
      expect(existsSync(backgroundPath)).toBe(true);
      expect(existsSync(backgroundMapPath)).toBe(true);
      const backgroundSource = readFileSync(backgroundPath, "utf8");
      expect(backgroundSource).toContain("connectLiveReload");
      expect(backgroundSource).toContain("localhost");
      expect(backgroundSource).toContain("35729");
      expect(backgroundSource).toContain("/livereload");
    });
  });

  test("production build and zip emit least-privilege MV3 bundle without background worker", async () => {
    await withTempDirectory(async (tempOutputRoot) => {
      const result = await buildExtension({
        target: "chrome",
        production: true,
        zip: true,
        outputRoot: tempOutputRoot,
      });

      const manifestPath = path.join(result.buildDirectory, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        manifest_version: number;
        background?: { service_worker: string };
        permissions: string[];
        host_permissions?: string[];
        action: { default_popup: string };
        content_scripts: Array<{ matches: string[] }>;
      };

      expect(manifest.manifest_version).toBe(3);
      expect(manifest.background).toBeUndefined();
      expect(manifest.permissions).toEqual(["storage"]);
      expect(manifest.host_permissions).toBeUndefined();
      expect(manifest.action.default_popup).toBe("popup.html");
      expect(manifest.content_scripts[0].matches).toContain(
        "https://passport.aliyun.com/havanaone/login/login.htm*",
      );

      const requiredFiles = [
        "popup.html",
        "styles/popup.css",
        "icons/icon-16.png",
        "icons/icon-19.png",
        "icons/icon-38.png",
        "icons/icon-64.png",
        "icons/icon-128.png",
        "scripts/contentscript.js",
        "scripts/popup.js",
      ];
      for (const relativeFile of requiredFiles) {
        expect(existsSync(path.join(result.buildDirectory, relativeFile))).toBe(
          true,
        );
      }

      expect(
        existsSync(path.join(result.buildDirectory, "scripts/background.js")),
      ).toBe(false);

      for (const scriptFile of ["contentscript.js", "popup.js"]) {
        const source = readFileSync(
          path.join(result.buildDirectory, "scripts", scriptFile),
          "utf8",
        );
        expect(source).not.toContain("35729");
        expect(source).not.toMatch(/^\s*(import|export)\s/m);
      }

      expect(
        existsSync(
          path.join(result.buildDirectory, "scripts", "background.js.map"),
        ),
      ).toBe(false);

      expect(result.zipPath).not.toBeNull();
      const zipPath = result.zipPath as string;
      const zipEntries = await new Bun.Archive(
        await Bun.file(zipPath).bytes(),
      ).files();
      for (const entry of [
        "manifest.json",
        "popup.html",
        "scripts/contentscript.js",
        "scripts/popup.js",
        "styles/popup.css",
        "icons/icon-64.png",
        "icons/icon-128.png",
      ]) {
        expect(zipEntries.has(entry)).toBe(true);
      }
      expect(zipEntries.has("scripts/background.js")).toBe(false);
    });
  });

  test("consecutive production zip builds are byte-for-byte deterministic", async () => {
    await withTempDirectory(async (firstOutputRoot) => {
      await withTempDirectory(async (secondOutputRoot) => {
        const [firstResult, secondResult] = await Promise.all([
          buildExtension({
            target: "chrome",
            production: true,
            zip: true,
            outputRoot: firstOutputRoot,
          }),
          buildExtension({
            target: "chrome",
            production: true,
            zip: true,
            outputRoot: secondOutputRoot,
          }),
        ]);

        const firstHash = new Bun.CryptoHasher("sha256")
          .update(readFileSync(firstResult.zipPath as string))
          .digest("hex");
        const secondHash = new Bun.CryptoHasher("sha256")
          .update(readFileSync(secondResult.zipPath as string))
          .digest("hex");

        expect(firstHash).toBe(secondHash);
      });
    });
  });
});

describe("validateCiWorkflowSource", () => {
  test("accepts the repository workflow file with zero findings", () => {
    const workflowPath = path.resolve(
      import.meta.dir,
      "..",
      ".github",
      "workflows",
      "ci.yml",
    );
    const yamlText = readFileSync(workflowPath, "utf8");
    expect(validateCiWorkflowSource(yamlText)).toEqual([]);
  });

  test("rejects unpinned actions, missing security controls, and duplicate triggers", () => {
    const insecureWorkflow = `
name: CI
on:
  push:
  pull_request:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6
        with:
          bun-version: "latest"
`;
    const failures = validateCiWorkflowSource(insecureWorkflow);
    expect(failures.some((item) => item.includes("permissions"))).toBe(true);
    expect(failures.some((item) => item.includes("concurrency"))).toBe(true);
    expect(failures.some((item) => item.includes("on.push.branches"))).toBe(
      true,
    );
    expect(failures.some((item) => item.includes("timeout-minutes"))).toBe(
      true,
    );
    expect(failures.some((item) => item.includes("actions/checkout@v4"))).toBe(
      true,
    );
    expect(failures.some((item) => item.includes("bun-version"))).toBe(true);
  });

  test("rejects checkout step without persist-credentials false", () => {
    const workflowMissingPersistFalse = `
name: CI
on:
  push:
    branches:
      - master
permissions:
  contents: read
concurrency:
  group: ci-master
  cancel-in-progress: true
jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
`;
    const failures = validateCiWorkflowSource(workflowMissingPersistFalse);
    expect(failures.some((item) => item.includes("persist-credentials"))).toBe(
      true,
    );
  });
});
