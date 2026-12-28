import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

// Honest core state at the panel level. No real core runs: the helper marks Xray running + gateway
// present, and each test flips the state it is about.

let app: any;
let ctx: any;
let close: () => Promise<void>;
let call: ReturnType<typeof api>;
let userId: number;

beforeAll(async () => {
  const r = await makeApp();
  app = r.app;
  ctx = r.ctx;
  close = r.close;
  call = api(app, await login(app));
  const u = await call('POST', '/api/admin/users', { username: 'honesty-user', quotaGb: 10, days: 30, allowedProtocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto'] });
  expect(u.status).toBe(200);
  userId = u.json.id ?? u.json.user?.id;
  expect(userId).toBeGreaterThan(0);
}, 60000);

afterAll(async () => {
  await close();
});

describe('config issuance gating', () => {
  it('issues Xray configs while the core is running', async () => {
    ctx.core.xray.state = 'running';
    const entries = await ctx.core.configsFor(userId, { localOnly: true });
    expect(entries.some((e: any) => e.protocol === 'vless')).toBe(true);
  });

  it('issues no Xray configs when the core is dead, but keeps MTProto', async () => {
    ctx.core.xray.state = 'error';
    ctx.core.xray.lastError = 'binary download failed';
    ctx.core.xray.lastRunningAt = null;
    const entries = await ctx.core.configsFor(userId, { localOnly: true });
    expect(entries.filter((e: any) => ['vless', 'vmess', 'trojan', 'shadowsocks'].includes(e.protocol))).toEqual([]);
    expect(entries.some((e: any) => e.protocol === 'mtproto')).toBe(true);
    // the catalog says so loudly instead of presenting the preview as issued configs
    const cat = ctx.core.catalogOptions();
    expect(cat.warnings.join('\n')).toMatch(/NOT being issued/);
    const pv = ctx.core.previewSelection({ protocols: ['vless'], schemes: [], securities: [], transports: [] }, {});
    expect(pv.warnings.join('\n')).toMatch(/NOT being issued/);
    ctx.core.xray.state = 'running';
    ctx.core.xray.lastError = null;
  });

  it('first boot: issues Xray configs while the binary installs, stops after the bound', async () => {
    const x = ctx.core.xray;
    const savedBinary = x.binary;
    x.state = 'installing';
    x.binary = null;
    x.lastRunningAt = null;
    x.firstStartAt = Date.now() - 30_000;
    const during = await ctx.core.configsFor(userId, { localOnly: true });
    expect(during.some((e: any) => e.protocol === 'vless')).toBe(true);
    x.firstStartAt = Date.now() - 10 * 60_000;
    const expired = await ctx.core.configsFor(userId, { localOnly: true });
    expect(expired.filter((e: any) => ['vless', 'vmess', 'trojan', 'shadowsocks'].includes(e.protocol))).toEqual([]);
    x.binary = savedBinary;
    x.firstStartAt = null;
    x.state = 'running';
  });

  it('MTProto rides the explicit Direct endpoint even when its address is private/loopback', async () => {
    // CI #123: FORCE_HOST was the runner's private IP (Altare job) / 127.0.0.1 (upgrade job) and the
    // tg:// link vanished while every Xray config on that same endpoint was issued.
    const srv = (kind: string, extra: any = {}) => ({ id: 1, name: kind, kind, address: '', port: 0, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', enabled: true, protocols: [], transports: [], status: '', lastCheckAt: null, lastError: null, latencyMs: null, note: '', createdAt: 0, ...extra });
    const ep = (address: string, extra: any = {}) => ({ serverId: 1, name: 'x', address, port: 3999, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '', ...extra });
    const serves = (s: any, e: any) => ctx.core.mtprotoServes(s, e);
    // Direct (auto): the panel's own configured address — private/loopback still carries MTProto
    expect(serves(srv('auto'), ep('172.17.0.5'))).toBe(true);
    expect(serves(srv('auto'), ep('127.0.0.1'))).toBe(true);
    expect(serves(srv('auto'), ep('203.0.113.10'))).toBe(true);
    // …but never a bind/unspecified address, a TLS front, or out-of-scope rows
    expect(serves(srv('auto'), ep('0.0.0.0'))).toBe(false);
    expect(serves(srv('auto'), ep('203.0.113.10', { tls: true }))).toBe(false);
    expect(serves(srv('auto', { protocols: ['vless'] }), ep('203.0.113.10'))).toBe(false);
    expect(serves(srv('auto', { transports: ['ws'] }), ep('203.0.113.10'))).toBe(false);
    expect(serves(srv('auto', { transports: ['raw'] }), ep('172.17.0.5'))).toBe(true);
    // HTTPS edge never carries raw MTProto
    expect(serves(srv('https'), ep('panel.example.net', { tls: true, httpOnly: true }))).toBe(false);
    // Custom rows: unproven private/loopback addresses stay excluded, public ones serve
    expect(serves(srv('custom'), ep('192.168.1.5'))).toBe(false);
    expect(serves(srv('custom'), ep('127.0.0.1'))).toBe(false);
    expect(serves(srv('custom'), ep('203.0.113.20'))).toBe(true);
    expect(serves(srv('custom'), ep('cdn.example.net', { tls: true }))).toBe(false);
    // end to end: a loopback Direct address still yields the tg:// link in configsFor
    const saved = ctx.publicUrl.value;
    ctx.publicUrl.set({ origin: 'http://127.0.0.1:3999', panelUrl: 'http://127.0.0.1:3999/', apiBaseUrl: '', source: 'FORCE_HOST' } as any);
    try {
      const entries = await ctx.core.configsFor(userId, { localOnly: true });
      const tg = entries.find((e: any) => e.protocol === 'mtproto');
      expect(tg?.link).toMatch(/^tg:\/\/proxy\?server=127\.0\.0\.1&port=3999&secret=/);
    } finally {
      ctx.publicUrl.set(saved);
    }
  });

  it('preview cache does not serve entries across a core-state change', async () => {
    ctx.core.xray.state = 'running';
    const before = (ctx.core as any).previewKey();
    ctx.core.xray.state = 'error';
    const after = (ctx.core as any).previewKey();
    expect(after).not.toBe(before);
    ctx.core.xray.state = 'running';
  });
});

describe('protocol tests store failures and label their scope', () => {
  it('runAllTests with the core down overwrites a stale ok with fresh failures', async () => {
    // plant a stale success, as an old boot-time test would have left behind
    const tag = ctx.core.listInbounds().find((i: any) => i.enabled).tag;
    (ctx.core as any).saveTest('xray', tag, { ok: true, at: Date.now() - 7 * 86_400_000 });
    ctx.core.xray.state = 'error';
    ctx.core.xray.lastRunningAt = null;
    const results = await ctx.core.runAllTests('test');
    expect(results[tag].ok).toBe(false);
    expect(results[tag].scope).toBe('loopback');
    const stored = ctx.core.testResults('xray')[tag];
    expect(stored.ok).toBe(false);
    expect(Date.now() - stored.at).toBeLessThan(60_000);
    // and the status label follows the fresh failure, not the stale ok
    ctx.core.xray.state = 'running';
    expect(ctx.core.xray.status()).not.toBe('fully_operational');
  });

  it('protocol status never calls Sudoku fully operational and labels loopback scope', () => {
    ctx.core.sudoku.state = 'running';
    const rows = ctx.core.protocolStatus();
    const sudoku = rows.find((r: any) => r.name === 'sudoku');
    expect(sudoku.label).toBe('not_tested');
    expect(sudoku.detail).toMatch(/single-port/);
    expect(rows.find((r: any) => r.name === 'vless').detail).toMatch(/loopback-only/);
    ctx.core.sudoku.state = 'stopped';
  });
});

describe('admin actions report the real outcome', () => {
  it('enabling Xray whose core fails to start returns ok:false with the error', async () => {
    const orig = ctx.core.xray.start;
    ctx.core.xray.start = async () => {
      ctx.core.xray.state = 'error';
      ctx.core.xray.lastError = 'Xray binary unavailable: network down';
    };
    try {
      const r = await call('PUT', '/api/admin/protocols/xray', { enabled: true });
      expect(r.status).toBe(200);
      expect(r.json.ok).toBe(false);
      expect(r.json.state).toBe('error');
      expect(r.json.error).toMatch(/binary unavailable/);
    } finally {
      ctx.core.xray.start = orig;
      ctx.core.xray.state = 'running';
      ctx.core.xray.lastError = null;
    }
  });

  it('an inbound change the core did not apply returns ok:false (saved, not applied)', async () => {
    const orig = ctx.core.xray.apply;
    ctx.core.xray.apply = async () => {
      ctx.core.xray.state = 'error';
      ctx.core.xray.lastError = 'generated config rejected';
    };
    try {
      const ib = ctx.core.rawInbounds()[0];
      const r = await call('PUT', `/api/admin/inbounds/${ib.id}`, { enabled: ib.enabled });
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ ok: false, saved: true, applied: false });
      expect(r.json.error).toMatch(/rejected/);
    } finally {
      ctx.core.xray.apply = orig;
      ctx.core.xray.state = 'running';
      ctx.core.xray.lastError = null;
    }
  });

  it('xray restart that does not come up returns ok:false', async () => {
    const orig = ctx.core.xray.apply;
    ctx.core.xray.binary = { path: '/bin/true', version: '26.11.9', source: 'env' };
    ctx.core.xray.apply = async () => {
      ctx.core.xray.state = 'crashed';
      ctx.core.xray.lastError = 'Xray exited (code 1)';
    };
    try {
      const r = await call('POST', '/api/admin/xray/restart', {});
      expect(r.json.ok).toBe(false);
      expect(r.json.state).toBe('crashed');
    } finally {
      ctx.core.xray.apply = orig;
      ctx.core.xray.binary = null;
      ctx.core.xray.state = 'running';
      ctx.core.xray.lastError = null;
    }
  });

  it('a Sudoku port change restarts the core before links advertise the new port', async () => {
    const s = ctx.core.sudoku;
    const oldPort = s.port();
    s.state = 'running';
    const origRestart = s.restart;
    let restartedOnPort: number | null = null;
    s.restart = async () => {
      restartedOnPort = s.port();
      s.state = 'running';
    };
    try {
      const r = await call('PUT', '/api/admin/sudoku/settings', { port: oldPort + 7 });
      expect(r.status).toBe(200);
      expect(restartedOnPort).toBe(oldPort + 7);
      expect(s.port()).toBe(oldPort + 7);
    } finally {
      s.restart = origRestart;
      s.setPort(oldPort);
      s.state = 'stopped';
    }
  });

  it('a Sudoku port change that fails to start reverts to the old port', async () => {
    const s = ctx.core.sudoku;
    const oldPort = s.port();
    s.state = 'running';
    const origRestart = s.restart;
    let calls = 0;
    s.restart = async () => {
      calls++;
      if (calls === 1) {
        s.state = 'error';
        s.lastError = 'bind: address already in use';
      } else {
        s.state = 'running';
      }
    };
    try {
      const r = await call('PUT', '/api/admin/sudoku/settings', { port: oldPort + 9 });
      expect(r.status).toBe(502);
      expect(s.port()).toBe(oldPort); // reverted: links keep pointing at the working port
      expect(calls).toBe(2); // restarted back on the old port
    } finally {
      s.restart = origRestart;
      s.setPort(oldPort);
      s.state = 'stopped';
      s.lastError = null;
    }
  });
});
