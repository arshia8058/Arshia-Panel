import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { download, httpGet } from '../utils/net.js';

/** Pinned fallback (SHA-256 values from the official release notes of cloudflare/cloudflared 2026.12.0). */
export const PINNED_CLOUDFLARED = {
  version: '2026.12.0',
  sha256: { amd64: '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef', arm64: '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373' } as Record<string, string>
};
const URL_RE = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i;

function cfArch() {
  return process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null;
}

function runs(bin: string): string | null {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 });
  const m = /cloudflared version (\S+)/.exec(`${r.stdout}${r.stderr}`);
  return r.status === 0 && m ? m[1] : null;
}

async function checksumFor(tag: string, arch: string): Promise<string> {
  if (tag === PINNED_CLOUDFLARED.version) return PINNED_CLOUDFLARED.sha256[arch];
  const asset = `cloudflared-linux-${arch}`;
  const page = await httpGet(`https://github.com/cloudflare/cloudflared/releases/tag/${tag}`, { timeout: 20000, maxBytes: 8 * 1024 * 1024 });
  const m = new RegExp(`${asset}:\\s*([a-f0-9]{64})(?![a-f0-9])`).exec(page.body.toString('utf8'));
  if (!m) throw new Error(`no published checksum for ${asset} in ${tag}`);
  return m[1];
}

export async function ensureCloudflared(dataDir: string, log: (m: string) => void): Promise<{ path: string; version: string }> {
  const env = process.env.CLOUDFLARED_BIN?.trim();
  if (env) {
    const v = runs(env);
    if (!v) throw new Error(`CLOUDFLARED_BIN=${env} is not runnable`);
    return { path: env, version: v };
  }
  const arch = cfArch();
  if (!arch || process.platform !== 'linux') throw new Error(`cloudflared download not supported on ${process.platform}/${process.arch}`);
  const dest = path.join(dataDir, 'bin', 'cloudflared');
  if (fs.existsSync(dest)) {
    const v = runs(dest);
    if (v) return { path: dest, version: v };
    fs.rmSync(dest, { force: true });
  }
  let tag = PINNED_CLOUDFLARED.version;
  try {
    const r = await httpGet('https://github.com/cloudflare/cloudflared/releases/latest', { follow: 0, timeout: 15000 });
    const m = /\/releases\/tag\/([\w.-]+)$/.exec(String(r.headers.location || ''));
    if (m) tag = m[1];
  } catch {
    /* pinned */
  }
  let sha: string;
  try {
    sha = await checksumFor(tag, arch);
  } catch {
    tag = PINNED_CLOUDFLARED.version;
    sha = PINNED_CLOUDFLARED.sha256[arch];
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  log(`downloading cloudflared ${tag}…`);
  const tmp = `${dest}.download`;
  const got = await download(`https://github.com/cloudflare/cloudflared/releases/download/${tag}/cloudflared-linux-${arch}`, tmp, { timeout: 120000 });
  if (got.sha256 !== sha) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`cloudflared checksum mismatch — refusing to run it`);
  }
  fs.chmodSync(tmp, 0o700);
  fs.renameSync(tmp, dest);
  const v = runs(dest);
  if (!v) throw new Error('downloaded cloudflared cannot run on this host');
  log(`cloudflared ${v} installed (SHA-256 verified)`);
  return { path: dest, version: v };
}

export type TunnelState = 'off' | 'installing' | 'starting' | 'verifying' | 'online' | 'failed';

/** Cloudflare Quick Tunnel: an HTTPS hostname (*.trycloudflare.com) in front of the panel, no open ports needed. */
export class TunnelService {
  state: TunnelState = 'off';
  url: string | null = null;
  lastError: string | null = null;
  version: string | null = null;
  private proc: ChildProcess | null = null;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private recent: string[] = [];

  constructor(
    private readonly o: { dataDir: string; originPort: () => number; protocol: () => string; verify: (url: string) => Promise<boolean>; log: (l: 'info' | 'warn' | 'error', m: string) => void; onUrl: (url: string | null) => void }
  ) {}

  async start() {
    this.stopping = false;
    if (this.proc) return;
    this.state = 'installing';
    let bin: { path: string; version: string };
    try {
      bin = await ensureCloudflared(this.o.dataDir, (m) => this.o.log('info', `[tunnel] ${m}`));
    } catch (e) {
      this.state = 'failed';
      this.lastError = (e as Error).message;
      this.o.log('error', `[tunnel] ${this.lastError}`);
      return;
    }
    if (this.stopping) return;
    this.version = bin.version;
    this.state = 'starting';
    this.url = null;
    const args = ['tunnel', '--no-autoupdate', '--protocol', this.o.protocol(), '--url', `http://127.0.0.1:${this.o.originPort()}`];
    const p = spawn(bin.path, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: this.o.dataDir });
    this.proc = p;
    const onChunk = (d: Buffer) => {
      for (const line of d.toString().split('\n')) {
        if (!line.trim()) continue;
        this.recent.push(line.slice(0, 300));
        if (this.recent.length > 30) this.recent.shift();
        const m = URL_RE.exec(line);
        if (m && !this.url && !/^api\./i.test(m[1])) {
          this.url = `https://${m[1]}`;
          this.verifyLoop(this.url);
        }
      }
    };
    p.stdout?.on('data', onChunk);
    p.stderr?.on('data', onChunk);
    p.on('exit', (code) => {
      if (this.proc !== p) return;
      this.proc = null;
      this.url = null;
      this.o.onUrl(null);
      if (this.stopping) return;
      this.state = 'failed';
      this.lastError = `cloudflared exited (code ${code}): ${this.recent.slice(-2).join(' | ')}`;
      this.o.log('warn', `[tunnel] ${this.lastError}; restarting in 15s`);
      this.restartTimer = setTimeout(() => void this.start(), 15000);
      this.restartTimer.unref();
    });
  }

  private async verifyLoop(url: string) {
    this.state = 'verifying';
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline && this.url === url && this.proc) {
      try {
        if (await this.o.verify(url)) {
          this.state = 'online';
          this.lastError = null;
          this.o.log('info', `[tunnel] online at ${url}`);
          this.o.onUrl(url);
          return;
        }
      } catch {
        /* retry */
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (this.url === url && this.proc) {
      this.lastError = 'tunnel URL did not reach this panel within 120 s';
      this.proc.kill('SIGTERM');
    }
  }

  async stop() {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const p = this.proc;
    this.proc = null;
    this.url = null;
    this.state = 'off';
    this.o.onUrl(null);
    if (p) p.kill('SIGTERM');
  }

  logTail() {
    return this.recent.slice(-10);
  }
}
