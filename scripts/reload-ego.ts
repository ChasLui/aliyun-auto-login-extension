import { buildExtension } from "./build";

function parseProfile(argumentsList: string[]): string {
  for (const argument of argumentsList) {
    if (argument.startsWith("--profile=")) {
      return argument.slice("--profile=".length);
    }
  }
  return "Default";
}

const profileId = parseProfile(process.argv.slice(2));
const egoBrowserPath = Bun.which("ego-browser");
if (!egoBrowserPath) {
  throw new Error("ego-browser CLI not found in PATH");
}

const buildResult = await buildExtension({
  target: "chrome",
  production: true,
});
const extensionPath = buildResult.buildDirectory;
const taskSpaceName = `reload-aalogin-${Date.now()}`;

const scriptSource = `
const profileId = ${JSON.stringify(profileId)};
const extensionPath = ${JSON.stringify(extensionPath)};
const taskSpaceName = ${JSON.stringify(taskSpaceName)};
const task = await createTaskSpace(taskSpaceName, { profileId });
try {
  const page = task.page("p1");
  await page.goto("chrome://extensions/");
  const extensions = await page.evaluate(async () => {
    const items = await chrome.developerPrivate.getExtensionsInfo();
    return items.map((item) => ({
      id: item.id,
      name: item.name,
      version: item.version,
      state: item.state,
      location: item.location,
      path: item.path ?? "",
      manifestErrors: item.manifestErrors ?? [],
      runtimeErrors: item.runtimeErrors ?? [],
    }));
  });
  const target = extensions.find(
    (item) => item.location === "UNPACKED" && item.path === extensionPath,
  );
  if (!target) {
    const availableProfiles = await profiles();
    throw new Error(
      "Unpacked extension at " +
        extensionPath +
        " is not loaded in profile " +
        profileId +
        ". Available profiles: " +
        JSON.stringify(availableProfiles),
    );
  }
  await page.evaluate(async (extensionId) => {
    await chrome.developerPrivate.reload(extensionId, { failQuietly: false });
  }, target.id);
  const readExtensionState = () =>
    page.evaluate(async (extensionId) => {
      const items = await chrome.developerPrivate.getExtensionsInfo();
      const item = items.find((entry) => entry.id === extensionId);
      if (!item) {
        return null;
      }
      return {
        id: item.id,
        name: item.name,
        version: item.version,
        state: item.state,
        location: item.location,
        path: item.path ?? "",
        reloading: Boolean(item.disableReasons?.reloading),
        manifestErrors: item.manifestErrors ?? [],
        runtimeErrors: item.runtimeErrors ?? [],
      };
    }, target.id);
  let reloaded = await readExtensionState();
  const deadline = Date.now() + 5000;
  while (
    reloaded &&
    (reloaded.reloading || reloaded.state === "DISABLED") &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    reloaded = await readExtensionState();
  }
  if (!reloaded) {
    throw new Error("Extension disappeared after reload: " + target.id);
  }
  if (reloaded.state !== "ENABLED") {
    throw new Error("Extension is not ENABLED after reload: " + reloaded.state);
  }
  if (reloaded.manifestErrors.length > 0) {
    throw new Error(
      "Manifest errors after reload: " + JSON.stringify(reloaded.manifestErrors),
    );
  }
  if (reloaded.runtimeErrors.length > 0) {
    throw new Error(
      "Runtime errors after reload: " + JSON.stringify(reloaded.runtimeErrors),
    );
  }
  console.log(JSON.stringify({ profileId, ...reloaded }, null, 2));
} finally {
  await task.finish({ keep: [] });
}
`;

const child = Bun.spawn([egoBrowserPath, "nodejs", "-e", scriptSource], {
  stdout: "inherit",
  stderr: "inherit",
});
const exitCode = await child.exited;
if (exitCode !== 0) {
  process.exit(exitCode);
}
