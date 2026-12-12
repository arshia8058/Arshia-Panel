import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';
import { sudokuYamlFromEntries } from '../../src/adapters/sudoku/yaml.js';

const PROJECT_BIN = '/workspace/chats/c68a7ef8ac97ceb574150fb0/data/bin/sudoku';
const MIHOMO = process.env.MIHOMO_BIN || '/tmp/m2/mihomo';
const hasMihomo = fs.existsSync(MIHOMO);

// Real clients, not a generic parser: the official Sudoku binary decodes the native link, and mihomo (the only
// core with a Sudoku outbound) validates the YAML profile with its own config loader.
describe('Real Sudoku clients', () => {
  let app: any;
  let ctx: any;
  let outDir: string;
  let linkA = '';
  let linkB = '';
  let yaml = '';

  const createUser = (name: string) => ctx.core.users.create({
    username: name, allowedProtocols: ['sudoku'], quotaBytes: 20 * 1024 ** 3, durationDays: 30, startOnFirstUse: false,
    resetPeriod: 'none', deviceLimit: 0, connLimitEnabled: false, note: '', allowedSchemes: [], allowedSecurities: [], allowedTransports: []
  });

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-real-client-'));
    const binDir = path.join(r.dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.copyFileSync(PROJECT_BIN, path.join(binDir, 'sudoku'));
    fs.chmodSync(path.join(binDir, 'sudoku'), 0o755);
    const s = ctx.core.sudoku;
    s.setPort(39565);
    s.setControllerPort(39566);
    await s.ensureKeys();
    await s.start();
    const a = createUser('client-a');
    const b = createUser('client-b');
    const ea = await ctx.core.configsFor(a.id, { protocol: 'sudoku' });
    const eb = await ctx.core.configsFor(b.id, { protocol: 'sudoku' });
    expect(ea).toHaveLength(1);
    expect(eb).toHaveLength(1);
    linkA = ea[0].link;
    linkB = eb[0].link;
    yaml = sudokuYamlFromEntries([...ea, ...eb]);
    fs.writeFileSync(path.join(outDir, 'client.yaml'), yaml, { mode: 0o600 });
    fs.writeFileSync(path.join(outDir, 'link.txt'), linkA, { mode: 0o600 });
  }, 120000);

  afterAll(async () => {
    try { await ctx.core.sudoku.stop(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('native link decodes to the real host, port and key', () => {
    expect(linkA.startsWith('sudoku://')).toBe(true);
    const payload = JSON.parse(Buffer.from(linkA.slice('sudoku://'.length), 'base64').toString('utf8'));
    expect(payload.h).toBeTruthy();
    expect(Number(payload.p)).toBeGreaterThan(0);
    expect(String(payload.k)).toMatch(/^[0-9a-f]+$/i);
    expect(linkB).not.toBe(linkA);
  });

  it('the official Sudoku binary accepts the generated native link', () => {
    const bin = path.join(ctx.config.dataDir, 'bin', 'sudoku');
    // client mode with -link: it must parse the link and start, not reject it
    const r = spawnSync(bin, ['-link', linkA], { encoding: 'utf8', timeout: 4000 });
    const out = `${r.stdout}\n${r.stderr}`;
    fs.writeFileSync(path.join(outDir, 'sudoku-link.log'), out);
    expect(out).not.toMatch(/invalid|failed to parse|cannot parse|unknown scheme/i);
    // either it kept running until the timeout or it exited cleanly; a parse failure would exit fast with an error
    // the client keeps running until the timeout kills it; a rejected link would exit at once with an error
    expect(r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM' || r.status === 0).toBe(true);
  });

  it('keeps both outputs after a panel rename', async () => {
    const id = ctx.core.users.all().find((u: any) => u.username === 'client-a')!.id;
    ctx.core.users.update(id, { username: 'client-a-renamed' });
    const cfg = await ctx.core.configsFor(id, { protocol: 'sudoku' });
    expect(cfg).toHaveLength(1);
    const cookie = await login(app);
    const r = await api(app, cookie)('GET', `/api/admin/users/${id}/sudoku-yaml`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/yaml/);
    expect(r.body).toContain('type: sudoku');
  }, 90000);

  it('mihomo v1.19.34 accepts the YAML profile', () => {
    if (!hasMihomo) return; // environment without the client binary: reported as NOT TESTED by the mission report
    const r = spawnSync(MIHOMO, ['-t', '-f', path.join(outDir, 'client.yaml')], { encoding: 'utf8', timeout: 60000 });
    fs.writeFileSync(path.join(outDir, 'mihomo-test.log'), `${r.stdout}\n${r.stderr}`);
    expect(r.status).toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/successful|configuration file .* is valid/i);
    expect(yaml).toContain('type: sudoku');
    expect(yaml).toContain('client-a');
    expect(yaml).toContain('client-b');
  }, 90000);
});
