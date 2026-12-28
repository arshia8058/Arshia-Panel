import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PINNED_XRAY, cachedNeedsReplace, desiredXrayVersion, ensureXray } from '../../src/adapters/xray/binary.js';
import { XrayAdapter, testResultFresh, type XrayDeps } from '../../src/adapters/xray/service.js';
import { MtprotoAdapter } from '../../src/adapters/mtproto/service.js';
import { SudokuService, sudokuAsset } from '../../src/services/sudoku.js';
import { newSecret } from '../../src/adapters/mtproto/obfs.js';

// Honest core state: no real proxy core is run here. Binaries are tiny shell scripts that only answer
// version/keygen probes, adapters get injected fakes, and every assertion is about state/labelling.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'core-honesty-'));
const savedEnv = { ...process.env };
afterEach(() => {
  for (const k of ['XRAY_BIN', 'XRAY_VERSION', 'SUDOKU_SHA256']) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function fakeXray(dir: string, version: string): string {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const p = path.join(binDir, 'xray');
  fs.writeFileSync(p, `#!/bin/sh\necho "Xray ${version} (Xray, Penetrates Everything.)"\n`, { mode: 0o755 });
  return p;
}

describe('Xray binary pinning', () => {
  it('defaults to the pinned version, never latest; explicit override wins', () => {
    delete process.env.XRAY_VERSION;
    expect(desiredXrayVersion()).toBe(PINNED_XRAY.version);
    expect(desiredXrayVersion({ version: 'v25.1.1' })).toBe('25.1.1');
    process.env.XRAY_VERSION = '25.2.2';
    expect(desiredXrayVersion()).toBe('25.2.2');
    expect(() => desiredXrayVersion({ version: 'latest' })).toThrow(/invalid/);
  });

  it('keeps a cached binary only when it is exactly the desired version', () => {
    expect(cachedNeedsReplace(PINNED_XRAY.version, PINNED_XRAY.version)).toBe(false);
    expect(cachedNeedsReplace('25.1.1', PINNED_XRAY.version)).toBe(true); // pin bumped: upgrade
    expect(cachedNeedsReplace('99.0.0', PINNED_XRAY.version)).toBe(true); // chased latest before: replace
    expect(cachedNeedsReplace(null, PINNED_XRAY.version)).toBe(true);
  });

  it('uses the cached pinned binary without any download', async () => {
    delete process.env.XRAY_BIN;
    delete process.env.XRAY_VERSION;
    const dir = tmp();
    fakeXray(dir, PINNED_XRAY.version);
    const fetchZip = vi.fn(async () => { throw new Error('must not download'); });
    const r = await ensureXray(dir, { fetchZip });
    expect(r).toMatchObject({ version: PINNED_XRAY.version, source: 'cached' });
    expect(fetchZip).not.toHaveBeenCalled();
  });

  it('keeps a working older cached binary when the upgrade download fails', async () => {
    delete process.env.XRAY_BIN;
    delete process.env.XRAY_VERSION;
    const dir = tmp();
    fakeXray(dir, '25.1.1');
    const logs: string[] = [];
    const r = await ensureXray(dir, {
      log: (m) => logs.push(m),
      expectedSha256: 'a'.repeat(64), retryDelayMs: 1,
      fetchZip: async () => { throw new Error('network down'); }
    });
    expect(r).toMatchObject({ version: '25.1.1', source: 'cached' });
    expect(logs.join('\n')).toMatch(/keeping cached/);
  }, 20000);

  it('propagates the failure when there is no runnable cache (service retries)', async () => {
    delete process.env.XRAY_BIN;
    delete process.env.XRAY_VERSION;
    const dir = tmp();
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'xray'), 'not a binary', { mode: 0o755 });
    await expect(
      ensureXray(dir, { expectedSha256: 'a'.repeat(64), retryDelayMs: 1, fetchZip: async () => { throw new Error('network down'); } })
    ).rejects.toThrow(/network down/);
  }, 20000);
});

function xrayAdapter(over: Partial<XrayDeps> = {}): XrayAdapter {
  return new XrayAdapter({
    dataDir: tmp(),
    listInbounds: () => [{ id: 1, tag: 'vless-ws', protocol: 'vless', transport: 'ws', path: '/x', enabled: true, settings: {} } as any],
    probe: () => ({ uuid: '00000000-0000-4000-8000-000000000000', password: 'p' }),
    egressLink: () => '',
    log: () => undefined,
    testResults: () => ({}),
    remark: () => 'r',
    reality: () => null,
    basePath: '',
    ...over
  });
}

