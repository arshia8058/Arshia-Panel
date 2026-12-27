import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { download, httpGet } from '../../utils/net.js';
import { readZip } from '../../update/zip.js';

/**
 * Locates or installs the official Xray-core binary (github.com/XTLS/Xray-core).
 * Order: XRAY_BIN env → <data>/bin/xray (cached, only when it is the desired version) → download of the
 * official release ZIP for the desired version.
 *
 * The desired version is PINNED by default: a fresh install must get the exact core this panel release was
 * tested with, never whatever "latest" happens to be that day (a newer core can reject configs/clients the
 * panel still issues, and the failure then looks like "most protocols don't work"). Upgrading the core is a
 * deliberate panel change: bump PINNED_XRAY (version + ZIP checksums) in a panel release; on the next start
 * the cached binary is compared against the pin and replaced when it differs. An operator can override the
 * pin with XRAY_VERSION (or opts.version) — that is then the desired version, with the same replace rule.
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

/** The core version this start must end up running: explicit option → XRAY_VERSION → the pin. Never "latest". */
export function desiredXrayVersion(opts: { version?: string } = {}): string {
  const v = (opts.version || process.env.XRAY_VERSION || '').trim().replace(/^v/, '');
  if (v && !/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`invalid Xray version "${v}" (expected e.g. ${PINNED_XRAY.version})`);
  return v || PINNED_XRAY.version;
}

/** Dotted numeric compare: -1 / 0 / 1. */
export function compareXrayVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * A cached binary is kept only when it is exactly the desired version. Anything else — older (the pin was
 * bumped in a panel upgrade) or newer (installed by an older panel that chased "latest") — is replaced, so
 * the running core is always the one this release was tested with.
 */
export function cachedNeedsReplace(cachedVersion: string | null | undefined, desired: string): boolean {
  return !cachedVersion || compareXrayVersions(cachedVersion, desired) !== 0;
}

export function xrayAsset(platform: string = process.platform, arch: string = process.arch): string | null {
  if (platform !== 'linux') return null;
  if (arch === 'x64') return 'Xray-linux-64.zip';
  if (arch === 'arm64') return 'Xray-linux-arm64-v8a.zip';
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

export interface EnsureXrayOpts {
  version?: string;
  log?: (m: string) => void;
  /** Test seam: fetch the release ZIP to `dest`, returning its SHA-256/size (default: HTTPS download). */
  fetchZip?: (url: string, dest: string) => Promise<{ sha256: string; size: number }>;
  /** Test seam: expected ZIP SHA-256 (default: pinned value / official .dgst). */
  expectedSha256?: string;
  /** Base delay between download attempts (default 2 s, doubling per attempt). */
  retryDelayMs?: number;
}

export async function ensureXray(dataDir: string, opts: EnsureXrayOpts = {}): Promise<XrayBinary> {
  const log = opts.log ?? (() => undefined);
  const envBin = process.env.XRAY_BIN?.trim();
  if (envBin) {
    const v = xrayVersionOf(envBin);
    if (!v.ok) throw new Error(`XRAY_BIN=${envBin} is not runnable: ${v.error}`);
    return { path: envBin, version: v.version!, source: 'env' };
  }
  const desired = desiredXrayVersion(opts);
  const binDir = path.join(dataDir, 'bin');
  const dest = path.join(binDir, 'xray');
  let cached: XrayBinary | null = null;
  if (fs.existsSync(dest)) {
    const v = xrayVersionOf(dest);
    if (v.ok && !cachedNeedsReplace(v.version, desired)) return { path: dest, version: v.version!, source: 'cached' };
    if (v.ok) {
      cached = { path: dest, version: v.version!, source: 'cached' };
      log(`cached Xray v${v.version} is not the desired v${desired}; replacing it`);
    } else {
      log(`cached Xray binary is not runnable (${v.error}); re-downloading`);
    }
  }
  const asset = xrayAsset();
  if (!asset) {
    if (cached) return cached;
    throw new Error(`Xray-core has no official build for ${process.platform}/${process.arch} handled by this panel`);
  }
  try {
    const expected = opts.expectedSha256 || (await officialDigest(desired, asset));
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const tmp = path.join(binDir, `${asset}.download`);
    log(`downloading Xray-core v${desired} (${asset})…`);
    const url = `https://github.com/XTLS/Xray-core/releases/download/v${desired}/${asset}`;
    const fetchZip = opts.fetchZip ?? ((u: string, d: string) => download(u, d, { timeout: 120000 }));
    let got: { sha256: string; size: number } | null = null;
    let lastErr: Error | null = null;
    for (let i = 1; i <= 3 && !got; i++) {
      try {
        got = await fetchZip(url, tmp);
      } catch (e) {
        lastErr = e as Error;
        log(`download attempt ${i}/3 failed: ${lastErr.message}`);
        if (i < 3) await new Promise((r) => setTimeout(r, i * (opts.retryDelayMs ?? 2000)));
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
    // Probe the candidate before it replaces anything: a working cached core is never destroyed by a bad download.
    fs.writeFileSync(`${dest}.new`, bin, { mode: 0o700 });
    const v = xrayVersionOf(`${dest}.new`);
    if (!v.ok || cachedNeedsReplace(v.version, desired)) {
      fs.rmSync(`${dest}.new`, { force: true });
      throw new Error(`downloaded Xray cannot run on this host or is not v${desired}: ${v.error || `reports v${v.version}`}`);
    }
    fs.renameSync(`${dest}.new`, dest);
    fs.writeFileSync(`${dest}.sha256`, `${got.sha256}  ${asset} v${desired}\n`);
    log(`Xray-core v${v.version} installed (ZIP SHA-256 verified)`);
    return { path: dest, version: v.version!, source: 'downloaded' };
  } catch (e) {
    // A failed upgrade must not take a working core down with it: keep serving on the cached binary and let
    // the next start retry the replacement. With no runnable cache the error propagates (the service retries
    // the whole install with backoff, so a first-boot network failure is not permanent).
    if (cached) {
      log(`could not install Xray v${desired} (${(e as Error).message}); keeping cached v${cached.version} for now`);
      return cached;
    }
    throw e;
  }
}
