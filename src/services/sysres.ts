import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Resources this panel can really use. Inside a container (Pterodactyl / Altare / Docker) `os.totalmem()`,
 * `os.freemem()` and `os.cpus()` describe the *host*, not the container: a 4 GiB container on a 64 GiB host
 * showed 64 GiB. The cgroup (v2, else v1) of this process holds the real limits; the smaller of the cgroup limit
 * and the host wins. Every value says which one it is (`scope`).
 *
 * `root` is injectable so tests can point at fixture cgroup / proc trees (default: the real filesystem).
 */

export interface MemoryInfo {
  /** 'container' when a cgroup limit below the host's RAM applies, else 'host'. */
  scope: 'container' | 'host';
  total: number;
  used: number;
  free: number;
  /** Host RAM (os.totalmem / os.freemem) for reference. */
  hostTotal: number;
  hostFree: number;
  /** cgroup limit in bytes; null = no limit (or not readable). */
  limit: number | null;
  cgroup: 'v2' | 'v1' | null;
}

export interface CpuInfo {
  scope: 'container' | 'host';
  /** Cores this process may use: min(host cores, cgroup quota, cpuset). Can be fractional (cpu.max 150000 100000 = 1.5). */
  effective: number;
  hostCores: number;
  /** cgroup CPU quota in cores (null = none). */
  quota: number | null;
  /** cpuset size (null = not restricted / unreadable). */
  cpuset: number | null;
  cgroup: 'v2' | 'v1' | null;
}

const UNLIMITED_V1 = 2 ** 60; // v1 reports "no limit" as 9223372036854771712 (page-rounded LONG_MAX)

function read(root: string, p: string): string | null {
  try {
    return fs.readFileSync(path.join(root, p), 'utf8').trim();
  } catch {
    return null;
  }
}

