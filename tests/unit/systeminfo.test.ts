import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SystemInfo, allocationFromEnv, cpuModelOf, diskQuotaFromEnv, mountOf, perCoreUsage } from '../../src/services/systeminfo.js';
import { PortsService, ipFromHex, parseNetTable } from '../../src/services/ports.js';

const GiB = 1024 ** 3;
const dirs: string[] = [];
function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-sys-'));
  dirs.push(root);
  for (const [p, content] of Object.entries(files)) {
    const f = path.join(root, p);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  }
  return root;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const host = { totalmem: () => 64 * GiB, freemem: () => 40 * GiB, cpus: () => 32 };

describe('container resources (cgroup)', () => {
  it('cgroup v2: memory, cache, working set, cpu quota/weight/cpuset, pids, open files', () => {
    const root = tree({
      'proc/self/cgroup': '0::/\n',
      'sys/fs/cgroup/cgroup.controllers': 'cpu memory pids',
      'sys/fs/cgroup/memory.max': String(2 * GiB),
      'sys/fs/cgroup/memory.current': String(1536 * 1024 ** 2),
      'sys/fs/cgroup/memory.stat': `anon ${1024 * 1024 ** 2}\nfile ${600 * 1024 ** 2}\ninactive_file ${512 * 1024 ** 2}\n`,
      'sys/fs/cgroup/memory.swap.max': 'max',
      'sys/fs/cgroup/cpu.max': '150000 100000',
      'sys/fs/cgroup/cpu.weight': '200',
      'sys/fs/cgroup/cpuset.cpus.effective': '0-1',
      'sys/fs/cgroup/pids.max': '512',
      'sys/fs/cgroup/pids.current': '12',
      'proc/self/limits': 'Limit                     Soft Limit           Hard Limit           Units\nMax open files            1024                 4096                 files\n',
      'proc/cpuinfo': 'processor\t: 0\nmodel name\t: AMD EPYC 7B13\ncpu MHz\t\t: 2450.000\n',
      'proc/mounts': '/dev/vda1 / ext4 rw 0 0\noverlay /data overlay rw 0 0\n',
      'proc/stat': 'cpu  1 2 3 4 5 6 7 8 9 10\nbtime 1700000000\n',
      'proc/1/stat': '1 (node) S 0 1 1 0 -1 4194560 100 0 0 0 5 5 0 0 20 0 1 0 500 1000000 100',
      '.dockerenv': ''
    });
    const si = new SystemInfo(root, host);
    const m = si.memory();
    expect(m).toMatchObject({ scope: 'container', total: 2 * GiB, used: 1 * GiB, free: 1 * GiB, pct: 50, limitStatus: 'set', cgroupVersion: 'v2' });
    expect(m.cache).toBe(512 * 1024 ** 2);
    expect(m.workingSet).toBe(1 * GiB);

    const c = si.cpu(1000);
    expect(c).toMatchObject({ effective: 1.5, quota: 1.5, quotaUs: 150000, periodUs: 100000, weight: 200, cpuset: 2, cpusetList: '0-1', model: 'AMD EPYC 7B13', mhz: 2450 });
    expect(c.scope).toBe('container');

    const ct = si.container();
    expect(ct).toMatchObject({ runtime: 'docker', kernel: os.release(), arch: process.arch, cgroupVersion: 'v2', pidsCurrent: 12, pidsMax: 512, openFilesMax: 1024 });
    expect(ct.startedAt).toBe((1700000000 + 500 / 100) * 1000);
    expect(ct.limits.find((l) => l.name === 'memory.max')!.value).toBe(`${2 * GiB} B`);
  });

  it('cgroup v2 with no memory limit reports "unlimited", never a host number as the container limit', () => {
    const root = tree({
      'proc/self/cgroup': '0::/\n',
      'sys/fs/cgroup/cgroup.controllers': 'memory',
      'sys/fs/cgroup/memory.max': 'max',
      'sys/fs/cgroup/memory.current': String(1 * GiB),
      'sys/fs/cgroup/memory.stat': 'inactive_file 0\n'
    });
    const m = new SystemInfo(root, host).memory();
    expect(m.scope).toBe('host');
    expect(m.limit).toBeNull();
    expect(m.limitStatus).toBe('unlimited');
    expect(m.total).toBe(64 * GiB); // host RAM is the ceiling, and scope says so
  });

  it('cgroup v1: limit, cache and quota', () => {
    const root = tree({
      'proc/self/cgroup': '5:memory:/docker/abc\n4:cpu,cpuacct:/docker/abc\n',
      'sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes': String(4 * GiB),
      'sys/fs/cgroup/memory/docker/abc/memory.usage_in_bytes': String(2 * GiB),
      'sys/fs/cgroup/memory/docker/abc/memory.stat': `total_inactive_file ${256 * 1024 ** 2}\ntotal_cache ${512 * 1024 ** 2}\n`,
      'sys/fs/cgroup/cpu,cpuacct/docker/abc/cpu.cfs_quota_us': '200000',
      'sys/fs/cgroup/cpu,cpuacct/docker/abc/cpu.cfs_period_us': '100000',
      'sys/fs/cgroup/cpu,cpuacct/docker/abc/cpu.shares': '512'
    });
    const si = new SystemInfo(root, host);
    const m = si.memory();
    expect(m).toMatchObject({ scope: 'container', total: 4 * GiB, used: 1.75 * GiB, cgroupVersion: 'v1', limitStatus: 'set' });
    expect(m.cache).toBe(256 * 1024 ** 2);
    const c = si.cpu(1);
    expect(c).toMatchObject({ effective: 2, quotaUs: 200000, periodUs: 100000, weight: 512 });
  });

  it('disk: the container mount (not the host) with a size breakdown of the data dir', async () => {
    const root = tree({ 'proc/mounts': '/dev/vda1 / ext4 rw 0 0\n' });
    const data = path.join(root, 'data');
    fs.mkdirSync(path.join(data, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(data, 'arshia-panel.db'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(data, 'bin', 'xray'), Buffer.alloc(5000));
    const si = new SystemInfo(root, host, { breakdownTtlMs: 60_000 });
    const first = si.disk(data, 1000);
    // sizes are measured in the background; the first response can be empty but says it is scanning
    expect(typeof first.breakdownScanning).toBe('boolean');
    await si.refreshBreakdown(data, 1000, true);
    const d = si.disk(data, 10_000);
    expect(d.path).toBe(data);
    expect(d.total).toBeGreaterThan(0);
    expect(d.breakdownScanning).toBe(false);
    const dataRow = d.breakdown.find((b) => b.label === 'data')!;
    expect(dataRow.bytes).toBeGreaterThanOrEqual(6000);
    expect(d.breakdown.find((b) => b.label === 'bin')!.bytes).toBe(5000);
    expect(d.fstype).toBe('ext4');
  });

  it('a second cpu() within the same request does not re-sample (a 1 ms delta is noise)', () => {
    const root = tree({
      'proc/self/cgroup': '0::/\n',
      'sys/fs/cgroup/cgroup.controllers': 'cpu memory',
      'sys/fs/cgroup/cpu.max': '200000 100000',
      'sys/fs/cgroup/cpu.stat': 'usage_usec 1000000\n',
      'sys/fs/cgroup/memory.max': 'max'
    });
    const si = new SystemInfo(root, host);
    const first = si.cpu(1000);
    const second = si.cpu(1100);
    expect(second).toBe(first); // cached, not re-sampled → the dashboard cannot show a 0 % spike
    expect(second.pct).toBe(first.pct);
  });

  it('allocations come from the panel environment, never from the host disk size', () => {
    expect(diskQuotaFromEnv({})).toEqual({ bytes: null, source: null });
    expect(diskQuotaFromEnv({ SERVER_DISK: '10240' })).toEqual({ bytes: 10 * GiB, source: 'SERVER_DISK (panel allocation, MiB)' });
    expect(diskQuotaFromEnv({ ARSHIA_DISK_QUOTA_BYTES: String(3 * GiB), SERVER_DISK: '1' })).toEqual({ bytes: 3 * GiB, source: 'ARSHIA_DISK_QUOTA_BYTES' });
    expect(allocationFromEnv({ SERVER_MEMORY: '2048', SERVER_CPU: '150' })).toEqual({ memoryBytes: 2 * GiB, cpuPercent: 150, source: 'SERVER_MEMORY + SERVER_CPU (panel allocation)' });
    expect(allocationFromEnv({})).toEqual({ memoryBytes: null, cpuPercent: null, source: 'not declared' });
    // a plain host is named as such instead of an empty runtime
    const root = tree({ 'proc/self/cgroup': '0::/\n', 'sys/fs/cgroup/cgroup.controllers': 'memory', 'sys/fs/cgroup/memory.max': 'max' });
    const ct = new SystemInfo(root, host).container();
    expect(ct.runtime).toBe('host');
    expect(ct.runtimeDetail.join(' ')).toMatch(/plain host/);
  });

  it('helpers: cpu model, per-core deltas, mount matching', () => {
    expect(cpuModelOf('model name\t: Xeon Gold 6248R\ncpu MHz\t\t: 3000.000\n')).toEqual({ model: 'Xeon Gold 6248R', mhz: 3000 });
    const a = 'cpu0 100 0 100 800 0 0 0 0 0 0\ncpu1 0 0 0 1000 0 0 0 0 0 0\n';
    const b = 'cpu0 200 0 200 1000 0 0 0 0 0 0\ncpu1 20 0 20 1160 0 0 0 0 0 0\n';
    expect(perCoreUsage(a, b)).toEqual([50, 20]);
    expect(mountOf('/data/x', '/dev/a / ext4 rw 0 0\n/dev/b /data xfs rw 0 0\n')).toMatchObject({ fstype: 'xfs', mount: '/data' });
  });
});

describe('port table (/proc/net)', () => {
  it('decodes IPv4 and IPv6 addresses the way the kernel prints them', () => {
    expect(ipFromHex('0100007F')).toEqual({ address: '127.0.0.1', family: 4 });
    expect(ipFromHex('00000000')).toEqual({ address: '0.0.0.0', family: 4 });
    expect(ipFromHex('00000000000000000000000001000000')).toEqual({ address: '::1', family: 6 });
    expect(ipFromHex('00000000000000000000000000000000')).toEqual({ address: '::', family: 6 });
  });

  it('parses LISTEN (TCP) and unconnected receivers (UDP), ignoring established sockets', () => {
    const tcp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 111 1 0 100 0 0 10 0
   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 222 1 0 100 0 0 10 0
   2: 0100007F:1F90 0100007F:C001 01 00000000:00000000 00:00000000 00000000     0        0 333 1 0 100 0 0 10 0
`;
    expect(parseNetTable(tcp, 'tcp').map((r) => r.port)).toEqual([80, 8080]);
    const udp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 444 2 0 100 0 0 10 0
`;
    expect(parseNetTable(udp, 'udp')).toEqual([{ address: '0.0.0.0', family: 4, port: 53, state: 'UNCONNECTED', inode: '444', uid: '0' }]);
  });

  it('classifies loopback as uncheckable, wildcard TCP as unverified, UDP as uncheckable, and resolves the owner', async () => {
    const root = tree({
      'proc/net/tcp': `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 555 1 0 100 0 0 10 0
   1: 0100007F:2328 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 666 1 0 100 0 0 10 0
`,
      'proc/net/tcp6': `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 777 1 0 100 0 0 10 0
`,
      'proc/net/udp': `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 888 2 0 100 0 0 10 0
`
    });
    fs.mkdirSync(path.join(root, 'proc/4242/fd'), { recursive: true });
    fs.symlinkSync('socket:[555]', path.join(root, 'proc/4242/fd/3'));
    fs.writeFileSync(path.join(root, 'proc/4242/comm'), 'xray\n');
    const svc = new PortsService(root, {});
    const r = await svc.report(null, 1000);
    expect(r.listening.map((p) => [p.port, p.address, p.reach, p.pid, p.process, p.service])).toEqual([
      [80, '::', 'unverified', null, null, 'http'],
      [8080, '0.0.0.0', 'unverified', 4242, 'xray', 'http-alt'],
      [9000, '127.0.0.1', 'uncheckable', null, null, null]
    ]);
    expect(r.udp).toHaveLength(1);
    expect(r.udp[0]).toMatchObject({ port: 53, reach: 'uncheckable', service: 'dns' });
    expect(r.notes.join(' ')).toMatch(/UDP inbound reachability cannot be measured/);
  });

  it('an external checker is the only thing that can produce external_confirmed', async () => {
    const root = tree({
      'proc/net/tcp': `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 555 1 0 100 0 0 10 0
`
    });
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ open: true }) })) as any;
    try {
      const svc = new PortsService(root, { checkerUrl: 'https://check.example/x?h={host}&p={port}' });
      const r = await svc.report('203.0.113.5', 1000);
      expect(r.checkerConfigured).toBe(true);
      expect(r.listening[0]).toMatchObject({ port: 8080, reach: 'external_confirmed', external: true, checkedAt: 1000 });
    } finally {
      globalThis.fetch = orig;
    }
  });
});