import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "node_modules", "katex", "dist");
const target = join(root, "addon", "content", "vendor", "katex");

mkdirSync(join(target, "fonts"), { recursive: true });
cpSync(join(source, "katex.min.css"), join(target, "katex.min.css"));
cpSync(join(source, "fonts"), join(target, "fonts"), {
  recursive: true,
  force: true,
});
console.log(`vendored KaTeX assets in ${target}`);
