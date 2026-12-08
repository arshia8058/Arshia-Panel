#!/usr/bin/env node
/** Writes .br and .gz next to every compressible file in dist/web (served by @fastify/static `preCompressed`). */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
const root = path.resolve(process.argv[2] || 'dist/web');
let n = 0, raw = 0, br = 0;
const walk = (d) => {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) { if (f !== 'flags') walk(p); continue; }
    if (!/\.(js|css|svg|html|json|txt)$/.test(f)) continue;
    const buf = fs.readFileSync(p);
    if (buf.length < 1024) continue;
    const b = zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } });
    fs.writeFileSync(p + '.br', b);
    fs.writeFileSync(p + '.gz', zlib.gzipSync(buf, { level: 9 }));
    n++; raw += buf.length; br += b.length;
  }
};
walk(root);
console.log(`precompressed ${n} files: ${(raw / 1024).toFixed(0)} KiB → ${(br / 1024).toFixed(0)} KiB (brotli)`);
