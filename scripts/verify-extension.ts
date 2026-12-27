import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { findDisallowedComments } from "./lib/comment-scanner";
import { matchesAnyPattern } from "./lib/match-pattern";

const projectRoot = path.resolve(import.meta.dir, "..");
const buildDirectory = path.join(projectRoot, "build", "chrome");
const distZipPath = path.join(projectRoot, "dist", "chrome.zip");

interface ManifestContentScript {
  js?: string[];
  matches?: string[];
}

interface ManifestShape {
  version?: string;
  manifest_version?: unknown;
  browser_action?: unknown;
  page_action?: unknown;
  background?: {
    service_worker?: string;
    scripts?: unknown;
  };
  permissions?: unknown;
  host_permissions?: unknown;
  icons?: Record<string, string>;
  action?: {
    default_icon?: Record<string, string> | string;
    default_popup?: string;
  };
  content_scripts?: ManifestContentScript[];
}

function collectFiles(
  directoryPath: string,
  baseDirectory: string,
  predicate: (relativePosixPath: string) => boolean = () => true,
): string[] {
  if (!existsSync(directoryPath)) {
    return [];
  }
  const results: string[] = [];
  const entries = readdirSync(directoryPath, { withFileTypes: true }).sort(
    (left, right) => left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    if (entry.name === ".DS_Store") {
      continue;
    }
    const fullPath = path.join(directoryPath, entry.name);
    if (statSync(fullPath).isDirectory()) {
      results.push(...collectFiles(fullPath, baseDirectory, predicate));
      continue;
    }
    const relativePosixPath = path
      .relative(baseDirectory, fullPath)
      .split(path.sep)
      .join("/");
    if (predicate(relativePosixPath)) {
      results.push(relativePosixPath);
    }
  }
  return results;
}

async function readPngDimensions(
  filePath: string,
): Promise<{ width: number; height: number } | null> {
  try {
    const metadata = await new Bun.Image(
      await Bun.file(filePath).bytes(),
    ).metadata();
    if (metadata.format !== "png") {
      return null;
    }
    return {
      width: metadata.width,
      height: metadata.height,
    };
  } catch {
    return null;
  }
}

function checkDependencies(failures: string[]): void {
  const packageJsonPath = path.join(projectRoot, "package.json");
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    engines?: {
      bun?: string;
    };
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const bunEngine = packageJson.engines?.bun;
  if (
    typeof bunEngine !== "string" ||
    bunEngine.trim().length === 0 ||
    bunEngine === "latest" ||
    bunEngine === "*"
  ) {
    failures.push(
      `package.json engines.bun must be pinned, got "${String(bunEngine)}"`,
    );
  }
  for (const sectionName of ["dependencies", "devDependencies"] as const) {
    const section = packageJson[sectionName];
    if (!section) {
      continue;
    }
    for (const [dependencyName, versionRange] of Object.entries(section)) {
      if (versionRange === "latest" || versionRange === "*") {
        failures.push(
          `package.json ${sectionName}.${dependencyName} uses unpinned version "${versionRange}"`,
        );
      }
    }
  }
  if (!existsSync(path.join(projectRoot, "bun.lock"))) {
    failures.push("Missing bun.lock lockfile");
  }
}

function checkZeroComments(failures: string[]): void {
  const tsRoots = ["src", "scripts", "tests"];
  for (const rootName of tsRoots) {
    const rootPath = path.join(projectRoot, rootName);
    const tsFiles = collectFiles(rootPath, projectRoot, (file) =>
      file.endsWith(".ts"),
    );
    for (const relativeFile of tsFiles) {
      const sourceText = readFileSync(
        path.join(projectRoot, relativeFile),
        "utf8",
      );
      const findings = findDisallowedComments(sourceText);
      for (const finding of findings) {
        failures.push(
          `Comment found in ${relativeFile}:${finding.line}: ${finding.text}`,
        );
      }
    }
  }

  const srcPath = path.join(projectRoot, "src");
  const htmlFiles = collectFiles(srcPath, projectRoot, (file) =>
    file.endsWith(".html"),
  );
  for (const relativeFile of htmlFiles) {
    const content = readFileSync(path.join(projectRoot, relativeFile), "utf8");
    if (content.includes("<!--")) {
      failures.push(`HTML comment found in ${relativeFile}`);
    }
  }

  const cssFiles = collectFiles(srcPath, projectRoot, (file) =>
    file.endsWith(".css"),
  );
  for (const relativeFile of cssFiles) {
    const content = readFileSync(path.join(projectRoot, relativeFile), "utf8");
    if (content.includes("/*")) {
      failures.push(`CSS comment found in ${relativeFile}`);
    }
  }
}

