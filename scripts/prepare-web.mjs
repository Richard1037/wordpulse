import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const outDir = path.join(root, "www");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const items = [
  "index.html",
  "styles.css",
  "app.js",
  "manifest.json",
  "sw.js",
  "icon-192.png",
  "icon-512.png",
  "favicon.png",
  "data",
  "audio",
];

for (const item of items) {
  const src = path.join(root, item);
  const dst = path.join(outDir, item);
  if (fs.existsSync(src)) {
    fs.cpSync(src, dst, { recursive: true });
  }
}

console.log(`Prepared www/ with ${items.length} entries.`);
