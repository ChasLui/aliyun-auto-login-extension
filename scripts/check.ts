import { buildExtension } from "./build";
import { verifyExtension } from "./verify-extension";

interface CommandOutcome {
  label: string;
  exitCode: number;
  output: string;
}

async function runSubprocess(
  label: string,
  command: string[],
): Promise<CommandOutcome> {
  const child = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdoutText, stderrText, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return {
    label,
    exitCode,
    output: `${stdoutText}${stderrText}`.trim(),
  };
}

const phaseOne = await Promise.all([
  runSubprocess("format:check", ["bun", "fmt", "--no-script", "--check"]),
  runSubprocess("lint", [
    "bun",
    "lint",
    "--no-script",
    "--type-aware",
    "--max-warnings=0",
  ]),
  runSubprocess("typecheck", ["bun", "check", "--no-script"]),
  runSubprocess("test", ["bun", "test"]),
  buildExtension({ target: "chrome", production: true, zip: true })
    .then((result) => ({
      label: "build+dist",
      exitCode: 0,
      output: `Built ${result.buildDirectory} and ${result.zipPath ?? ""}`,
    }))
    .catch((error: unknown) => ({
      label: "build+dist",
      exitCode: 1,
      output: error instanceof Error ? error.message : String(error),
    })),
]);

const buildOutcome = phaseOne[phaseOne.length - 1];
let verifyOutcome: CommandOutcome;
if (buildOutcome.exitCode === 0) {
  try {
    await verifyExtension();
    verifyOutcome = {
      label: "verify:extension",
      exitCode: 0,
      output: "All deterministic extension checks passed.",
    };
  } catch (error) {
    verifyOutcome = {
      label: "verify:extension",
      exitCode: 1,
      output: error instanceof Error ? error.message : String(error),
    };
  }
} else {
  verifyOutcome = {
    label: "verify:extension",
    exitCode: 1,
    output: "Skipped due to build+dist failure",
  };
}

const allOutcomes = [...phaseOne, verifyOutcome];
const failedOutcomes = allOutcomes.filter((outcome) => outcome.exitCode !== 0);

for (const outcome of allOutcomes) {
  const status = outcome.exitCode === 0 ? "PASS" : "FAIL";
  console.log(`[${status}] ${outcome.label}`);
  if (outcome.exitCode !== 0 && outcome.output.length > 0) {
    console.error(outcome.output);
  }
}

if (failedOutcomes.length > 0) {
  process.exit(1);
}
