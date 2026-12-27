// Sandbox entrypoint: copy the bind receipt to the output folder.
// Runs offline with no secrets; the live bot runs outside the sandbox.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  "/bot/PREDICTED.json",
  join(process.cwd(), "PREDICTED.json"),
  join(here, "PREDICTED.json"),
];

let source = "";
for (const candidate of candidates) {
  if (existsSync(candidate)) {
    source = candidate;
    break;
  }
}
if (!source) {
  throw new Error("PREDICTED.json not found in /bot, cwd, or entry folder");
}

// Sandbox contract is /output; OUTPUT_DIR only lets local tests redirect it.
const outDir = process.env.OUTPUT_DIR || "/output";
try {
  mkdirSync(outDir, { recursive: true });
} catch {
  // A pre-created /output owned by the sandbox is fine to reuse as-is.
  if (!existsSync(outDir)) throw new Error(`cannot create output dir ${outDir}`);
}
const dest = join(outDir, "PREDICTED.json");
copyFileSync(source, dest);
// Guard the byte-identical contract before reporting success.
const a = readFileSync(source);
const b = readFileSync(dest);
if (!a.equals(b)) throw new Error("copied PREDICTED.json differs from source");
console.log(`copied ${source} -> ${dest} (${b.length} bytes, identical)`);
