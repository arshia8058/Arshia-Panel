import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { download, httpGet } from '../../utils/net.js';
import { readZip } from '../../update/zip.js';

/**
 * Locates or installs the official Xray-core binary (github.com/XTLS/Xray-core).
 * Order: XRAY_BIN env → <data>/bin/xray (cached) → download of the official release ZIP.
 * The ZIP's SHA-256 is checked against the pinned value below (for the pinned version) or against the
 * `.dgst` file published next to the asset in the same official release.
 */
export const PINNED_XRAY = {
  version: '26.11.9',
  sha256: {
    'Xray-linux-64.zip': 'b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82',
    'Xray-linux-arm64-v8a.zip': '64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be'
  } as Record<string, string>
};

export function xrayAsset(): string | null {
  if (process.platform !== 'linux') return null;
  if (process.arch === 'x64') return 'Xray-linux-64.zip';
  if (process.arch === 'arm64') return 'Xray-linux-arm64-v8a.zip';
  return null;
}

export function xrayVersionOf(bin: string): { ok: boolean; version?: string; error?: string } {
  try {
    const r = spawnSync(bin, ['version'], { encoding: 'utf8', timeout: 20000 });
    if (r.error) return { ok: false, error: (r.error as NodeJS.ErrnoException).code || r.error.message };
    const m = /Xray (\d+\.\d+\.\d+)/.exec(r.stdout || '');
    if (r.status === 0 && m) return { ok: true, version: m[1] };
    return { ok: false, error: `exit ${r.status}: ${(r.stderr || r.stdout || '').trim().slice(0, 200)}` };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export interface XrayBinary {
  path: string;
  version: string;
  source: 'env' | 'cached' | 'downloaded';
}

async function officialDigest(version: string, asset: string): Promise<string> {
  if (version === PINNED_XRAY.version && PINNED_XRAY.sha256[asset]) return PINNED_XRAY.sha256[asset];
  const r = await httpGet(`https://github.com/XTLS/Xray-core/releases/download/v${version}/${asset}.dgst`, { timeout: 20000 });
  const m = r.status === 200 ? /SHA2-256=\s*([a-f0-9]{64})/.exec(r.body.toString('utf8')) : null;
  if (!m) throw new Error(`no published SHA-256 for ${asset} v${version}`);
  return m[1];
}

async function latestVersion(): Promise<string> {
  const r = await httpGet('https://github.com/XTLS/Xray-core/releases/latest', { follow: 0, timeout: 15000 });
  const m = /\/releases\/tag\/v([\d.]+)$/.exec(String(r.headers.location || ''));
  if (!m) throw new Error(`cannot resolve latest Xray release (HTTP ${r.status})`);
  return m[1];
}

export async function ensureXray(dataDir: string, opts: { version?: string; log?: (m: string) => void } = {}): Promise<XrayBinary> {
  const log = opts.log ?? (() => undefined);
  const envBin = process.env.XRAY_BIN?.trim();
  if (envBin) {
    const v = xrayVersionOf(envBin);
    if (!v.ok) throw new Error(`XRAY_BIN=${envBin} is not runnable: ${v.error}`);
    return { path: envBin, version: v.version!, source: 'env' };
  }
  const binDir = path.join(dataDir, 'bin');
  const dest = path.join(binDir, 'xray');
  if (fs.existsSync(dest)) {
    const v = xrayVersionOf(dest);
    if (v.ok) return { path: dest, version: v.version!, source: 'cached' };
    log(`cached Xray binary is not runnable (${v.error}); re-downloading`);
    fs.rmSync(dest, { force: true });
  }
  const asset = xrayAsset();
  if (!asset) throw new Error(`Xray-core has no official build for ${process.platform}/${process.arch} handled by this panel`);
  let version = opts.version || process.env.XRAY_VERSION?.trim() || '';
  if (!version) {
    try {
      version = await latestVersion();
    } catch (e) {
      log(`could not resolve the latest Xray release (${(e as Error).message}); using pinned ${PINNED_XRAY.version}`);
      version = PINNED_XRAY.version;
    }
  }
  let expected: string;
  try {
    expected = await officialDigest(version, asset);
  } catch (e) {
    log(`${(e as Error).message}; falling back to pinned ${PINNED_XRAY.version}`);
    version = PINNED_XRAY.version;
    expected = PINNED_XRAY.sha256[asset];
  }
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(binDir, `${asset}.download`);
  log(`downloading Xray-core v${version} (${asset})…`);
  const url = `https://github.com/XTLS/Xray-core/releases/download/v${version}/${asset}`;
  let got: { sha256: string; size: number } | null = null;
  let lastErr: Error | null = null;
  for (let i = 1; i <= 3 && !got; i++) {
    try {
      got = await download(url, tmp, { timeout: 120000 });
    } catch (e) {
      lastErr = e as Error;
      log(`download attempt ${i}/3 failed: ${lastErr.message}`);
      await new Promise((r) => setTimeout(r, i * 2000));
    }
  }
  if (!got) throw lastErr ?? new Error('download failed');
  if (got.sha256 !== expected) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`Xray ZIP checksum mismatch (expected ${expected}, got ${got.sha256}) — refusing to run it`);
  }
  const entries = readZip(fs.readFileSync(tmp));
  fs.rmSync(tmp, { force: true });
  const bin = entries.get('xray');
  if (!bin) throw new Error('xray binary not found inside the official ZIP');
  fs.writeFileSync(`${dest}.new`, bin, { mode: 0o700 });
  fs.renameSync(`${dest}.new`, dest);
  fs.writeFileSync(`${dest}.sha256`, `${got.sha256}  ${asset} v${version}\n`);
  const v = xrayVersionOf(dest);
  if (!v.ok) throw new Error(`downloaded Xray cannot run on this host: ${v.error}`);
  log(`Xray-core v${v.version} installed (ZIP SHA-256 verified)`);
  return { path: dest, version: v.version!, source: 'downloaded' };
}