async function checkIconEntries(
  iconMap: Record<string, string> | undefined,
  fieldName: string,
  failures: string[],
): Promise<void> {
  if (!iconMap) {
    return;
  }
  await Promise.all(
    Object.entries(iconMap).map(async ([declaredSize, relativeIconPath]) => {
      const fullIconPath = path.join(buildDirectory, relativeIconPath);
      if (!existsSync(fullIconPath)) {
        failures.push(
          `Manifest ${fieldName}.${declaredSize} references missing file: ${relativeIconPath}`,
        );
        return;
      }
      const expectedSize = Number(declaredSize);
      const dimensions = await readPngDimensions(fullIconPath);
      if (!dimensions) {
        failures.push(
          `Manifest ${fieldName}.${declaredSize} is not a valid PNG file: ${relativeIconPath}`,
        );
        return;
      }
      if (
        Number.isFinite(expectedSize) &&
        (dimensions.width !== expectedSize ||
          dimensions.height !== expectedSize)
      ) {
        failures.push(
          `Manifest ${fieldName}.${declaredSize} expected ${expectedSize}x${expectedSize}, got ${dimensions.width}x${dimensions.height}: ${relativeIconPath}`,
        );
      }
    }),
  );
}

async function checkManifestAndContracts(failures: string[]): Promise<void> {
  const packageJsonPath = path.join(projectRoot, "package.json");
  const sourceManifestPath = path.join(projectRoot, "manifest.json");
  const buildManifestPath = path.join(buildDirectory, "manifest.json");
  if (!existsSync(buildManifestPath)) {
    failures.push("Missing build/chrome/manifest.json");
    return;
  }

  const [packageJson, sourceManifest, manifest] = await Promise.all([
    Bun.file(packageJsonPath).json() as Promise<{ version?: string }>,
    Bun.file(sourceManifestPath).json() as Promise<ManifestShape>,
    Bun.file(buildManifestPath).json() as Promise<ManifestShape>,
  ]);

  if (manifest.manifest_version !== 3) {
    failures.push(
      `Expected manifest_version 3, got ${String(manifest.manifest_version)}`,
    );
  }
  if ("browser_action" in manifest) {
    failures.push("Manifest contains legacy MV2 key: browser_action");
  }
  if ("page_action" in manifest) {
    failures.push("Manifest contains legacy MV2 key: page_action");
  }
  if (manifest.background?.scripts) {
    failures.push("Manifest contains legacy MV2 key: background.scripts");
  }

  if (Array.isArray(manifest.permissions)) {
    for (const permission of manifest.permissions) {
      if (
        typeof permission === "string" &&
        (permission.includes("://") || permission === "<all_urls>")
      ) {
        failures.push(
          `Host pattern "${permission}" must be declared in host_permissions, not permissions`,
        );
      }
    }
  }

  const iconChecks: Array<Promise<void>> = [
    checkIconEntries(manifest.icons, "icons", failures),
  ];
  if (typeof manifest.action?.default_icon === "string") {
    const fullIconPath = path.join(
      buildDirectory,
      manifest.action.default_icon,
    );
    if (!existsSync(fullIconPath)) {
      failures.push(
        `Manifest action.default_icon references missing file: ${manifest.action.default_icon}`,
      );
    }
  } else {
    iconChecks.push(
      checkIconEntries(
        manifest.action?.default_icon,
        "action.default_icon",
        failures,
      ),
    );
  }

  if (manifest.action?.default_popup) {
    const popupPath = path.join(buildDirectory, manifest.action.default_popup);
    if (!existsSync(popupPath)) {
      failures.push(
        `Manifest action.default_popup references missing file: ${manifest.action.default_popup}`,
      );
    }
  }

  if (manifest.background?.service_worker) {
    const workerPath = path.join(
      buildDirectory,
      manifest.background.service_worker,
    );
    if (!existsSync(workerPath)) {
      failures.push(
        `Manifest background.service_worker references missing file: ${manifest.background.service_worker}`,
      );
    }
  }

  for (const [index, contentScript] of (
    manifest.content_scripts ?? []
  ).entries()) {
    for (const scriptFile of contentScript.js ?? []) {
      const fullScriptPath = path.join(buildDirectory, scriptFile);
      if (!existsSync(fullScriptPath)) {
        failures.push(
          `Manifest content_scripts[${index}].js references missing file: ${scriptFile}`,
        );
      }
    }
  }

  if (packageJson.version !== sourceManifest.version) {
    failures.push(
      `Version mismatch: package.json=${String(packageJson.version)} manifest.json=${String(sourceManifest.version)}`,
    );
  }

  if (!Bun.deepEquals(sourceManifest, manifest)) {
    failures.push(
      "build/chrome/manifest.json does not match root manifest.json",
    );
  }

  if (!Bun.deepEquals(manifest.permissions, ["storage"])) {
    failures.push(
      `Expected least-privilege permissions ["storage"], got ${JSON.stringify(manifest.permissions)}`,
    );
  }

  if (
    Array.isArray(manifest.host_permissions) &&
    manifest.host_permissions.length > 0
  ) {
    failures.push(
      `Unexpected host_permissions in least-privilege manifest: ${JSON.stringify(manifest.host_permissions)}`,
    );
  }

  if ("background" in manifest) {
    failures.push(
      "Production build/chrome/manifest.json must not declare an idle background service worker",
    );
  }

  if (existsSync(path.join(buildDirectory, "scripts", "background.js"))) {
    failures.push(
      "Production build/chrome/scripts/background.js must not be emitted",
    );
  }

  const matchPatterns = manifest.content_scripts?.[0]?.matches ?? [];
  const requiredUrls = [
    "https://signin.aliyun.com/login.htm",
    "https://signin.aliyun.com/login.htm?callback=https%3A%2F%2Fhome.console.aliyun.com",
    "https://signin.aliyun.com/example-company.onaliyun.com/login.htm?callback=https%3A%2F%2Fhome.console.aliyun.com",
    "https://passport.aliyun.com/mini_login.htm?lang=zh_CN",
    "https://passport.aliyun.com/havanaone/login/login.htm?lang=zh_CN&appName=aliyun",
  ];
  for (const url of requiredUrls) {
    if (!matchesAnyPattern(matchPatterns, url)) {
      failures.push(`content_scripts matches missing required URL: ${url}`);
    }
  }

  const forbiddenUrls = [
    "https://example.com/login.htm",
    "https://evil-signin.aliyun.com.attacker.test/login.htm",
    "https://passport.aliyun.com.evil.com/havanaone/login/login.htm",
  ];
  for (const url of forbiddenUrls) {
    if (matchesAnyPattern(matchPatterns, url)) {
      failures.push(`content_scripts matches unexpectedly allows URL: ${url}`);
    }
  }

  const popupHtmlPath = path.join(buildDirectory, "popup.html");
  if (existsSync(popupHtmlPath)) {
    const popupHtml = readFileSync(popupHtmlPath, "utf8");
    for (const marker of [
      'id="account-form"',
      'id="username"',
      'id="password"',
      'id="save"',
      'id="clear"',
      'id="status"',
      'src="scripts/popup.js"',
    ]) {
      if (!popupHtml.includes(marker)) {
        failures.push(
          `build/chrome/popup.html missing required marker: ${marker}`,
        );
      }
    }
  }

  const contentScriptPath = path.join(
    buildDirectory,
    "scripts",
    "contentscript.js",
  );
  if (existsSync(contentScriptPath)) {
    const contentScriptSource = readFileSync(contentScriptPath, "utf8");
    for (const marker of [
      "loginName",
      "loginPassword",
      "login-submit",
      "user_principal_name",
      "password_ims",
      "login-form",
      "passport.aliyun.com/logout.htm",
    ]) {
      if (!contentScriptSource.includes(marker)) {
        failures.push(
          `build/chrome/scripts/contentscript.js missing selector/guard marker: ${marker}`,
        );
      }
    }
  }

  await Promise.all(iconChecks);
}

