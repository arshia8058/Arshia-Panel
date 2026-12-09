#!/usr/bin/env node
/**
 * Build preflight. A hosting build environment that installed production dependencies only
 * (`npm install --omit=dev`, `NODE_ENV=production`, or an `npx tsc` that fetched TypeScript on the fly)
 * has no TypeScript type definitions, and tsc then prints hundreds of
 * "Cannot find name 'Buffer' / 'process'" / "Cannot find namespace 'NodeJS'" errors that hide the cause.
 *
 * This script checks the toolchain and, unless ARSHIA_NO_AUTO_INSTALL=1, installs it once
 * (`npm install --include=dev`) before the build continues — the same thing a PaaS buildpack does.
 * If it still cannot be satisfied it exits 1 with the exact command to put in the panel console.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const NEEDED = ['typescript', '@types/node', 'vite', 'esbuild', 'tailwindcss', '@vitejs/plugin-react'];

function installed(name) {
  // require.resolve(name) respects the package "exports" map; a missing subpath export must not
  // be mistaken for a missing package, so fall back to the plain node_modules check.
  try {
    require.resolve(name);
    return true;
  } catch {
    return fs.existsSync(path.join(process.cwd(), 'node_modules', name, 'package.json'));
  }
}

function missing() {
  const out = [];
  for (const name of NEEDED) {
    if (!installed(name)) {
      out.push(name);
      continue;
    }
    if (name === '@types/node') {
      const p = path.join(process.cwd(), 'node_modules', '@types', 'node', 'index.d.ts');
      if (!fs.existsSync(p)) out.push(name);
    }
  }
  return out;
}

let gaps = missing();
if (gaps.length && process.env.ARSHIA_NO_AUTO_INSTALL !== '1') {
  console.log(`[build] missing build toolchain: ${gaps.join(', ')} — running "npm install --include=dev" once…`);
  const r = spawnSync('npm', ['install', '--include=dev', '--no-audit', '--no-fund'], { stdio: 'inherit', env: { ...process.env, NODE_ENV: 'development' } });
  if (r.status !== 0) console.error('[build] npm install failed; see the output above.');
  gaps = missing();
}

if (gaps.length) {
  console.error(
    [
      '',
      `[build] cannot build: missing ${gaps.join(', ')}`,
      'دلیل: محیط ساخت وابستگی‌های dev را نصب نکرده است (TypeScript / @types/node / ابزار فرانت).',
      'Cause: the build environment installed production dependencies only, so TypeScript, the Node type',
      'definitions and the frontend toolchain are absent.',
      '',
      'راه‌حل / Fix — set the build command in your panel console to:',
      '  npm install --include=dev && npm run build',
      '',
      'or export ARSHIA_NO_AUTO_INSTALL=1 only if you install the toolchain yourself beforehand.',
      ''
    ].join('\n')
  );
  process.exit(1);
}