describe('XrayAdapter honest state', () => {
  it('retries a failed binary install with backoff until it succeeds', async () => {
    let attempts = 0;
    const a = xrayAdapter({
      binaryRetryDelaysMs: [1, 1, 1],
      ensureBinary: async () => {
        attempts++;
        if (attempts < 3) throw new Error('download failed');
        return { path: '/bin/true', version: PINNED_XRAY.version, source: 'downloaded' as const };
      }
    });
    vi.spyOn(a, 'apply').mockResolvedValue(undefined);
    await a.start();
    expect(a.state).toBe('error'); // first failure is reported, not hidden
    expect(a.binary).toBeNull();
    for (let i = 0; i < 50 && !a.binary; i++) await sleep(10);
    expect(attempts).toBe(3);
    expect(a.binary?.version).toBe(PINNED_XRAY.version);
    await a.stop();
  });

  it('stop() cancels a pending binary-install retry', async () => {
    let attempts = 0;
    const a = xrayAdapter({
      binaryRetryDelaysMs: [5],
      ensureBinary: async () => { attempts++; throw new Error('download failed'); }
    });
    await a.start();
    await a.stop();
    await sleep(30);
    expect(attempts).toBe(1);
  });

  it('issuable only when running or inside the restart grace', () => {
    const a = xrayAdapter();
    expect(a.issuable()).toBe(false); // idle, never ran
    (a as any).binary = { path: '/bin/true', version: '1', source: 'env' };
    a.state = 'error';
    expect(a.issuable()).toBe(false);
    a.state = 'starting';
    a.lastRunningAt = Date.now() - 60_000;
    expect(a.issuable()).toBe(true); // mid-restart grace
    a.lastRunningAt = Date.now() - 10 * 60_000;
    expect(a.issuable()).toBe(false); // grace expired
    a.state = 'stopped';
    a.lastRunningAt = Date.now();
    expect(a.issuable()).toBe(false);
    a.state = 'running';
    expect(a.issuable()).toBe(true);
  });

  it('first boot: issuable while installing/starting inside the bound, never on error/stopped/expired', () => {
    const a = xrayAdapter();
    const now = Date.now();
    // fresh install: binary still downloading (no binary, never ran) — subscription must not be empty
    a.state = 'installing';
    a.firstStartAt = now - 30_000;
    expect(a.issuable(now)).toBe(true);
    // binary present, core starting for the first time
    (a as any).binary = { path: '/bin/true', version: '1', source: 'env' };
    a.state = 'starting';
    expect(a.issuable(now)).toBe(true);
    // bound expired: a first start that never completes stops issuing
    a.firstStartAt = now - 10 * 60_000;
    expect(a.issuable(now)).toBe(false);
    a.state = 'installing';
    expect(a.issuable(now)).toBe(false);
    // install failed / stopped / crashed-before-first-run: honest empty, even inside the bound
    a.firstStartAt = now - 30_000;
    a.state = 'error';
    expect(a.issuable(now)).toBe(false);
    a.state = 'stopped';
    expect(a.issuable(now)).toBe(false);
    a.state = 'crashed';
    expect(a.issuable(now)).toBe(false);
    a.state = 'idle';
    expect(a.issuable(now)).toBe(false);
    // no start attempt recorded yet
    a.state = 'installing';
    a.firstStartAt = null;
    expect(a.issuable(now)).toBe(false);
  });

  it('a stale loopback test no longer labels the protocol fully operational', () => {
    const stale = { 'vless-ws': { ok: true, at: Date.now() - 25 * 3600_000 } };
    const a = xrayAdapter({ testResults: () => stale });
    a.state = 'running';
    expect(a.status('vless')).toBe('not_tested');
    const fresh = { 'vless-ws': { ok: true, at: Date.now() } };
    const b = xrayAdapter({ testResults: () => fresh });
    b.state = 'running';
    expect(b.status('vless')).toBe('fully_operational');
    expect(testResultFresh({ at: Date.now() })).toBe(true);
    expect(testResultFresh({ at: Date.now() - 25 * 3600_000 })).toBe(false);
    expect(testResultFresh(null)).toBe(false);
  });
});

function mtprotoAdapter(over: Record<string, any> = {}): MtprotoAdapter {
  const a = new MtprotoAdapter({
    enabled: () => true,
    dcs: () => ({ '2': '203.0.113.51' }),
    connectTimeoutMs: () => 1000,
    probeSecret: () => newSecret(),
    deviceLimit: () => 0,
    log: () => undefined,
    testResult: () => ({ ok: true, at: Date.now() }),
    gatewayPresent: () => true,
    probeDc: async () => ({ ok: true, ms: 1 }),
    ...over
  } as any);
  a.startedAt = Date.now();
  return a;
}

