import { readFileSync } from "node:fs";
import path from "node:path";
import {
  assert,
  evaluate,
  waitForCondition,
  withIsolatedBrowser,
} from "./lib/cdp";
import { matchesAnyPattern } from "./lib/match-pattern";

const projectRoot = path.resolve(import.meta.dir, "..");
const manifestPath = path.join(projectRoot, "manifest.json");
const livePassportUrl = "https://passport.aliyun.com/mini_login.htm";
const liveSigninUrl =
  process.env.LIVE_SIGNIN_URL || "https://signin.aliyun.com/login.htm";

const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
  content_scripts?: Array<{ matches?: string[] }>;
};
const matchPatterns = manifest.content_scripts?.[0]?.matches ?? [];
assert(
  matchPatterns.length > 0,
  "manifest.json has no content_scripts matches",
);

await withIsolatedBrowser({ prefix: "aalogin-live-dom-" }, async ({ cdp }) => {
  const checkPassport = async () => {
    const targetCreated = await cdp.send("Target.createTarget", {
      url: "about:blank",
    });
    const attached = await cdp.send("Target.attachToTarget", {
      targetId: String(targetCreated.targetId),
      flatten: true,
    });
    const sessionId = String(attached.sessionId);
    await Promise.all([
      cdp.send("Page.enable", {}, sessionId),
      cdp.send("Runtime.enable", {}, sessionId),
    ]);
    await cdp.send("Page.navigate", { url: livePassportUrl }, sessionId);
    await waitForCondition(
      () =>
        evaluate<boolean>(
          cdp,
          sessionId,
          'Boolean(document.querySelector(".login-links"))',
        ),
      "live passport .login-links selector",
      15000,
    );
    const passportState = await evaluate<{
      finalUrl: string;
      hasLoginLinks: boolean;
    }>(
      cdp,
      sessionId,
      `({
          finalUrl: location.href,
          hasLoginLinks: Boolean(document.querySelector(".login-links"))
        })`,
    );
    assert(
      matchesAnyPattern(matchPatterns, passportState.finalUrl),
      `Live passport redirected URL is not matched by manifest.json: ${passportState.finalUrl}`,
    );
    assert(passportState.hasLoginLinks, "Live passport missing .login-links");
    console.log("PASS: live passport DOM matched", passportState.finalUrl);
  };

  const checkSignin = async () => {
    const targetCreated = await cdp.send("Target.createTarget", {
      url: "about:blank",
    });
    const attached = await cdp.send("Target.attachToTarget", {
      targetId: String(targetCreated.targetId),
      flatten: true,
    });
    const sessionId = String(attached.sessionId);
    await Promise.all([
      cdp.send("Page.enable", {}, sessionId),
      cdp.send("Runtime.enable", {}, sessionId),
    ]);
    await cdp.send("Page.navigate", { url: liveSigninUrl }, sessionId);
    await waitForCondition(
      () =>
        evaluate<boolean>(
          cdp,
          sessionId,
          'Boolean(document.getElementById("loginName"))',
        ),
      "live RAM signin #loginName selector",
      15000,
    );
    const signinState = await evaluate<{
      finalUrl: string;
      hasLoginName: boolean;
      hasLoginPassword: boolean;
      hasSubmitButton: boolean;
      hasNextForm: boolean;
    }>(
      cdp,
      sessionId,
      `({
          finalUrl: location.href,
          hasLoginName: Boolean(document.getElementById("loginName")),
          hasLoginPassword: Boolean(document.getElementById("loginPassword")),
          hasSubmitButton: Boolean(document.querySelector('button[data-testid="login-submit"]')),
          hasNextForm: Boolean(document.querySelector(".next-form"))
        })`,
    );
    assert(
      matchesAnyPattern(matchPatterns, signinState.finalUrl),
      `Live signin URL is not matched by manifest.json: ${signinState.finalUrl}`,
    );
    assert(signinState.hasLoginName, "Live signin missing #loginName");
    assert(signinState.hasLoginPassword, "Live signin missing #loginPassword");
    assert(
      signinState.hasSubmitButton,
      'Live signin missing button[data-testid="login-submit"]',
    );
    assert(signinState.hasNextForm, "Live signin missing .next-form");
    console.log("PASS: live RAM signin DOM matched", signinState.finalUrl);
  };

  await Promise.all([checkPassport(), checkSignin()]);
  console.log("ALL LIVE DOM DRIFT CHECKS PASSED");
});