function num(v: string | null): number | null {
  if (v == null || !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function statField(stat: string | null, key: string): number | null {
  if (!stat) return null;
  const m = new RegExp(`^${key}\\s+(\\d+)$`, 'm').exec(stat);
  return m ? Number(m[1]) : null;
}

/** Size of a cpuset list such as "0-3,6,8-9". */
export function cpusetSize(list: string | null): number | null {
  if (!list) return null;
  let n = 0;
  for (const part of list.split(',')) {
    const t = part.trim();
    if (!t) continue;
    const m = /^(\d+)(?:-(\d+))?$/.exec(t);
    if (!m) return null;
    n += m[2] ? Number(m[2]) - Number(m[1]) + 1 : 1;
  }
  return n || null;
}

export class SysResources {
  /** cgroup v2 directory of this process (relative to root), or null; v1 controller dirs. */
  private v2: string | null | undefined;
  private v1: { memory: string | null; cpu: string | null; cpuacct: string | null; cpuset: string | null } | undefined;
  private prev: { t: number; usage: number } | null = null;
  /** One dashboard request reads memory/CPU from several places (specs, system banner, monitor). */
  private memCache: { at: number; v: MemoryInfo } | null = null;
  private cpuCache: { at: number; v: CpuInfo } | null = null;
  private hostCoresCache: number | null = null;
  private static readonly SAMPLE_TTL_MS = 400;

  constructor(
    private readonly root = '/',
    private readonly host: { totalmem(): number; freemem(): number; cpus(): number } = { totalmem: () => os.totalmem(), freemem: () => os.freemem(), cpus: () => os.cpus().length || os.availableParallelism?.() || 1 }
  ) {}

  /** Finds this process's cgroup directories from /proc/self/cgroup (falls back to the mount root, which is
   *  what a container sees with a private cgroup namespace). */
  private detect() {
    if (this.v2 !== undefined) return;
    this.v2 = null;
    this.v1 = { memory: null, cpu: null, cpuacct: null, cpuset: null };
    const self = read(this.root, 'proc/self/cgroup') || '';
    const has = (p: string) => fs.existsSync(path.join(this.root, p));
    // v2: unified hierarchy ("0::/path") with cgroup.controllers at the mount
    if (has('sys/fs/cgroup/cgroup.controllers')) {
      const rel = /^0::(\/.*)$/m.exec(self)?.[1] || '/';
      for (const d of [path.posix.join('sys/fs/cgroup', rel), 'sys/fs/cgroup']) {
        if (has(path.posix.join(d, 'cgroup.controllers'))) {
          this.v2 = d;
          return;
        }
      }
      this.v2 = 'sys/fs/cgroup';
      return;
    }
    // v1: one hierarchy per controller ("4:memory:/path", "3:cpu,cpuacct:/path")
    for (const line of self.split('\n')) {
      const m = /^\d+:([^:]*):(\/.*)$/.exec(line);
      if (!m) continue;
      for (const c of m[1].split(',')) {
        if (!(c in this.v1)) continue;
        const mount = c === 'cpu' || c === 'cpuacct' ? (has('sys/fs/cgroup/cpu,cpuacct') ? 'sys/fs/cgroup/cpu,cpuacct' : `sys/fs/cgroup/${c}`) : `sys/fs/cgroup/${c}`;
        const nested = path.posix.join(mount, m[2]);
        (this.v1 as any)[c] = has(nested) ? nested : has(mount) ? mount : null;
      }
    }
    for (const c of ['memory', 'cpu', 'cpuacct', 'cpuset'] as const) {
      if (this.v1[c]) continue;
      const mount = c === 'cpu' || c === 'cpuacct' ? (has('sys/fs/cgroup/cpu,cpuacct') ? 'sys/fs/cgroup/cpu,cpuacct' : `sys/fs/cgroup/${c}`) : `sys/fs/cgroup/${c}`;
      if (has(mount)) this.v1[c] = mount;
    }
  }

  /** Own v2 cgroup and its ancestors up to the mount: a limit set on a parent (systemd slice, pod) applies too. */
  private v2chain(): string[] {
    const out: string[] = [];
    let d = this.v2!;
    while (d.startsWith('sys/fs/cgroup')) {
      out.push(d);
      if (d === 'sys/fs/cgroup') break;
      d = path.posix.dirname(d);
    }
    return out;
  }

  private minOver(dirs: string[], f: (d: string) => number | null): number | null {
    let best: number | null = null;
    for (const d of dirs) {
      const v = f(d);
      if (v != null && (best == null || v < best)) best = v;
    }
    return best;
  }

  memory(now = Date.now()): MemoryInfo {
    if (this.memCache && now >= this.memCache.at && now - this.memCache.at < SysResources.SAMPLE_TTL_MS) return this.memCache.v;
    const v = this.readMemory();
    this.memCache = { at: now, v };
    return v;
  }

  private readMemory(): MemoryInfo {
    this.detect();
    const hostTotal = this.host.totalmem();
    const hostFree = Math.min(this.host.freemem(), hostTotal);
    let limit: number | null = null;
    let usage: number | null = null;
    let inactive: number | null = null;
    let cgroup: MemoryInfo['cgroup'] = null;
    if (this.v2) {
      cgroup = 'v2';
      // the tightest limit in the chain, with the usage of the cgroup that limit applies to (a parent's limit is
      // shared by all its children, so the parent's usage is what counts against it)
      let at = this.v2;
      for (const d of this.v2chain()) {
        const v = num(read(this.root, `${d}/memory.max`)); // "max" → null
        if (v != null && (limit == null || v < limit)) {
          limit = v;
          at = d;
        }
      }
      usage = num(read(this.root, `${at}/memory.current`));
      inactive = statField(read(this.root, `${at}/memory.stat`), 'inactive_file');
    } else if (this.v1?.memory) {
      cgroup = 'v1';
      limit = num(read(this.root, `${this.v1.memory}/memory.limit_in_bytes`));
      if (limit != null && limit >= UNLIMITED_V1) limit = null;
      usage = num(read(this.root, `${this.v1.memory}/memory.usage_in_bytes`));
      const st = read(this.root, `${this.v1.memory}/memory.stat`);
      inactive = statField(st, 'total_inactive_file') ?? statField(st, 'inactive_file');
    }
    if (limit != null && limit > 0 && limit < hostTotal) {
      // like `docker stats` / kubectl: working set = usage − inactive page cache (reclaimable)
      const ws = usage != null ? Math.max(0, usage - (inactive ?? 0)) : null;
      const used = ws ?? Math.max(0, hostTotal - hostFree);
      const total = limit;
      const usedC = Math.min(used, total);
      return { scope: 'container', total, used: usedC, free: total - usedC, hostTotal, hostFree, limit, cgroup };
    }
    return { scope: 'host', total: hostTotal, used: hostTotal - hostFree, free: hostFree, hostTotal, hostFree, limit: null, cgroup };
  }

  /** Host core count never changes: os.cpus() builds an array on every call. */
  private hostCores(): number {
    if (this.hostCoresCache == null) this.hostCoresCache = this.host.cpus();
    return this.hostCoresCache;
  }

  cpu(now = Date.now()): CpuInfo {
    if (this.cpuCache && now >= this.cpuCache.at && now - this.cpuCache.at < SysResources.SAMPLE_TTL_MS) return this.cpuCache.v;
    const v = this.readCpu();
    this.cpuCache = { at: now, v };
    return v;
  }

  private readCpu(): CpuInfo {
    this.detect();
    const hostCores = this.hostCores();
    let quota: number | null = null;
    let cpuset: number | null = null;
    let cgroup: CpuInfo['cgroup'] = null;
    if (this.v2) {
      cgroup = 'v2';
      quota = this.minOver(this.v2chain(), (d) => {
        const m = /^(\d+|max)\s+(\d+)$/.exec(read(this.root, `${d}/cpu.max`) || '');
        return m && m[1] !== 'max' && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null;
      });
      const eff = read(this.root, `${this.v2}/cpuset.cpus.effective`);
      cpuset = eff ? cpusetSize(eff) : cpusetSize(read(this.root, `${this.v2}/cpuset.cpus`));
    } else if (this.v1) {
      cgroup = this.v1.cpu || this.v1.cpuset ? 'v1' : null;
      if (this.v1.cpu) {
        const q = Number(read(this.root, `${this.v1.cpu}/cpu.cfs_quota_us`));
        const p = Number(read(this.root, `${this.v1.cpu}/cpu.cfs_period_us`));
        if (q > 0 && p > 0) quota = q / p;
      }
      if (this.v1.cpuset) cpuset = cpusetSize(read(this.root, `${this.v1.cpuset}/cpuset.effective_cpus`) || read(this.root, `${this.v1.cpuset}/cpuset.cpus`));
    }
    let effective = hostCores;
    if (cpuset != null && cpuset < effective) effective = cpuset;
    if (quota != null && quota < effective) effective = quota;
    effective = Math.round(effective * 100) / 100;
    return { scope: effective < hostCores ? 'container' : 'host', effective, hostCores, quota: quota == null ? null : Math.round(quota * 100) / 100, cpuset, cgroup };
  }

  /** Cumulative CPU time in µs used by this cgroup (panel + Xray + every child), or by the whole host when no cgroup counter is readable. */
  private cpuUsageUs(): { usage: number; scope: 'container' | 'host' } | null {
    this.detect();
    if (this.v2) {
      const u = statField(read(this.root, `${this.v2}/cpu.stat`), 'usage_usec');
      if (u != null) return { usage: u, scope: 'container' };
    } else if (this.v1?.cpuacct) {
      const ns = num(read(this.root, `${this.v1.cpuacct}/cpuacct.usage`));
      if (ns != null) return { usage: ns / 1000, scope: 'container' };
    }
    const st = read(this.root, 'proc/stat');
    const m = st ? /^cpu\s+(.+)$/m.exec(st) : null;
    if (!m) return null;
    const f = m[1].trim().split(/\s+/).map(Number);
    const busy = f.reduce((a, b, i) => (i === 3 || i === 4 ? a : a + (b || 0)), 0); // all but idle, iowait
    const hz = 100; // USER_HZ
    return { usage: (busy / hz) * 1e6, scope: 'host' };
  }

  /** CPU % used since the previous call, relative to the effective cores (100 % = the whole quota busy). null on the first call. */
  sampleCpuPct(now = Date.now()): number | null {
    const u = this.cpuUsageUs();
    if (!u) return null;
    const prev = this.prev;
    this.prev = { t: now, usage: u.usage };
    if (!prev || now <= prev.t || u.usage < prev.usage) return null;
    const cores = u.scope === 'container' ? this.cpu(now).effective : this.hostCores();
    const pct = ((u.usage - prev.usage) / ((now - prev.t) * 1000 * cores)) * 100;
    return Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
  }

  /** Data directory's file system (the container's mount, not the host root). */
  disk(dir: string): {
    total: number;
    free: number;
    used: number;
    path: string;
    /** Bytes no unprivileged process may use (ext4/xfs reserved-block percentage). */
    reserved: number;
    /** Inode table (null when the filesystem does not report one, e.g. some FUSE mounts). */
    inodes: { total: number; free: number; used: number } | null;
  } | null {
    try {
      const st = fs.statfsSync(dir);
      const bs = Number(st.bsize);
      const total = Number(st.blocks) * bs;
      const bfree = Number(st.bfree) * bs;
      const bavail = Number(st.bavail) * bs;
      const used = total - bfree;
      const files = Number(st.files);
      const ffree = Number(st.ffree);
      return {
        total,
        free: bavail, // what this process can actually write
        used,
        path: dir,
        reserved: Math.max(0, bfree - bavail),
        inodes: files > 0 ? { total: files, free: ffree, used: files - ffree } : null
      };
    } catch {
      return null;
    }
  }
}