function checkHtmlCsp(failures: string[]): void {
  const htmlFiles = collectFiles(buildDirectory, buildDirectory, (file) =>
    file.endsWith(".html"),
  );
  for (const relativeFile of htmlFiles) {
    const content = readFileSync(
      path.join(buildDirectory, relativeFile),
      "utf8",
    );
    const scriptTagRegex = /<script\b([^>]*)>/gi;
    let match = scriptTagRegex.exec(content);
    while (match !== null) {
      const attributes = match[1] ?? "";
      if (!/\bsrc\s*=/i.test(attributes)) {
        failures.push(`Inline <script> without src found in ${relativeFile}`);
      }
      match = scriptTagRegex.exec(content);
    }
    if (/\son[a-z]+\s*=/i.test(content)) {
      failures.push(`Inline event handler attribute found in ${relativeFile}`);
    }
    if (/javascript:/i.test(content)) {
      failures.push(`javascript: URL found in ${relativeFile}`);
    }
  }
}

async function checkBundleHygieneAndZip(failures: string[]): Promise<void> {
  const allBuildFiles = collectFiles(buildDirectory, buildDirectory);
  for (const relativeFile of allBuildFiles) {
    if (relativeFile.endsWith(".js.map")) {
      failures.push(
        `Unexpected sourcemap in production build: ${relativeFile}`,
      );
    }
  }

  const transpiler = new Bun.Transpiler({ loader: "js" });
  const scriptFiles = collectFiles(
    path.join(buildDirectory, "scripts"),
    buildDirectory,
    (file) => file.endsWith(".js"),
  );
  for (const relativeFile of scriptFiles) {
    const content = readFileSync(
      path.join(buildDirectory, relativeFile),
      "utf8",
    );
    if (content.includes("35729") || content.includes("livereload")) {
      failures.push(
        `Development livereload reference leaked into ${relativeFile}`,
      );
    }
    const scanned = transpiler.scan(content);
    if (scanned.imports.length > 0 || scanned.exports.length > 0) {
      failures.push(`Top-level ES module syntax found in ${relativeFile}`);
    }
  }

  if (!existsSync(distZipPath)) {
    failures.push("Missing dist/chrome.zip");
    return;
  }

  const archiveFiles = await new Bun.Archive(
    await Bun.file(distZipPath).bytes(),
  ).files();
  const zipFileList = [...archiveFiles.keys()].sort();
  const buildFileList = [...allBuildFiles].sort();

  for (const entryName of zipFileList) {
    if (
      entryName.includes(".git") ||
      entryName.includes("node_modules") ||
      entryName.endsWith(".js.map")
    ) {
      failures.push(`Forbidden entry inside dist/chrome.zip: ${entryName}`);
    }
  }

  const zipSet = new Set(zipFileList);
  const buildSet = new Set(buildFileList);
  for (const buildFile of buildFileList) {
    if (!zipSet.has(buildFile)) {
      failures.push(
        `File in build/chrome missing from dist/chrome.zip: ${buildFile}`,
      );
    }
  }
  for (const zipFile of zipFileList) {
    if (!buildSet.has(zipFile)) {
      failures.push(
        `Extra file in dist/chrome.zip not in build/chrome: ${zipFile}`,
      );
    }
  }
}

