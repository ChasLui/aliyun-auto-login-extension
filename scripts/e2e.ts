import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildExtension } from "./build";
import {
  assert,
  type CdpClient,
  evaluate,
  waitForCondition,
  withIsolatedBrowser,
} from "./lib/cdp";

interface FlowTab {
  sessionId: string;
  submittedRequests: Array<{ url: string; postData: string }>;
  dispose: () => void;
}

const MODERN_SIGNIN_HTML = `<!doctype html><html><body>
  <form role="form" class="next-form next-large" action="https://signin.aliyun.com/submitted.htm" method="POST">
    <div><input id="loginName" name="username" value="@example-company.onaliyun.com"/></div>
    <div id="passwordWrap" style="display: none;"><input id="loginPassword" name="password" type="password" value=""/></div>
    <button data-testid="login-submit" type="button" class="next-btn next-large next-btn-primary">下一步</button>
  </form>
  <script>
    let step = 1;
    let trackedUser = "@example-company.onaliyun.com";
    let trackedPass = "";
    const userInput = document.getElementById("loginName");
    const passInput = document.getElementById("loginPassword");
    const passWrap = document.getElementById("passwordWrap");
    const submitBtn = document.querySelector('button[data-testid="login-submit"]');
    userInput.addEventListener("input", () => { trackedUser = userInput.value; });
    passInput.addEventListener("input", () => { trackedPass = passInput.value; });
    submitBtn.addEventListener("click", () => {
      if (step === 1) {
        if (!trackedUser || trackedUser === "@example-company.onaliyun.com") return;
        step = 2;
        passWrap.style.display = "block";
        submitBtn.textContent = "登录";
        return;
      }
      if (!trackedPass) return;
      const form = document.createElement("form");
      form.method = "POST";
      form.action = "https://signin.aliyun.com/submitted.htm";
      const u = document.createElement("input");
      u.name = "username";
      u.value = trackedUser;
      const p = document.createElement("input");
      p.name = "password";
      p.value = trackedPass;
      form.appendChild(u);
      form.appendChild(p);
      document.body.appendChild(form);
      form.submit();
    });
  </script>
</body></html>`;

