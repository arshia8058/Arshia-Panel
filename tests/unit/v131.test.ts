import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, afterAll } from 'vitest';
import { GeoService, countryName } from '../../src/services/geo.js';
import { SysResources, cpusetSize } from '../../src/services/sysres.js';
import { PublicUrlService, directOriginFromRequest, isDirectOrigin, viaProxy } from '../../src/services/publicurl.js';
import { makeApp, login, api } from '../helpers/app.js';

const store = () => {
  const m = new Map<string, string>();
  return { m, getState: (k: string) => m.get(k) ?? null, setState: (k: string, v: string) => void m.set(k, v) };
};
const P = (code: string | null) => async () => (code ? { code, name: 'whatever the provider says' } : null);
const FAIL = async () => {
  throw new Error('HTTP 429');
};

describe('v1.3.1 GeoIP: consensus, per-IP cache, agreeing name', () => {
  it('two providers against one: the majority wins; the name is derived from the code (flag and name agree)', async () => {
    const g = new GeoService(store(), [['a', P('NL')], ['b', P('nl')], ['c', P('US')]]);
    const r = await g.lookup('198.51.100.7'.replace('198.51.100', '8.8.4'));
    expect(r).toMatchObject({ code: 'nl', name: 'Netherlands', state: 'ok' });
  });
  it('a 1:1 disagreement is "unknown", never a guessed country', async () => {
    const logs: string[] = [];
    const g = new GeoService(store(), [['a', P('NL')], ['b', P('US')], ['c', FAIL]], (m) => logs.push(m));
    const r = await g.lookup('8.8.4.4');
    expect(r.state).toBe('unknown');
    expect(r.code).toBeNull();
    expect(logs.some((l) => l.includes('disagree'))).toBe(true);
  });
  it('one answer while the others fail (rate limit) is accepted', async () => {
    const g = new GeoService(store(), [['a', FAIL], ['b', P('NL')], ['c', P(null)]]);
    expect((await g.lookup('8.8.4.4')).code).toBe('nl');
  });
  it('ignores the v1.2/1.3.0 per-host cache (a wrong country kept for 7 days)', async () => {
    const st = store();
    st.m.set('geo:direct.example.net', JSON.stringify({ code: 'us', name: 'United States', ip: '9.9.9.9', state: 'ok', at: Date.now() }));
    st.m.set('geo:8.8.4.4', JSON.stringify({ code: 'us', name: 'United States', ip: '8.8.4.4', state: 'ok', at: Date.now() }));
    const g = new GeoService(st, [['a', P('NL')]], undefined, async () => ['8.8.4.4']);
    expect(g.peek('8.8.4.4').state).toBe('pending');
    expect((await g.lookupHost('direct.example.net')).code).toBe('nl');
    expect(g.peek('direct.example.net').code).toBe('nl');
  });
  it('follows a host name to its new IP (cache is per IP, not per name)', async () => {
    let ip = '8.8.4.4';
    const codes: Record<string, string> = { '8.8.4.4': 'NL', '9.9.9.9': 'DE' };
    const g = new GeoService(store(), [['a', async (i: string) => ({ code: codes[i], name: null })]], undefined, async () => [ip]);
    expect((await g.lookupHost('direct.example.net')).code).toBe('nl');
    ip = '9.9.9.9';
    (g as any).hosts.set('direct.example.net', { ip: '8.8.4.4', at: 0 }); // the 10 min host TTL ran out
    g.peek('direct.example.net');
    await new Promise((r) => setTimeout(r, 20));
    expect(g.peek('direct.example.net')).toMatchObject({ code: 'de', ip: '9.9.9.9' });
  });
  it('country names', () => {
    expect(countryName('nl')).toBe('Netherlands');
    expect(countryName('us')).toBe('United States');
    expect(countryName(null)).toBeNull();
  });
});

