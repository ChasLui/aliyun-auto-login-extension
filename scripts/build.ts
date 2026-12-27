import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

export interface BuildOptions {
  target: string;
  production: boolean;
  zip?: boolean;
  outputRoot?: string;
}

export interface BuildResult {
  buildDirectory: string;
  zipPath: string | null;
}

const projectRoot = path.resolve(import.meta.dir, "..");
const sourceDirectory = path.join(projectRoot, "src");
const deterministicZipTimestamp = Date.UTC(1980, 0, 1, 0, 0, 0);
const productionEntryFiles = [
  path.join(sourceDirectory, "scripts", "contentscript.ts"),
  path.join(sourceDirectory, "scripts", "popup.ts"),
];
const developmentBackgroundEntry = path.join(
  sourceDirectory,
  "scripts",
  "background.ts",
);

const firefoxSpecificSettings = {
  browser_specific_settings: {
    gecko: {
      id: "my-app-id@mozilla.org",
    },
  },
};

function collectAssetFiles(
  sourcePath: string,
  destinationPrefix: string,
  collected: Array<{ sourcePath: string; relativePosixPath: string }>,
  filePredicate: (name: string) => boolean = () => true,
): void {
  if (!existsSync(sourcePath)) {
    return;
  }
  const entries = readdirSync(sourcePath, { withFileTypes: true }).sort(
    (left, right) => left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    if (entry.name === ".DS_Store") {
      continue;
    }
    const fullPath = path.join(sourcePath, entry.name);
    if (statSync(fullPath).isDirectory()) {
      const nextPrefix = destinationPrefix
        ? `${destinationPrefix}/${entry.name}`
        : entry.name;
      collectAssetFiles(fullPath, nextPrefix, collected, filePredicate);
      continue;
    }
    if (!filePredicate(entry.name)) {
      continue;
    }
    const relativePosixPath = destinationPrefix
      ? `${destinationPrefix}/${entry.name}`
      : entry.name;
    collected.push({ sourcePath: fullPath, relativePosixPath });
  }
}

async function buildManifestBytes(
  target: string,
  production: boolean,
): Promise<Uint8Array<ArrayBuffer>> {
  const manifestPath = path.join(projectRoot, "manifest.json");
  const baseManifest = (await Bun.file(manifestPath).json()) as Record<
    string,
    unknown
  >;
  let outputManifest: Record<string, unknown> =
    target === "firefox"
      ? { ...baseManifest, ...firefoxSpecificSettings }
      : { ...baseManifest };
  if (!production) {
    outputManifest = {
      ...outputManifest,
      background: {
        service_worker: "scripts/background.js",
      },
    };
  }
  const encoded = new TextEncoder().encode(
    `${JSON.stringify(outputManifest, null, 4)}\n`,
  );
  return new Uint8Array(encoded);
}