async function createInterceptedTab(cdp: CdpClient): Promise<FlowTab> {
  const targetCreated = await cdp.send("Target.createTarget", {
    url: "about:blank",
  });
  const targetId = String(targetCreated.targetId);
  const attached = await cdp.send("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  const sessionId = String(attached.sessionId);

  await Promise.all([
    cdp.send("Page.enable", {}, sessionId),
    cdp.send("Runtime.enable", {}, sessionId),
    cdp.send("Log.enable", {}, sessionId),
    cdp.send(
      "Fetch.enable",
      {
        patterns: [
          {
            urlPattern: "https://passport.aliyun.com/*",
            requestStage: "Request",
          },
          {
            urlPattern: "https://signin.aliyun.com/*",
            requestStage: "Request",
          },
        ],
      },
      sessionId,
    ),
  ]);

  const submittedRequests: Array<{ url: string; postData: string }> = [];
  const offFetch = cdp.on("Fetch.requestPaused", (message) => {
    if (message.sessionId !== sessionId) {
      return;
    }
    const requestId = String(message.params?.requestId);
    const request = message.params?.request as {
      url: string;
      method: string;
      postData?: string;
    };
    const fulfillHtml = (html: string) => {
      void cdp.send(
        "Fetch.fulfillRequest",
        {
          requestId,
          responseCode: 200,
          responseHeaders: [
            { name: "content-type", value: "text/html; charset=utf-8" },
          ],
          body: Buffer.from(html, "utf8").toString("base64"),
        },
        sessionId,
      );
    };

    if (
      request.url.startsWith("https://passport.aliyun.com/mini_login.htm") ||
      request.url.startsWith(
        "https://passport.aliyun.com/havanaone/login/login.htm",
      )
    ) {
      fulfillHtml(
        '<!doctype html><html><body><div class="login-links"></div></body></html>',
      );
      return;
    }

    if (request.url.startsWith("https://passport.aliyun.com/logout.htm")) {
      const target = request.url.includes("mode=modern")
        ? "https://signin.aliyun.com/example-company.onaliyun.com/login.htm"
        : "https://signin.aliyun.com/login.htm";
      fulfillHtml(
        `<!doctype html><html><head><meta name="referrer" content="no-referrer-when-downgrade"></head><body><a id="to-signin" href="${target}">Login again</a></body></html>`,
      );
      return;
    }

    if (request.url.startsWith("https://signin.aliyun.com/submitted.htm")) {
      submittedRequests.push({
        url: request.url,
        postData: request.postData ?? "",
      });
      fulfillHtml(
        "<!doctype html><html><body><h1>Submitted</h1></body></html>",
      );
      return;
    }

    if (
      request.url.startsWith(
        "https://signin.aliyun.com/example-company.onaliyun.com/login.htm",
      )
    ) {
      fulfillHtml(MODERN_SIGNIN_HTML);
      return;
    }

    if (request.url.startsWith("https://signin.aliyun.com/login.htm")) {
      fulfillHtml(
        '<!doctype html><html><body><form class="login-form" action="https://signin.aliyun.com/submitted.htm" method="POST"><input id="user_principal_name" name="user_principal_name"/><input id="password_ims" name="password_ims" type="password"/></form></body></html>',
      );
      return;
    }

    void cdp.send("Fetch.continueRequest", { requestId }, sessionId);
  });

  return {
    sessionId,
    submittedRequests,
    dispose: () => {
      offFetch();
      void cdp.send("Target.closeTarget", { targetId }).catch(() => {
        void 0;
      });
    },
  };
}

const tempBuildRoot = mkdtempSync(path.join(tmpdir(), "aalogin-e2e-build-"));

try {
  const buildResult = await buildExtension({
    target: "chrome",
    production: true,
    outputRoot: tempBuildRoot,
  });
  const extensionDir = buildResult.buildDirectory;

  await withIsolatedBrowser(
    {
      prefix: "aalogin-e2e-profile-",
      extraArgs: ["--enable-unsafe-extension-debugging"],
    },
    async ({ cdp, browserBinary }) => {
      const consoleErrors: string[] = [];
      const pageExceptions: string[] = [];
      const logErrors: string[] = [];

      const [versionInfo, loaded] = await Promise.all([
        cdp.send("Browser.getVersion"),
        cdp.send("Extensions.loadUnpacked", { path: extensionDir }),
      ]);
      console.log("Connected to browser:", browserBinary);
      console.log("Browser version:", versionInfo.product);

      const extensionId = typeof loaded.id === "string" ? loaded.id : "";
      assert(extensionId.length > 0, "Failed to resolve loaded extension ID");
      console.log("Loaded extension ID:", extensionId);

      cdp.on("Runtime.consoleAPICalled", (message) => {
        if (message.params?.type === "error") {
          consoleErrors.push(JSON.stringify(message.params.args));
        }
      });
      cdp.on("Runtime.exceptionThrown", (message) => {
        pageExceptions.push(JSON.stringify(message.params?.exceptionDetails));
      });
      cdp.on("Log.entryAdded", (message) => {
        const entry = message.params?.entry as
          { level?: string; text?: string } | undefined;
        if (entry?.level === "error") {
          logErrors.push(entry.text ?? "unknown error");
        }
      });

      const popupTarget = await cdp.send("Target.createTarget", {
        url: "about:blank",
      });
      const popupAttached = await cdp.send("Target.attachToTarget", {
        targetId: String(popupTarget.targetId),
        flatten: true,
      });
      const popupSessionId = String(popupAttached.sessionId);

      await Promise.all([
        cdp.send("Page.enable", {}, popupSessionId),
        cdp.send("Runtime.enable", {}, popupSessionId),
        cdp.send("Log.enable", {}, popupSessionId),
      ]);

      const popupUrl = `chrome-extension://${extensionId}/popup.html`;
      await cdp.send("Page.navigate", { url: popupUrl }, popupSessionId);
      await waitForCondition(
        () =>
          evaluate<boolean>(
            cdp,
            popupSessionId,
            'document.readyState === "complete" && Boolean(document.getElementById("account-form"))',
          ),
        "popup initial load",
      );

      const initialPopupState = await evaluate<{
        username: string;
        password: string;
        hasClear: boolean;
        hasStatus: boolean;
      }>(
        cdp,
        popupSessionId,
        `({
          username: document.getElementById("username").value,
          password: document.getElementById("password").value,
          hasClear: Boolean(document.getElementById("clear")),
          hasStatus: Boolean(document.getElementById("status"))
        })`,
      );
      assert(
        initialPopupState.username === "",
        "Expected empty initial username",
      );
      assert(
        initialPopupState.password === "",
        "Expected empty initial password",
      );
      assert(initialPopupState.hasClear, "Expected #clear button");
      assert(initialPopupState.hasStatus, "Expected #status region");
      console.log("PASS: popup fresh load state verified");

      const testUsername = "e2e-sub@example-company.onaliyun.com";
      const testPassword = "e2e-test-password-123";

      await evaluate(
        cdp,
        popupSessionId,
        `(() => {
          window.__popupClosed = false;
          window.close = () => { window.__popupClosed = true; };
          document.getElementById("username").value = ${JSON.stringify(`  ${testUsername}  `)};
          document.getElementById("password").value = ${JSON.stringify(testPassword)};
          document.getElementById("account-form").requestSubmit();
        })()`,
      );
      await waitForCondition(
        () =>
          evaluate<boolean>(
            cdp,
            popupSessionId,
            "window.__popupClosed === true",
          ),
        "popup form submit and close handler",
      );

      const storedState = await evaluate<{
        localAccount: { username: string; password: string } | null;
        syncAccount: { username: string; password: string } | null;
      }>(
        cdp,
        popupSessionId,
        `(async () => {
          const localResp = await chrome.storage.local.get("account");
          const syncResp = await chrome.storage.sync.get("account");
          return {
            localAccount: localResp.account ?? null,
            syncAccount: syncResp.account ?? null
          };
        })()`,
      );
      assert(
        storedState.localAccount?.username === testUsername &&
          storedState.localAccount?.password === testPassword,
        `Unexpected local stored account: ${JSON.stringify(storedState)}`,
      );
      assert(
        storedState.syncAccount === null,
        `Expected credentials absent from chrome.storage.sync, got: ${JSON.stringify(storedState.syncAccount)}`,
      );
      console.log(
        "PASS: popup saved to chrome.storage.local (not sync) and trimmed username",
      );

      await evaluate(
        cdp,
        popupSessionId,
        'document.getElementById("clear").click()',
      );
      await waitForCondition(
        () =>
          evaluate<boolean>(
            cdp,
            popupSessionId,
            'document.getElementById("status")?.textContent === "已清空"',
          ),
        "popup clear button status",
      );
      const clearedState = await evaluate<{
        username: string;
        password: string;
        localStored: unknown;
        syncStored: unknown;
      }>(
        cdp,
        popupSessionId,
        `(async () => {
          const localResp = await chrome.storage.local.get("account");
          const syncResp = await chrome.storage.sync.get("account");
          return {
            username: document.getElementById("username").value,
            password: document.getElementById("password").value,
            localStored: localResp.account ?? null,
            syncStored: syncResp.account ?? null
          };
        })()`,
      );
      assert(clearedState.username === "", "Expected cleared username input");
      assert(clearedState.password === "", "Expected cleared password input");
      assert(
        clearedState.localStored === null && clearedState.syncStored === null,
        "Expected removed storage account from both local and sync",
      );
      console.log("PASS: popup clear button removed stored credentials");

      await evaluate(
        cdp,
        popupSessionId,
        `(() => {
          window.__popupClosed = false;
          window.close = () => { window.__popupClosed = true; };
          document.getElementById("username").value = ${JSON.stringify(testUsername)};
          document.getElementById("password").value = ${JSON.stringify(testPassword)};
          document.getElementById("save").click();
        })()`,
      );
      await waitForCondition(
        () =>
          evaluate<boolean>(
            cdp,
            popupSessionId,
            "window.__popupClosed === true",
          ),
        "popup re-save before content script tests",
      );

      await cdp.send("Page.reload", {}, popupSessionId);
      await waitForCondition(
        () =>
          evaluate<boolean>(
            cdp,
            popupSessionId,
            `document.getElementById("username")?.value === ${JSON.stringify(testUsername)}`,
          ),
        "popup reload prefill",
      );
      const reloadedPassword = await evaluate<string>(
        cdp,
        popupSessionId,
        'document.getElementById("password").value',
      );
      assert(
        reloadedPassword === testPassword,
        "Reloaded popup password mismatch",
      );
      console.log("PASS: popup reopen pre-filled saved credentials");

      const runLegacyRedirectFlow = async () => {
        const tab = await createInterceptedTab(cdp);
        try {
          await cdp.send(
            "Page.navigate",
            { url: "https://passport.aliyun.com/mini_login.htm?test=1" },
            tab.sessionId,
          );
          await waitForCondition(
            () =>
              evaluate<boolean>(
                cdp,
                tab.sessionId,
                'Boolean(document.querySelector(".login-links a"))',
              ),
            "content script injects sub-account link",
          );
          const injectedLinkInfo = await evaluate<{
            text: string;
            href: string | null;
            target: string | null;
            cursor: string;
            color: string;
          }>(
            cdp,
            tab.sessionId,
            `(() => {
              const link = document.querySelector(".login-links a");
              const computed = getComputedStyle(link);
              return {
                text: link.textContent,
                href: link.getAttribute("href"),
                target: link.getAttribute("target"),
                cursor: computed.cursor,
                color: computed.color
              };
            })()`,
          );
          assert(
            injectedLinkInfo.text === "子账号登录",
            `Unexpected link text: ${injectedLinkInfo.text}`,
          );
          assert(
            injectedLinkInfo.href === "https://signin.aliyun.com/login.htm",
            `Unexpected link href: ${injectedLinkInfo.href}`,
          );
          assert(
            injectedLinkInfo.target === "_top",
            `Unexpected link target: ${injectedLinkInfo.target}`,
          );
          assert(
            injectedLinkInfo.cursor === "pointer",
            `Unexpected cursor: ${injectedLinkInfo.cursor}`,
          );
          console.log(
            "PASS: passport.aliyun.com injected sub-account link",
            injectedLinkInfo,
          );

          await evaluate(
            cdp,
            tab.sessionId,
            'document.querySelector(".login-links a").click()',
          );
          await waitForCondition(
            () => Promise.resolve(tab.submittedRequests.length > 0),
            "click redirect to signin.aliyun.com and auto-login form submission",
          );
          const submission = tab.submittedRequests[0];
          assert(
            submission.postData.includes(encodeURIComponent(testUsername)) &&
              submission.postData.includes(encodeURIComponent(testPassword)),
            `Unexpected form postData: ${submission.postData}`,
          );
          console.log(
            "PASS: redirect + auto-login form submitted with stored credentials",
          );
        } finally {
          tab.dispose();
        }
      };

      const runLegacyLogoutFlow = async () => {
        const tab = await createInterceptedTab(cdp);
        try {
          await cdp.send(
            "Page.navigate",
            { url: "https://passport.aliyun.com/logout.htm" },
            tab.sessionId,
          );
          await waitForCondition(
            () =>
              evaluate<boolean>(
                cdp,
                tab.sessionId,
                'Boolean(document.getElementById("to-signin"))',
              ),
            "logout fixture page load",
          );
          await evaluate(
            cdp,
            tab.sessionId,
            'document.getElementById("to-signin").click()',
          );
          await waitForCondition(
            () =>
              evaluate<boolean>(
                cdp,
                tab.sessionId,
                `document.getElementById("user_principal_name")?.value === ${JSON.stringify(testUsername)}`,
              ),
            "signin page filled from logout referrer",
          );
          await Bun.sleep(250);
          const logoutPageState = await evaluate<{
            referrer: string;
            username: string;
            password: string;
          }>(
            cdp,
            tab.sessionId,
            `({
              referrer: document.referrer,
              username: document.getElementById("user_principal_name").value,
              password: document.getElementById("password_ims").value
            })`,
          );
          assert(
            logoutPageState.referrer.includes("passport.aliyun.com/logout.htm"),
            `Expected logout referrer, got: ${logoutPageState.referrer}`,
          );
          assert(
            logoutPageState.username === testUsername,
            "Username not filled after logout",
          );
          assert(
            logoutPageState.password === testPassword,
            "Password not filled after logout",
          );
          assert(
            tab.submittedRequests.length === 0,
            `Expected no auto-submit after logout, got ${tab.submittedRequests.length} submissions`,
          );
          console.log(
            "PASS: logout referrer filled credentials and skipped auto-submit",
          );
        } finally {
          tab.dispose();
        }
      };

      const runHavanaoneFlow = async () => {
        const tab = await createInterceptedTab(cdp);
        try {
          await cdp.send(
            "Page.navigate",
            {
              url: "https://passport.aliyun.com/havanaone/login/login.htm?lang=zh_CN",
            },
            tab.sessionId,
          );
          await waitForCondition(
            () =>
              evaluate<boolean>(
                cdp,
                tab.sessionId,
                'Boolean(document.querySelector(".login-links a[data-aalogin-sub-account=\\"true\\"]"))',
              ),
            "havanaone passport page injected sub-account link",
          );
          console.log(
            "PASS: passport.aliyun.com/havanaone injected sub-account link",
          );
        } finally {
          tab.dispose();
        }
      };

      const runModernAutoLoginFlow = async () => {
        const tab = await createInterceptedTab(cdp);
        try {
          await cdp.send(
            "Page.navigate",
            {
              url: "https://signin.aliyun.com/example-company.onaliyun.com/login.htm?callback=https%3A%2F%2Fhome.console.aliyun.com",
            },
            tab.sessionId,
          );
          await waitForCondition(
            () => Promise.resolve(tab.submittedRequests.length > 0),
            "2026 two-step RAM SPA auto-login submission",
          );
          const modernSubmission = tab.submittedRequests[0];
          assert(
            modernSubmission.postData.includes(
              encodeURIComponent(testUsername),
            ) &&
              modernSubmission.postData.includes(
                encodeURIComponent(testPassword),
              ),
            `Unexpected modern SPA postData: ${modernSubmission.postData}`,
          );
          console.log(
            "PASS: 2026 two-step RAM SPA completed auto-login with React input events",
          );
        } finally {
          tab.dispose();
        }
      };

      const runModernLogoutFlow = async () => {
        const tab = await createInterceptedTab(cdp);
        try {
          await cdp.send(
            "Page.navigate",
            { url: "https://passport.aliyun.com/logout.htm?mode=modern" },
            tab.sessionId,
          );
          await waitForCondition(
            () =>
              evaluate<boolean>(
                cdp,
                tab.sessionId,
                'Boolean(document.getElementById("to-signin"))',
              ),
            "modern logout fixture page load",
          );
          await evaluate(
            cdp,
            tab.sessionId,
            'document.getElementById("to-signin").click()',
          );
          await waitForCondition(
            () =>
              evaluate<boolean>(
                cdp,
                tab.sessionId,
                `document.getElementById("loginName")?.value === ${JSON.stringify(testUsername)}`,
              ),
            "2026 RAM SPA filled username from logout referrer",
          );
          await Bun.sleep(250);
          assert(
            tab.submittedRequests.length === 0,
            `Expected no auto-submit after logout on modern SPA, got ${tab.submittedRequests.length}`,
          );
          console.log(
            "PASS: 2026 RAM SPA logout referrer filled username and skipped submit",
          );
        } finally {
          tab.dispose();
        }
      };

      await Promise.all([
        runLegacyRedirectFlow(),
        runLegacyLogoutFlow(),
        runHavanaoneFlow(),
        runModernAutoLoginFlow(),
        runModernLogoutFlow(),
      ]);

      assert(
        consoleErrors.length === 0,
        `Console errors found: ${consoleErrors.join("; ")}`,
      );
      assert(
        pageExceptions.length === 0,
        `Page exceptions found: ${pageExceptions.join("; ")}`,
      );
      assert(
        logErrors.length === 0,
        `Browser/CSP log errors found: ${logErrors.join("; ")}`,
      );

      console.log("ALL E2E VERIFICATIONS PASSED WITH 0 ERRORS");
    },
  );
} finally {
  rmSync(tempBuildRoot, { recursive: true, force: true });
}