describe('v1.3.1 Direct address is never learned through the HTTPS edge', () => {
  const o = { listenPort: 25001, linkPort: null, httpsName: 'panel-x.edge.example.com' };
  it('an admin visit through the edge (X-Forwarded-*, no proto) teaches nothing', () => {
    const edge = { host: 'panel-x.edge.example.com', 'x-forwarded-for': '203.0.113.9', 'x-forwarded-host': 'panel-x.edge.example.com' };
    expect(viaProxy(edge)).toBe(true);
    expect(directOriginFromRequest(edge, 'http', o)).toBeNull();
    // even with no forwarding headers at all, port 80 is not the panel's port
    expect(directOriginFromRequest({ host: 'panel-x.edge.example.com' }, 'http', o)).toBeNull();
    expect(directOriginFromRequest({ host: 'other.example.org' }, 'http', o)).toBeNull();
  });
  it('a direct IP:port or A-name:port visit is learned', () => {
    expect(directOriginFromRequest({ host: '203.0.113.20:25001' }, 'http', o)).toBe('http://203.0.113.20:25001');
    expect(directOriginFromRequest({ host: 'direct.example.org:25001' }, 'http', o)).toBe('http://direct.example.org:25001');
    // NAT: the public link port configured in Settings
    expect(directOriginFromRequest({ host: '203.0.113.20:8080' }, 'http', { ...o, linkPort: 8080 })).toBe('http://203.0.113.20:8080');
  });
  it('isDirectOrigin rejects the edge name, https and foreign ports', () => {
    expect(isDirectOrigin('http://panel-x.edge.example.com', o)).toBe(false);
    expect(isDirectOrigin('https://203.0.113.20:25001', o)).toBe(false);
    expect(isDirectOrigin('http://203.0.113.20', o)).toBe(false);
    expect(isDirectOrigin('http://203.0.113.20:25001', o)).toBe(true);
  });
  it('discard() forgets a bad saved origin and its current value', () => {
    let saved: string | null = 'http://panel-x.edge.example.com';
    const s = new PublicUrlService('', { load: () => saved, save: (v) => void (saved = v) });
    s.set({ origin: 'http://panel-x.edge.example.com', panelUrl: '', apiBaseUrl: '', source: 'saved' });
    expect(s.discard()).toBe('http://panel-x.edge.example.com');
    expect(s.savedOrigin).toBeNull();
    expect(s.value).toBeNull();
    expect(saved).toBe('');
  });
});

describe('v1.3.1 Direct configs stay on IP:port after an admin visit through the edge (integration)', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  afterAll(async () => {
    delete process.env.PUBLIC_DOMAIN;
    await t?.close();
  });
  it('edge visit (Host = HTTPS name, X-Forwarded-For, no X-Forwarded-Proto) does not change the Direct server', async () => {
    process.env.PUBLIC_DOMAIN = 'panel-x.edge.example.com';
    t = await makeApp();
    t.ctx.publicUrl.set({ origin: 'http://203.0.113.10:3999', panelUrl: '', apiBaseUrl: '', source: 'discovered' });
    const cookie = await login(t.app);
    const a = api(t.app, cookie);
    const before = (await a('GET', '/api/admin/servers')).json.items.find((s: any) => s.kind === 'auto').endpoint;
    expect(before).toMatchObject({ address: '203.0.113.10', port: 3999, tls: false });
    const r = await t.app.inject({ method: 'GET', url: '/api/admin/servers', headers: { cookie, 'x-arshia-csrf': '1', host: 'panel-x.edge.example.com', 'x-forwarded-for': '198.51.100.4', 'x-forwarded-host': 'panel-x.edge.example.com' } });
    expect(r.statusCode).toBe(200);
    const after = (await a('GET', '/api/admin/servers')).json.items.find((s: any) => s.kind === 'auto').endpoint;
    expect(after).toMatchObject({ address: '203.0.113.10', port: 3999, tls: false });
    expect(t.ctx.publicUrl.savedOrigin).toBeNull();
    // the country lookup never uses the HTTPS (edge) name
    expect(t.ctx.core.geoHost(t.ctx.core.listServers().find((s) => s.kind === 'https')!)).toBe('203.0.113.10');
  });
});