function checkPrivacyHygiene(failures: string[]): void {
  const sensitivePatterns: Array<{ label: string; regex: RegExp }> = [
    {
      label: "private key header",
      regex: new RegExp("BEGIN [A-Z ]*PRIVATE KEY"),
    },
    { label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
    { label: "Aliyun access key", regex: /\bLTAI[0-9A-Za-z]{12,}\b/ },
    { label: "GitHub token", regex: /\bghp_[0-9A-Za-z]{20,}\b/ },
    { label: "API secret key", regex: /\bsk-[0-9A-Za-z]{20,}\b/ },
    {
      label: "hardcoded local home path",
      regex: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//,
    },
  ];

  const scanDirectories = ["src", "scripts", "tests", ".github"];
  const textFiles: string[] = [];
  for (const directoryName of scanDirectories) {
    textFiles.push(
      ...collectFiles(
        path.join(projectRoot, directoryName),
        projectRoot,
        (file) => !file.endsWith(".png"),
      ),
    );
  }
  for (const rootFile of [
    "manifest.json",
    "package.json",
    "README.md",
    "AGENTS.md",
  ]) {
    if (existsSync(path.join(projectRoot, rootFile))) {
      textFiles.push(rootFile);
    }
  }

  for (const relativeFile of textFiles) {
    const content = readFileSync(path.join(projectRoot, relativeFile), "utf8");
    for (const rule of sensitivePatterns) {
      if (rule.regex.test(content)) {
        failures.push(
          `Potential privacy/secret leak (${rule.label}) in ${relativeFile}`,
        );
      }
    }
  }

  for (const entry of readdirSync(projectRoot, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    if (
      entry.name.endsWith(".pem") ||
      entry.name.endsWith(".crx") ||
      entry.name === ".env" ||
      entry.name.startsWith(".env.")
    ) {
      failures.push(`Sensitive file present in repository root: ${entry.name}`);
    }
  }
}

interface WorkflowStepShape {
  uses?: unknown;
  with?: unknown;
}

interface WorkflowJobShape {
  "timeout-minutes"?: unknown;
  steps?: unknown;
}

interface WorkflowShape {
  on?: unknown;
  permissions?: unknown;
  concurrency?: unknown;
  jobs?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const fullCommitShaUsesRegex = /^[^@\s]+@[0-9a-f]{40}$/;

export function validateCiWorkflowSource(yamlText: string): string[] {
  const failures: string[] = [];
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yamlText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`.github/workflows/ci.yml failed to parse as YAML: ${message}`];
  }

  if (!isPlainRecord(parsed)) {
    return [".github/workflows/ci.yml root value must be a mapping"];
  }

  const workflow = parsed as WorkflowShape;
  const permissions = workflow.permissions;
  if (
    permissions === "write-all" ||
    permissions === "read-all" ||
    !isPlainRecord(permissions) ||
    Object.keys(permissions).length === 0
  ) {
    failures.push(
      '.github/workflows/ci.yml must declare explicit least-privilege top-level "permissions" mapping',
    );
  } else {
    for (const [scope, level] of Object.entries(permissions)) {
      if (level !== "read" && level !== "none") {
        failures.push(
          `.github/workflows/ci.yml permission "${scope}" must be "read" or "none", got ${JSON.stringify(level)}`,
        );
      }
    }
    if (permissions.contents !== "read") {
      failures.push(
        '.github/workflows/ci.yml must declare permissions.contents as "read"',
      );
    }
  }

  const concurrency = workflow.concurrency;
  if (!isPlainRecord(concurrency)) {
    failures.push(
      '.github/workflows/ci.yml must declare top-level "concurrency" mapping',
    );
  } else {
    const groupValue = concurrency.group;
    if (typeof groupValue !== "string" || groupValue.trim().length === 0) {
      failures.push(
        ".github/workflows/ci.yml concurrency.group must be a non-empty string",
      );
    }
    if (concurrency["cancel-in-progress"] !== true) {
      failures.push(
        ".github/workflows/ci.yml concurrency.cancel-in-progress must be true",
      );
    }
  }

  const triggers = workflow.on;
  if (
    isPlainRecord(triggers) &&
    "push" in triggers &&
    "pull_request" in triggers
  ) {
    const pushTrigger = triggers.push;
    const branches = isPlainRecord(pushTrigger) ? pushTrigger.branches : null;
    if (!Array.isArray(branches) || branches.length === 0) {
      failures.push(
        '.github/workflows/ci.yml "on.push.branches" must be non-empty when combined with "pull_request"',
      );
    }
  }

  const jobs = workflow.jobs;
  if (!isPlainRecord(jobs) || Object.keys(jobs).length === 0) {
    failures.push(".github/workflows/ci.yml must define at least one job");
    return failures;
  }

  for (const [jobName, rawJob] of Object.entries(jobs)) {
    if (!isPlainRecord(rawJob)) {
      failures.push(
        `.github/workflows/ci.yml job "${jobName}" must be a mapping`,
      );
      continue;
    }
    const job = rawJob as WorkflowJobShape;
    const timeoutMinutes = job["timeout-minutes"];
    if (
      typeof timeoutMinutes !== "number" ||
      !Number.isFinite(timeoutMinutes) ||
      timeoutMinutes <= 0 ||
      timeoutMinutes > 60
    ) {
      failures.push(
        `.github/workflows/ci.yml job "${jobName}" must set timeout-minutes in (0, 60]`,
      );
    }
    if (!Array.isArray(job.steps)) {
      continue;
    }
    for (const [stepIndex, rawStep] of job.steps.entries()) {
      if (!isPlainRecord(rawStep)) {
        continue;
      }
      const step = rawStep as WorkflowStepShape;
      if (typeof step.uses !== "string") {
        continue;
      }
      const usesValue = step.uses;
      if (!fullCommitShaUsesRegex.test(usesValue)) {
        failures.push(
          `.github/workflows/ci.yml job "${jobName}" step ${stepIndex} uses unpinned action "${usesValue}"`,
        );
      }
      const stepWith = isPlainRecord(step.with) ? step.with : null;
      if (usesValue.startsWith("actions/checkout@")) {
        if (stepWith?.["persist-credentials"] !== false) {
          failures.push(
            `.github/workflows/ci.yml job "${jobName}" step ${stepIndex} actions/checkout must set persist-credentials: false`,
          );
        }
      }
      if (usesValue.startsWith("oven-sh/setup-bun@")) {
        const bunVersion = stepWith?.["bun-version"];
        if (
          typeof bunVersion !== "string" ||
          bunVersion.trim().length === 0 ||
          bunVersion === "latest" ||
          bunVersion === "*"
        ) {
          failures.push(
            `.github/workflows/ci.yml job "${jobName}" step ${stepIndex} oven-sh/setup-bun must pin bun-version`,
          );
        }
      }
    }
  }

  return failures;
}

function checkCiWorkflow(failures: string[]): void {
  const workflowPath = path.join(projectRoot, ".github", "workflows", "ci.yml");
  if (!existsSync(workflowPath)) {
    failures.push("Missing .github/workflows/ci.yml");
    return;
  }
  const yamlText = readFileSync(workflowPath, "utf8");
  failures.push(...validateCiWorkflowSource(yamlText));
}

export async function verifyExtension(): Promise<void> {
  const failures: string[] = [];
  checkDependencies(failures);
  checkZeroComments(failures);
  checkPrivacyHygiene(failures);
  checkHtmlCsp(failures);
  checkCiWorkflow(failures);
  await Promise.all([
    checkManifestAndContracts(failures),
    checkBundleHygieneAndZip(failures),
  ]);

  if (failures.length > 0) {
    const details = failures.map((failure) => `- ${failure}`).join("\n");
    throw new Error(`Extension verification failed:\n${details}`);
  }
}

if (import.meta.main) {
  try {
    await verifyExtension();
    console.log("All deterministic extension checks passed.");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
