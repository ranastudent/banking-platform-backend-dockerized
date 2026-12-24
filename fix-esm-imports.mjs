// Node's ESM loader needs full file paths ("./x.js"), but tsc leaves imports as
// written ("./x"). This adds the missing extensions to the compiled files.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const files = readdirSync("dist", { recursive: true }).filter((f) => f.endsWith(".js")).map((f) => join("dist", f));
const pattern = /(\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)(["'])(\.{1,2}(?:\/[^"']*)?)\2/gm;

for (const file of files) {
  const source = readFileSync(file, "utf8");
  const output = source.replace(pattern, (match, prefix, quote, specifier) => {
    const target = resolve(dirname(file), specifier);
    if (existsSync(target) && statSync(target).isFile()) return match;
    if (existsSync(`${target}.js`)) return `${prefix}${quote}${specifier}.js${quote}`;
    if (existsSync(join(target, "index.js"))) return `${prefix}${quote}${specifier.replace(/\/$/, "")}/index.js${quote}`;
    throw new Error(`Cannot resolve "${specifier}" from ${file}`);
  });
  if (output !== source) writeFileSync(file, output);
}