export async function buildExtension(
  options: BuildOptions,
): Promise<BuildResult> {
  const { target, production, zip = false, outputRoot = projectRoot } = options;
  const buildDirectory = path.join(outputRoot, "build", target);
  const scriptsOutputDirectory = path.join(buildDirectory, "scripts");

  rmSync(buildDirectory, { recursive: true, force: true });
  mkdirSync(scriptsOutputDirectory, { recursive: true });

  const entrypoints = production
    ? productionEntryFiles
    : [...productionEntryFiles, developmentBackgroundEntry];

  const assetSpecs: Array<{ sourcePath: string; relativePosixPath: string }> =
    [];
  collectAssetFiles(path.join(sourceDirectory, "styles"), "styles", assetSpecs);
  collectAssetFiles(path.join(sourceDirectory, "icons"), "icons", assetSpecs);
  collectAssetFiles(
    path.join(sourceDirectory, "_locales"),
    "_locales",
    assetSpecs,
  );
  collectAssetFiles(
    path.join(sourceDirectory, "images", target),
    "images",
    assetSpecs,
  );
  collectAssetFiles(
    path.join(sourceDirectory, "images", "shared"),
    "images",
    assetSpecs,
  );
  collectAssetFiles(sourceDirectory, "", assetSpecs, (name) =>
    name.endsWith(".html"),
  );

  const [bundleResult, manifestBytes, assetPayloads] = await Promise.all([
    Bun.build({
      entrypoints,
      outdir: scriptsOutputDirectory,
      target: "browser",
      format: "iife",
      minify: production,
      sourcemap: production ? "none" : "linked",
      define: {
        __DEV__: production ? "false" : "true",
      },
    }),
    buildManifestBytes(target, production),
    Promise.all(
      assetSpecs.map(async (spec) => ({
        relativePosixPath: spec.relativePosixPath,
        bytes: new Uint8Array(await Bun.file(spec.sourcePath).arrayBuffer()),
      })),
    ),
  ]);

  if (!bundleResult.success) {
    for (const log of bundleResult.logs) {
      console.error(log);
    }
    throw new Error("Bun.build failed");
  }

  const writeTasks: Array<Promise<unknown>> = [
    Bun.write(path.join(buildDirectory, "manifest.json"), manifestBytes),
  ];
  const fileBytesByPath = new Map<string, Uint8Array<ArrayBuffer>>();
  fileBytesByPath.set("manifest.json", manifestBytes);

  for (const payload of assetPayloads) {
    fileBytesByPath.set(payload.relativePosixPath, payload.bytes);
    writeTasks.push(
      Bun.write(
        path.join(buildDirectory, payload.relativePosixPath),
        payload.bytes,
      ),
    );
  }

  if (zip) {
    const bundleReadTasks = bundleResult.outputs.map(async (output) => {
      const relativePosixPath = path
        .relative(buildDirectory, output.path)
        .split(path.sep)
        .join("/");
      const bytes = new Uint8Array(await output.arrayBuffer());
      fileBytesByPath.set(relativePosixPath, bytes);
    });
    await Promise.all([...writeTasks, ...bundleReadTasks]);

    const sortedPaths = [...fileBytesByPath.keys()].sort((left, right) =>
      left.localeCompare(right),
    );
    const archiveEntries: Record<string, File> = {};
    for (const relativePosixPath of sortedPaths) {
      const bytes = fileBytesByPath.get(relativePosixPath);
      if (!bytes) {
        continue;
      }
      archiveEntries[relativePosixPath] = new File([bytes], relativePosixPath, {
        lastModified: deterministicZipTimestamp,
      });
    }

    const distDirectory = path.join(outputRoot, "dist");
    mkdirSync(distDirectory, { recursive: true });
    const zipPath = path.join(distDirectory, `${target}.zip`);
    const archive = new Bun.Archive(archiveEntries, { format: "zip" });
    await Bun.write(zipPath, archive);
    return { buildDirectory, zipPath };
  }

  await Promise.all(writeTasks);
  return { buildDirectory, zipPath: null };
}

function parseCliOptions(argumentsList: string[]): BuildOptions {
  let target = process.env.TARGET || "chrome";
  let production = process.env.NODE_ENV === "production";
  let zip = false;

  for (const argument of argumentsList) {
    if (argument === "--prod") {
      production = true;
    } else if (argument === "--dev") {
      production = false;
    } else if (argument === "--zip") {
      zip = true;
    } else if (argument.startsWith("--target=")) {
      target = argument.slice("--target=".length);
    }
  }

  return { target, production, zip };
}

if (import.meta.main) {
  const options = parseCliOptions(process.argv.slice(2));
  const result = await buildExtension(options);
  console.log(
    `Built ${options.target} (${options.production ? "production" : "development"}) -> ${result.buildDirectory}`,
  );
  if (result.zipPath) {
    console.log(`Packaged archive -> ${result.zipPath}`);
  }
}