describe('MTProto honest health', () => {
  it('is not running without a gateway, however enabled it is', () => {
    const a = mtprotoAdapter({ gatewayPresent: () => false });
    expect(a.health().running).toBe(false);
    expect(a.health().detail).toMatch(/gateway/);
    expect(a.status()).toBe('service_offline');
    expect(a.stats().running).toBe(false);
  });

  it('a fresh failed DC probe takes the direct path offline; recovery restores it', async () => {
    let dcOk = false;
    const a = mtprotoAdapter({ probeDc: async () => (dcOk ? { ok: true, ms: 1 } : { ok: false, error: 'timeout' }) });
    await a.probeDcOnce();
    expect(a.dcReachable).toBe(false);
    expect(a.health().running).toBe(false);
    dcOk = true;
    await a.probeDcOnce();
    expect(a.health().running).toBe(true);
  });

  it('stale test or stale DC evidence is not_tested, never fully operational', async () => {
    const a = mtprotoAdapter({ testResult: () => ({ ok: true, at: Date.now() - 25 * 3600_000 }) });
    await a.probeDcOnce();
    expect(a.status()).toBe('not_tested');
    const b = mtprotoAdapter();
    await b.probeDcOnce();
    expect(b.status()).toBe('fully_operational');
    b.dcCheckedAt = Date.now() - 60 * 60_000; // probe evidence went stale
    expect(b.status()).toBe('not_tested');
  });

  it('re-probes the DC periodically while started, and stops on stop()', async () => {
    let probes = 0;
    const a = mtprotoAdapter({ dcProbeIntervalMs: 10, probeDc: async () => { probes++; return { ok: true, ms: 1 }; } });
    await a.start();
    await sleep(55);
    const during = probes;
    expect(during).toBeGreaterThanOrEqual(3);
    await a.stop();
    await sleep(35);
    expect(probes).toBe(during);
  });
});

function sudokuService(dir: string, opts: any = {}, state: Record<string, string> = {}): SudokuService {
  const settings = {
    getState: (k: string) => state[k] ?? null,
    setState: (k: string, v: string) => { state[k] = v; },
    get: () => ({})
  } as any;
  const box = { encrypt: (v: string) => v, decrypt: (v: string) => v } as any;
  return new SudokuService(dir, settings, box, { event: () => {} } as any, opts);
}

const SUDOKU_STUB = `#!/bin/sh
if [ "$1" = "-keygen" ]; then
  echo "Master Public Key: ${'a'.repeat(64)}"
  echo "Master Private Key: ${'b'.repeat(128)}"
  exit 0
fi
sleep 30
`;

function sudokuTarball(dir: string): { file: string; sha256: string } {
  const stage = path.join(dir, 'stage');
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'sudoku'), SUDOKU_STUB, { mode: 0o755 });
  const file = path.join(dir, 'sudoku.tar.gz');
  execFileSync('tar', ['-czf', file, '-C', stage, 'sudoku']);
  return { file, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}

describe('Sudoku binary handling', () => {
  it('maps architectures explicitly and refuses unknown ones', () => {
    expect(sudokuAsset('linux', 'x64')).toBe('sudoku-linux-amd64.tar.gz');
    expect(sudokuAsset('linux', 'arm64')).toBe('sudoku-linux-arm64.tar.gz');
    expect(sudokuAsset('linux', 'arm')).toBeNull();
    expect(sudokuAsset('darwin', 'arm64')).toBeNull();
  });

  it('replaces a corrupt binary, verifying the pinned checksum', async () => {
    const dir = tmp();
    const tar = sudokuTarball(dir);
    process.env.SUDOKU_SHA256 = tar.sha256;
    const s = sudokuService(dir, {
      fetchTarball: async (_url: string, dest: string) => {
        fs.copyFileSync(tar.file, dest);
        return { sha256: tar.sha256, size: fs.statSync(dest).size };
      }
    });
    fs.writeFileSync(s.binaryPath, 'corrupt garbage', { mode: 0o755 });
    expect(s.installed()).toBe(true);
    expect(s.runnable().ok).toBe(false);
    await s.installBinary();
    expect(s.runnable().ok).toBe(true);
    expect(s.recordedChecksum()).toBe(tar.sha256);
  });

  it('refuses a tarball whose checksum does not match the pin', async () => {
    const dir = tmp();
    const tar = sudokuTarball(dir);
    process.env.SUDOKU_SHA256 = 'f'.repeat(64);
    const s = sudokuService(dir, {
      fetchTarball: async (_url: string, dest: string) => {
        fs.copyFileSync(tar.file, dest);
        return { sha256: tar.sha256, size: fs.statSync(dest).size };
      }
    });
    await expect(s.installBinary()).rejects.toThrow(/checksum mismatch/);
    expect(s.installed()).toBe(false);
  });

  it('is running only after controller + listener verify, and drops when they die', async () => {
    const dir = tmp();
    let controller = true;
    let listener = true;
    const s = sudokuService(dir, {
      startTimeoutMs: 2000,
      probeController: async () => controller,
      probeListener: async () => listener
    });
    fs.writeFileSync(s.binaryPath, SUDOKU_STUB, { mode: 0o755 });
    await s.start();
    expect(s.state).toBe('running');
    controller = false;
    await s.verifyRunning();
    expect(s.state).toBe('error');
    expect(s.lastError).toMatch(/controller/);
    await s.stop();
    expect(s.state).toBe('stopped');
  }, 20000);

  it('a spawned core that never becomes ready is error, not running', async () => {
    const dir = tmp();
    const s = sudokuService(dir, {
      startTimeoutMs: 400,
      probeController: async () => false,
      probeListener: async () => false
    });
    fs.writeFileSync(s.binaryPath, SUDOKU_STUB, { mode: 0o755 });
    await s.start();
    expect(s.state).toBe('error');
    expect(s.lastError).toMatch(/did not become ready/);
    await s.stop();
  }, 20000);
});
