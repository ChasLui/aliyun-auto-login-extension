# AGENTS.md

## Toolchain

- Runtime / bundler / test runner / linter / formatter / type checker: `bun` (`>= 1.5.0`)
  - Built-in `bun check`, `bun lint --type-aware`, `bun fmt`, `bun test`, `Bun.build`, `Bun.Archive({ format: "zip" })`, `Bun.Image`, `Bun.Transpiler`, `Bun.YAML.parse` (no third-party Biome, TypeScript CLI, or fflate).
  - Local GitHub Actions workflow linter: `arbitre` (`packslip:github.com/jdx/arbitre`, the v3 successor to `jactionlint`/`actionlint`).
- Language: TypeScript (`strict: true`, `noEmit: true`)
- Extension target: Chrome Manifest V3 (`manifest.json`, version synced with `package.json`)

## Canonical Verification Gates

- Fast deterministic gate (run after every edit, runs in CI): `bun run check`
  - Runs `bun fmt --no-script --check`, `bun lint --no-script --type-aware --max-warnings=0`, `bun check --no-script`, `bun test`, `bun run build`, `bun run dist`, and `bun run scripts/verify-extension.ts` (including `.github/workflows/ci.yml` security invariants via `Bun.YAML.parse` and `engines.bun` pinning).
  - When editing `.github/workflows/ci.yml`, also run `arbitre .github/workflows/ci.yml`.
- Real-browser E2E gate (isolated temporary profile, builds into temp dir, loads via CDP `Extensions.loadUnpacked`): `bun run test:e2e`
  - Auto-detects `CHROME_BIN`, `ego lite`, `Google Chrome`, or `Chromium`.
- Live Aliyun DOM drift check (read-only, no credentials or submissions): `bun run verify:live-dom`
  - Verifies live redirect URLs match `manifest.json` patterns and live DOM selectors still exist.
- Reload unpacked extension in running `ego-lite` (default profile `Default`, matches by exact path): `bun run reload:ego`
  - Pass `--profile="Profile 4"` to target another profile; waits for `reloading === false` and fails if `manifestErrors` or `runtimeErrors` are non-empty.
- Format autofix: `bun run format`
- Frozen dependency install: `bun install --frozen-lockfile`

## Functional Invariants

- Least-privilege MV3 manifest:
  - `permissions`: `["storage"]` only (no `activeTab`, no `host_permissions`).
  - No `background.service_worker` in production builds; livereload Service Worker is injected only in development builds (`bun run build:dev` / `bun run watch`).
  - `package.json` version must equal `manifest.json` version.
- Popup DOM selectors: `#account-form`, `#username`, `#password`, `#save`, `#clear`, `#status` (supports Enter submit, username trimming while preserving password whitespace, Clear button removing `"account"`, light/dark theme).
- Content script DOM selectors:
  - 2026 RAM SPA: `#loginName`, `#loginPassword`, `button[data-testid="login-submit"]`, `.next-form` (must use `HTMLInputElement.prototype` native value setter + `input`/`change` events so React controlled state updates).
  - Legacy fallback: `.login-links`, `#user_principal_name`, `#password_ims`, `.login-form`.
- Storage key: `"account"` (`{ username, password }`), stored in `chrome.storage.local` (never uploaded to browser cloud sync); legacy `chrome.storage.sync` credentials are automatically migrated to `local` on first read and removed from `sync`.
- Cross-tenant safety: tenant-specific pages (`signin.aliyun.com/<tenant>/login.htm` or pre-filled `@domain`) require `account.username` to include `@<tenant>` matching the page; bare short usernames or mismatched domains are ignored.
- Anti-loop guard: `sessionStorage` key `aalogin_last_attempt_ts` applies a 15s cooldown after each auto-submit attempt in addition to `passport.aliyun.com/logout.htm` referrer and logout URL checks.
- Security hygiene: `scripts/verify-extension.ts` rejects private keys, access tokens, hardcoded local user home paths, and `.pem`/`.crx`/`.env*` files; `scripts/dev.ts` only accepts WebSocket upgrades from `chrome-extension://`, `moz-extension://`, or empty `Origin`.
- URLs:
  - Main login entry check: exact hostname match `new URL(location.href).hostname === "passport.aliyun.com"` (including `passport.aliyun.com/havanaone/login/login.htm*`).
  - Redirect target: `https://signin.aliyun.com/login.htm` (injected link sets `href` and `target="_top"`).
  - Logout referrer marker: `passport.aliyun.com/logout.htm`.
- Zero comments in source code (`src/`, `scripts/`, `tests/`); only machine directives (`/// <reference`, `// @ts-`) are permitted and enforced by `scripts/verify-extension.ts`.

## Known Pitfalls

- MV3 content scripts and popup scripts must be bundled with `format: "iife"`; top-level `import`/`export` syntax breaks execution in non-module script contexts.
- Modern Chrome defaults cross-origin `Referrer-Policy` to `strict-origin-when-cross-origin`, stripping `/logout.htm` from `document.referrer`; E2E logout fixtures explicitly set `<meta name="referrer" content="no-referrer-when-downgrade">` to exercise the original referrer check without altering production logic.
- `scripts/build.ts` sorts zip entries and sets `File.lastModified` to `Date.UTC(1980, 0, 1, 0, 0, 0)` (the DOS ZIP epoch) with `Bun.Archive({ format: "zip" })` so `dist/chrome.zip` is byte-for-byte deterministic across builds.
- Never use `"latest"` or `"*"` dependency specifiers in `package.json`; `scripts/verify-extension.ts` rejects unpinned dependencies.
- Keep unit tests and E2E builds isolated via `outputRoot` and `withIsolatedBrowser` so they never overwrite workspace `build/` or `dist/`.
- Synthetic E2E fixtures prove code logic against assumed DOM; run `bun run verify:live-dom` whenever Aliyun changes login flows or redirect URLs.
- Post-login intermediate screens (such as password-expiry reset or MFA) share the `signin.aliyun.com/<tenant>/login.htm` URL; the content script must only act when `#loginName`/`#loginPassword` (or legacy `#user_principal_name`/`#password_ims`) exist and must never click unrelated primary buttons or retry failed steps.
- `ego-lite` supports multiple profiles (`Default`「工作」, etc.); confirm the target profile before reloading and prefer `bun run reload:ego` (matches unpacked extension by exact path, no hardcoded extension ID).
- GitHub Actions `actions/checkout@v4` triggers Node.js 20 deprecation warnings; pin every workflow action to a full 40-character commit SHA and keep `persist-credentials: false`, `permissions: { contents: read }`, `concurrency`, `timeout-minutes`, and `on.push.branches` (enforced by `scripts/verify-extension.ts`).
- This repository is a fork of `colorhook/aliyun-auto-login-extension`; always pass `--repo ChasLui/aliyun-auto-login-extension --base master` to `gh pr create`/`view`/`merge`.
- Use `git diff --no-ext-diff` for raw patch, whitespace, and privacy scans so external semantic diff drivers (such as `sem`) do not alter the output.
