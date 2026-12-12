#!/usr/bin/env node
/** Copies the country flag SVGs (flag-icons, MIT, 4:3) into the web root so flags render offline and on Windows
 *  (emoji flags do not). Only two-letter ISO 3166-1 codes; usage: node scripts/copy-flags.mjs dist/web/flags */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const src = path.join(path.dirname(require.resolve('flag-icons/package.json')), 'flags', '4x3');
const dest = path.resolve(process.argv[2] || 'dist/web/flags');
fs.mkdirSync(dest, { recursive: true });
let n = 0;
for (const f of fs.readdirSync(src)) {
  if (!/^[a-z]{2}\.svg$/.test(f) || f === 'xx.svg') continue;
  fs.copyFileSync(path.join(src, f), path.join(dest, f));
  n++;
}
fs.copyFileSync(path.join(path.dirname(src), '..', 'LICENSE'), path.join(dest, 'LICENSE.txt'));
console.log(`flags: ${n} SVGs → ${path.relative(process.cwd(), dest)}`);
