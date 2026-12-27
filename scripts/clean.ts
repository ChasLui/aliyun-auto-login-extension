import { rmSync } from "node:fs";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dir, "..");

rmSync(path.join(projectRoot, "build"), { recursive: true, force: true });
rmSync(path.join(projectRoot, "dist"), { recursive: true, force: true });

console.log("Cleaned build and dist directories");