describe('v1.3.1 container resources from cgroup (fixtures)', () => {
  const GiB = 1024 ** 3;
  const host = { totalmem: () => 64 * GiB, freemem: () => 40 * GiB, cpus: () => 32 };
  const tree = (files: Record<string, string>) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-'));
    for (const [f, v] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), v);
    }
    return root;
  };
  it('cgroup v2: 4 GiB limit on a 64 GiB host → 4 GiB total, used = current − inactive_file, 2 cores of 32', () => {
    const root = tree({
      'proc/self/cgroup': '0::/\n',
      'sys/fs/cgroup/cgroup.controllers': 'cpu memory',
      'sys/fs/cgroup/memory.max': String(4 * GiB),
      'sys/fs/cgroup/memory.current': String(3 * GiB),
      'sys/fs/cgroup/memory.stat': `anon 100\ninactive_file ${1 * GiB}\nactive_file 5\n`,
      'sys/fs/cgroup/cpu.max': '200000 100000',
      'sys/fs/cgroup/cpuset.cpus.effective': '0-7',
      'sys/fs/cgroup/cpu.stat': 'usage_usec 1000000\n'
    });
    const r = new SysResources(root, host);
    expect(r.memory()).toMatchObject({ scope: 'container', total: 4 * GiB, used: 2 * GiB, free: 2 * GiB, hostTotal: 64 * GiB, cgroup: 'v2' });
    expect(r.cpu()).toMatchObject({ scope: 'container', effective: 2, hostCores: 32, quota: 2, cpuset: 8 });
    // CPU %: 1 s of CPU over 1 s wall on a 2-core quota = 50 %
    expect(r.sampleCpuPct(1000)).toBeNull();
    fs.writeFileSync(path.join(root, 'sys/fs/cgroup/cpu.stat'), 'usage_usec 2000000\n');
    expect(r.sampleCpuPct(2000)).toBe(50);
  });
  it('cgroup v2 nested path and a limit on a parent cgroup', () => {
    const root = tree({
      'proc/self/cgroup': '0::/slice/ct\n',
      'sys/fs/cgroup/cgroup.controllers': 'cpu memory',
      'sys/fs/cgroup/memory.max': 'max',
      'sys/fs/cgroup/slice/cgroup.controllers': 'memory',
      'sys/fs/cgroup/slice/memory.max': String(4 * GiB),
      'sys/fs/cgroup/slice/memory.current': String(3 * GiB),
      'sys/fs/cgroup/slice/ct/cgroup.controllers': 'memory',
      'sys/fs/cgroup/slice/ct/memory.max': 'max',
      'sys/fs/cgroup/slice/ct/memory.current': String(1 * GiB),
      'sys/fs/cgroup/slice/ct/cpu.max': 'max 100000'
    });
    const r = new SysResources(root, host);
    expect(r.memory()).toMatchObject({ scope: 'container', total: 4 * GiB, used: 3 * GiB }); // the parent's usage counts against the parent's limit
    expect(r.cpu()).toMatchObject({ scope: 'host', effective: 32, quota: null });
  });
  it('cgroup v1 limits; "unlimited" v1 value means the host', () => {
    const v1 = tree({
      'proc/self/cgroup': '5:memory:/\n4:cpu,cpuacct:/\n3:cpuset:/\n',
      'sys/fs/cgroup/memory/memory.limit_in_bytes': String(4 * GiB),
      'sys/fs/cgroup/memory/memory.usage_in_bytes': String(2 * GiB),
      'sys/fs/cgroup/memory/memory.stat': `total_inactive_file ${512 * 1024 ** 2}\n`,
      'sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us': '150000',
      'sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us': '100000',
      'sys/fs/cgroup/cpu,cpuacct/cpuacct.usage': '0',
      'sys/fs/cgroup/cpuset/cpuset.cpus': '0-3'
    });
    const r = new SysResources(v1, host);
    expect(r.memory()).toMatchObject({ scope: 'container', total: 4 * GiB, used: 1.5 * GiB, free: 2.5 * GiB, cgroup: 'v1' });
    expect(r.cpu()).toMatchObject({ scope: 'container', effective: 1.5, cpuset: 4 });
    const un = tree({ 'proc/self/cgroup': '5:memory:/\n', 'sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712' });
    expect(new SysResources(un, host).memory()).toMatchObject({ scope: 'host', total: 64 * GiB, free: 40 * GiB, used: 24 * GiB, limit: null });
  });
  it('a limit above the host RAM is the host', () => {
    const root = tree({ 'proc/self/cgroup': '0::/\n', 'sys/fs/cgroup/cgroup.controllers': '', 'sys/fs/cgroup/memory.max': String(128 * GiB) });
    expect(new SysResources(root, host).memory().scope).toBe('host');
  });
  it('cpuset lists', () => {
    expect(cpusetSize('0-3,6,8-9')).toBe(7);
    expect(cpusetSize('')).toBeNull();
  });
  it('the API reports container values (ARSHIA_SYS_ROOT fixture)', async () => {
    const root = tree({
      'proc/self/cgroup': '0::/\n',
      'sys/fs/cgroup/cgroup.controllers': 'cpu memory',
      'sys/fs/cgroup/memory.max': String(256 * 1024 ** 2),
      'sys/fs/cgroup/memory.current': String(128 * 1024 ** 2),
      'sys/fs/cgroup/cpu.max': '50000 100000'
    });
    process.env.ARSHIA_SYS_ROOT = root;
    const t = await makeApp();
    try {
      const a = api(t.app, await login(t.app));
      const m = (await a('GET', '/api/admin/monitor')).json;
      expect(m.memory).toMatchObject({ scope: 'container', total: 256 * 1024 ** 2, used: 128 * 1024 ** 2, free: 128 * 1024 ** 2 });
      expect(m.cpu).toMatchObject({ scope: 'container', cores: 0.5 });
      const d = (await a('GET', '/api/admin/dashboard')).json;
      expect(d.specs).toMatchObject({ memScope: 'container', memTotal: 256 * 1024 ** 2, cores: 0.5 });
      expect(d.system.memTotal).toBe(256 * 1024 ** 2);
    } finally {
      delete process.env.ARSHIA_SYS_ROOT;
      await t.close();
    }
  });
});
