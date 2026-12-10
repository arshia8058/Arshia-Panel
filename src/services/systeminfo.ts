import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SysResources, cpusetSize, type CpuInfo, type MemoryInfo } from './sysres.js';

/**
 * Container-aware system report for the dashboard. Every number is read from this process's own
 * cgroup (v2 or v1), /proc, statfs and /proc/net — never from `free`, `top` or `df`, which describe
 * the host inside a container. When a value cannot be read it is reported as null with an explicit
 * `limitStatus`, and the UI shows «نامحدود» / «قابل تشخیص نیست» instead of a made-up number.
 *
 * `root` is injectable so tests point at fixture trees (default: the real filesystem).
 */
export interface MemoryReport {
  scope: 'container' | 'host';
  cgroupVersion: 'v2' | 'v1' | null;
  /** Bytes this process may use (cgroup limit, else host RAM). */
  total: number;
  used: number;
  free: number;
  pct: number;
  /** cgroup limit in bytes; null when there is none. */
  limit: number | null;
  limitStatus: 'set' | 'unlimited' | 'unknown';
  /** Reclaimable page cache inside the cgroup (inactive_file), null when unreadable. */
  cache: number | null;
  /** usage − cache (what `docker stats` reports), null when unreadable. */
  workingSet: number | null;
  swapUsed: number | null;
  swapLimit: number | null;
  hostTotal: number;
  hostFree: number;
}

export interface CpuReport extends CpuInfo {
  /** Same as `cgroup`, named like the memory report for the UI. */
  cgroupVersion: 'v2' | 'v1' | null;
  /** cpu.max quota in µs per period (v2) or cpu.cfs_quota_us (v1); null = no quota. */
  quotaUs: number | null;
  periodUs: number | null;
  /** cpu.weight (v2) / cpu.shares (v1); null = default / unreadable. */
  weight: number | null;
  cpusetList: string | null;
  model: string | null;
  mhz: number | null;
  /** % used since the previous sample (relative to the effective cores). */
  pct: number | null;
  load: number[];
  /** Per-core % since the previous sample, null entries until two samples exist. */
  perCore: Array<number | null>;
}

export interface DiskReport {
  path: string;
  total: number;
  used: number;
  free: number;
  pct: number;
  fstype: string | null;
  device: string | null;
  mount: string | null;
  /** 'set' only when an allocated size is known (panel env, e.g. Pterodactyl SERVER_DISK); else 'unknown'. */
  quotaStatus: 'set' | 'unknown';
  /** Allocated size in bytes when the environment declares one, else null. */
  allocatedBytes: number | null;
  /** Where `allocatedBytes` comes from ('SERVER_DISK' etc.), for honesty in the UI. */
  allocatedSource: string | null;
  hostTotal: number | null;
  /** Bytes this process can actually write (statfs bavail) — may be less than `free` after a quota is applied. */
  usableFree: number;
  /** Bytes reserved for root (the difference between bfree and bavail). */
  reservedBytes: number;
  /** Inode usage of the data-dir filesystem; null when it does not report one. */
  inodes: { total: number; free: number; used: number; pct: number } | null;
  /** Whether the figures describe a limit that belongs to this container or to a filesystem shared with the host. */
  scope: 'container' | 'host-shared' | 'unknown';
  /** Plain-language explanation of what the numbers above do and do not mean. */
  notes: string[];
  /** Sizes inside the data dir, measured with a bounded walk (cached). */
  breakdown: { label: string; path: string; bytes: number; files: number }[];
  breakdownAt: number | null;
  /** True while a fresh size scan is running in the background. */
  breakdownScanning: boolean;
}

export interface ContainerReport {
  runtime: string | null;
  runtimeDetail: string[];
  os: string;
  kernel: string;
  arch: string;
  hostname: string;
  cgroupVersion: 'v2' | 'v1' | null;
  /** Host uptime (kernel), seconds. */
  hostUptimeSec: number;
  /** This process's uptime, seconds. */
  panelUptimeSec: number;
  /** When PID 1 started (≈ container start), epoch ms; null if unreadable. */
  startedAt: number | null;
  /** Number of processes visible in this PID namespace. */
  processes: number | null;
  pidsCurrent: number | null;
  pidsMax: number | null;
  openFiles: number | null;
  openFilesMax: number | null;
  uid: number | null;
  root: boolean;
  /** RAM/CPU the panel environment declares for this server, when it declares any. */
  allocation: { memoryBytes: number | null; cpuPercent: number | null; source: string };
  /** cgroup limits that are enforced, for the "resource limits" panel. */
  limits: Array<{ name: string; value: string; source: string }>;
}

export interface ResourcesReport {
  at: number;
  memory: MemoryReport;
  cpu: CpuReport;
  disk: DiskReport;
  container: ContainerReport;
}

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/**
 * A container's *allocated* disk is never a cgroup value (the kernel does not limit bytes per cgroup).
 * Panel environments declare it instead: Pterodactyl/Pelican set SERVER_DISK (MiB). If nothing declares
 * one, the answer is "unknown" — we never guess it from the host disk size.
 */
export function diskQuotaFromEnv(env: NodeJS.ProcessEnv): { bytes: number | null; source: string | null } {
  const direct = Number(env.ARSHIA_DISK_QUOTA_BYTES);
  if (Number.isFinite(direct) && direct > 0) return { bytes: direct, source: 'ARSHIA_DISK_QUOTA_BYTES' };
  const mb = Number(env.SERVER_DISK);
  if (Number.isFinite(mb) && mb > 0) return { bytes: mb * MiB, source: 'SERVER_DISK (panel allocation, MiB)' };
  return { bytes: null, source: null };
}

/**
 * What a filesystem type tells us about the scope of its size figures.
 * An overlay/9p/virtiofs mount is a *view onto the host's disk*: statfs returns the underlying filesystem's
 * numbers, so presenting them as "the container's disk" is exactly the bug this distinguishes. ZFS/btrfs
 * datasets and tmpfs do carry their own limit.
 */
export function diskScope(fstype: string | null | undefined): 'container' | 'host-shared' | 'unknown' {
  const f = (fstype || '').toLowerCase();
  if (!f) return 'unknown';
  if (f === 'overlay' || f.startsWith('fuse.overlay') || f === 'aufs') return 'host-shared';
  if (f === '9p' || f === 'virtiofs' || f === 'fuse.lxcfs' || f === 'fuse.gvfsd-fuse') return 'host-shared';
  if (f === 'zfs' || f === 'btrfs' || f === 'tmpfs' || f === 'ramfs') return 'container';
  if (f === 'ext4' || f === 'ext3' || f === 'xfs' || f === 'ext2' || f === 'f2fs') return 'unknown';
  return 'unknown';
}

/** The RAM/CPU a panel environment allocates, when it declares them (Pterodactyl: SERVER_MEMORY MiB, SERVER_CPU %). */
export function allocationFromEnv(env: NodeJS.ProcessEnv): { memoryBytes: number | null; cpuPercent: number | null; source: string } {
  const mem = Number(env.SERVER_MEMORY);
  const cpu = Number(env.ARSHIA_CPU_PERCENT ?? env.SERVER_CPU);
  const memBytes = Number.isFinite(mem) && mem > 0 ? mem * MiB : null;
  const cpuPct = Number.isFinite(cpu) && cpu > 0 ? cpu : null;
  const parts: string[] = [];
  if (memBytes != null) parts.push('SERVER_MEMORY');
  if (cpuPct != null) parts.push('SERVER_CPU');
  return { memoryBytes: memBytes, cpuPercent: cpuPct, source: parts.length ? parts.join(' + ') + ' (panel allocation)' : 'not declared' };
}
const CLK_TCK = 100; // USER_HZ on every mainstream Linux build

function readFile(root: string, p: string): string | null {
  try {
    return fs.readFileSync(path.join(root, p), 'utf8');
  } catch {
    return null;
  }
}

function num(v: string | null): number | null {
  if (v == null) return null;
  const s = v.trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function line(re: RegExp, text: string | null): string | null {
  if (!text) return null;
  const m = re.exec(text);
  return m ? (m[1] ?? null) : null;
}

/** CPU model from /proc/cpuinfo (works inside a container; the host's model is the physical one). */
export function cpuModelOf(cpuinfo: string | null): { model: string | null; mhz: number | null } {
  if (!cpuinfo) return { model: null, mhz: null };
  const model = line(/^model name\s*:\s*(.+)$/m, cpuinfo) ?? line(/^Hardware\s*:\s*(.+)$/m, cpuinfo) ?? line(/^Model\s*:\s*(.+)$/m, cpuinfo);
  const mhz = Number(line(/^cpu MHz\s*:\s*([\d.]+)$/m, cpuinfo));
  return { model: model?.trim() ?? null, mhz: Number.isFinite(mhz) && mhz > 0 ? Math.round(mhz) : null };
}

/** Per-core busy % from two /proc/stat snapshots. */
export function perCoreUsage(prev: string | null, cur: string | null): Array<number | null> {
  if (!prev || !cur) return [];
  const parse = (t: string) => {
    const m = new Map<string, number[]>();
    for (const l of t.split('\n')) {
      const mm = /^cpu(\d+)\s+(.+)$/.exec(l);
      if (!mm) continue;
      m.set(mm[1], mm[2].trim().split(/\s+/).map(Number));
    }
    return m;
  };
  const a = parse(prev);
  const b = parse(cur);
  const out: Array<number | null> = [];
  for (let i = 0; i < Math.max(a.size, b.size); i++) {
    const x = a.get(String(i));
    const y = b.get(String(i));
    if (!x || !y) {
      out.push(null);
      continue;
    }
    const d = y.map((v, j) => Math.max(0, v - (x[j] ?? 0)));
    const total = d.reduce((s, v) => s + v, 0);
    const idle = (d[3] ?? 0) + (d[4] ?? 0); // idle + iowait
    out.push(total > 0 ? Math.round(((total - idle) / total) * 1000) / 10 : null);
  }
  return out;
}

/** fstype + device + mount point of `dir`, from /proc/mounts (longest matching mount wins). */
export function mountOf(dir: string, mounts: string | null): { fstype: string | null; device: string | null; mount: string | null } {
  if (!mounts) return { fstype: null, device: null, mount: null };
  const real = (() => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return dir;
    }
  })();
  let best: { fstype: string; device: string; mount: string } | null = null;
  for (const l of mounts.split('\n')) {
    const f = l.split(' ');
    if (f.length < 3) continue;
    const mount = f[1].replace(/\\040/g, ' ');
    if (real === mount || real.startsWith(mount.endsWith('/') ? mount : mount + '/')) {
      if (!best || mount.length > best.mount.length) best = { device: f[0], mount, fstype: f[2] };
    }
  }
  return best ?? { fstype: null, device: null, mount: null };
}

/** Bounded recursive size: stops after `maxEntries` to keep a request cheap on a huge tree. */
export function dirSize(dir: string, maxEntries = 200_000): { bytes: number; files: number; capped: boolean } {
  let bytes = 0;
  let files = 0;
  let entries = 0;
  let capped = false;
  const walk = (d: string, depth: number) => {
    if (capped || depth > 12) return;
    let list: fs.Dirent[];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (++entries > maxEntries) {
        capped = true;
        return;
      }
      const p = path.join(d, e.name);
      try {
        if (e.isDirectory()) walk(p, depth + 1);
        else if (e.isFile()) {
          const st = fs.statSync(p);
          bytes += st.size;
          files++;
        }
      } catch {
        /* vanished / permission */
      }
    }
  };
  try {
    const st = fs.statSync(dir);
    if (st.isFile()) return { bytes: st.size, files: 1, capped: false };
  } catch {
    return { bytes: 0, files: 0, capped: false };
  }
  walk(dir, 0);
  return { bytes, files, capped };
}

/**
 * Async, yielding directory walk: a multi-hundred-thousand-file data dir must not block the panel's
 * event loop for a second. Returns partial numbers (`capped`) instead of pretending it finished.
 */
export async function walkSize(dir: string, maxEntries = 400_000, depthMax = 12): Promise<{ bytes: number; files: number; capped: boolean }> {
  let bytes = 0;
  let files = 0;
  let entries = 0;
  let capped = false;
  let ticks = 1500;
  const stack: Array<[string, number]> = [[dir, 0]];
  try {
    const st = fs.statSync(dir);
    if (st.isFile()) return { bytes: st.size, files: 1, capped: false };
  } catch {
    return { bytes: 0, files: 0, capped: false };
  }
  while (stack.length) {
    const [d, depth] = stack.pop()!;
    if (depth > depthMax) continue;
    let list: fs.Dirent[];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of list) {
      if (++entries > maxEntries) {
        capped = true;
        stack.length = 0;
        break;
      }
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push([p, depth + 1]);
      else if (e.isFile()) {
        try {
          bytes += fs.statSync(p).size;
          files++;
        } catch {
          /* vanished */
        }
      }
      if (--ticks <= 0) {
        ticks = 1500;
        await new Promise((r) => setImmediate(r));
      }
    }
  }
  return { bytes, files, capped };
}

export class SystemInfo {
  readonly sys: SysResources;
  private prevStat: string | null = null;
  /** Same-request reuse: resources() asks for memory/cpu and container() asks again. */
  private lastMem: { at: number; v: MemoryReport } | null = null;
  private lastCpu: { at: number; v: CpuReport } | null = null;
  private prevCore: { at: number; text: string } | null = null;
  private cpuPct: number | null = null;
  private perCore: Array<number | null> = [];
  private diskCache: { at: number; value: DiskReport } | null = null;
  /** /proc/cpuinfo is large and its model name does not change; read it at most once a minute. */
  private cpuInfoCache: { at: number; model: string | null; mhz: number | null } | null = null;
  private readonly breakdownTtlMs: number;

  constructor(
    private readonly root = '/',
    private readonly host = { totalmem: () => os.totalmem(), freemem: () => os.freemem(), cpus: () => os.cpus().length || os.availableParallelism?.() || 1 },
    opts: { breakdownTtlMs?: number } = {}
  ) {
    this.sys = new SysResources(root, host);
    this.breakdownTtlMs = opts.breakdownTtlMs ?? 300_000;
  }

  private cg(): 'v2' | 'v1' | null {
    const m = this.sys.memory();
    return m.cgroup;
  }

  // ---------------------------------------------------------------- memory
  memory(): MemoryReport {
    if (this.lastMem && Date.now() - this.lastMem.at < 500) return this.lastMem.v;
    const m = this.sys.memory();
    const cg = m.cgroup;
    let cache: number | null = null;
    let swapUsed: number | null = null;
    let swapLimit: number | null = null;
    const d = this.cgDirFor(['memory']);
    if (d) {
      const st = readFile(this.root, `${d}/memory.stat`);
      cache = st ? (num(line(/^inactive_file\s+(\d+)$/m, st)) ?? num(line(/^total_inactive_file\s+(\d+)$/m, st))) : null;
      const su = readFile(this.root, `${d}/memory.swap.current`) ?? readFile(this.root, `${d}/memory.memsw.usage_in_bytes`);
      const sl = readFile(this.root, `${d}/memory.swap.max`) ?? readFile(this.root, `${d}/memory.memsw.limit_in_bytes`);
      swapUsed = num(su);
      swapLimit = num(sl);
      if (swapLimit != null && swapLimit >= 2 ** 60) swapLimit = null;
    }
    const limitStatus: MemoryReport['limitStatus'] = m.limit != null ? 'set' : cg ? 'unlimited' : 'unknown';
    const workingSet = m.used;
    const out: MemoryReport = {
      scope: m.scope,
      cgroupVersion: cg,
      total: m.total,
      used: m.used,
      free: m.free,
      pct: m.total > 0 ? Math.round((m.used / m.total) * 1000) / 10 : 0,
      limit: m.limit,
      limitStatus,
      cache,
      workingSet,
      swapUsed,
      swapLimit,
      hostTotal: m.hostTotal,
      hostFree: m.hostFree
    };
    this.lastMem = { at: Date.now(), v: out };
    return out;
  }

  // ---------------------------------------------------------------- cpu
  cpu(now = Date.now()): CpuReport {
    // never sample twice within a request: a 1 ms delta is noise, not a CPU percentage
    if (this.lastCpu && now >= this.lastCpu.at && now - this.lastCpu.at < 500) return this.lastCpu.v;
    const c = this.sys.cpu();
    const d = this.cgDirFor(['cpu', 'cpuacct']);
    let quotaUs: number | null = null;
    let periodUs: number | null = null;
    let weight: number | null = null;
    let cpusetList: string | null = null;
    if (d) {
      const max = readFile(this.root, `${d}/cpu.max`);
      if (max) {
        const [q, p] = max.trim().split(/\s+/);
        quotaUs = q && q !== 'max' ? num(q) : null;
        periodUs = num(p ?? null);
      } else {
        quotaUs = num(readFile(this.root, `${d}/cpu.cfs_quota_us`));
        if (quotaUs != null && quotaUs <= 0) quotaUs = null;
        periodUs = num(readFile(this.root, `${d}/cpu.cfs_period_us`));
      }
      weight = num(readFile(this.root, `${d}/cpu.weight`)) ?? num(readFile(this.root, `${d}/cpu.shares`));
      cpusetList = (readFile(this.root, `${d}/cpuset.cpus.effective`) ?? readFile(this.root, `${d}/cpuset.effective_cpus`) ?? readFile(this.root, `${d}/cpuset.cpus`))?.trim() || null;
    }
    if (!this.cpuInfoCache || now - this.cpuInfoCache.at > 60_000) this.cpuInfoCache = { at: now, ...cpuModelOf(readFile(this.root, 'proc/cpuinfo')) };
    const info = this.cpuInfoCache;
    // per-core % needs two samples at least 500 ms apart; a second read in the same request cannot add information
    const stat = !this.prevCore || now - this.prevCore.at >= 500 ? readFile(this.root, 'proc/stat') : null;
    const pct = this.sys.sampleCpuPct(now);
    if (pct != null) this.cpuPct = pct;
    this.prevStat = stat;
    if (this.prevCore && stat && now > this.prevCore.at) this.perCore = perCoreUsage(this.prevCore.text, stat);
    if (stat) this.prevCore = { at: now, text: stat };
    const out: CpuReport = {
      ...c,
      cgroupVersion: c.cgroup,
      quotaUs,
      periodUs,
      weight,
      cpusetList,
      model: info.model,
      mhz: info.mhz,
      pct: this.cpuPct,
      load: os.loadavg(),
      perCore: this.perCore.length ? this.perCore : Array.from({ length: Math.min(64, Math.max(1, Math.ceil(c.effective))) }, () => null)
    };
    this.lastCpu = { at: now, v: out };
    return out;
  }

  // ---------------------------------------------------------------- disk
  disk(dataDir: string, now = Date.now()): DiskReport {
    if (this.diskCache && now - this.diskCache.at < 3000) return this.diskCache.value;
    const d = this.sys.disk(dataDir);
    const mnt = mountOf(dataDir, readFile(this.root, 'proc/mounts'));
    let hostTotal: number | null = null;
    try {
      const rootStat = this.sys.disk('/');
      hostTotal = rootStat?.total ?? null;
    } catch {
      hostTotal = null;
    }
    const total = d?.total ?? 0;
    // a container disk quota is not a cgroup value: it is whatever the panel environment declares
    const allocated = diskQuotaFromEnv(process.env);
    const quotaStatus: DiskReport['quotaStatus'] = allocated.bytes != null ? 'set' : 'unknown';
    // sizes are measured in the background (a big data dir must never block the event loop);
    // the response always carries the last measured values and whether a fresh scan is running
    this.ensureBreakdown(dataDir, now);
    const breakdown = this.breakdownCache?.items ?? [];
    const scope = diskScope(mnt.fstype);
    const notes: string[] = [];
    if (scope === 'host-shared')
      notes.push(
        `The data dir is on a ${mnt.fstype || 'shared'} mount: these figures are the underlying file system's (${mnt.device || 'host'}), not a per-container byte limit.` +
          (allocated.bytes == null ? ' No quota is declared, so the container has no separate size limit.' : '')
      );
    else if (scope === 'container') notes.push(`The data dir is on its own ${mnt.fstype} file system, so the figures are this container's.`);
    else if (d) notes.push(`File system type ${mnt.fstype || 'unknown'}: whether a container quota applies cannot be determined from inside; the figures are what statfs reports for ${dataDir}.`);
    if (d && d.reserved > 0) notes.push(`${Math.round((d.reserved / 1024 ** 2) * 10) / 10} MiB are reserved for root, so "free" (usable) is lower than "total − used".`);
    if (allocated.bytes != null) notes.push(`The panel environment declares ${Math.round((allocated.bytes / GiB) * 10) / 10} GiB (${allocated.source}); usage is measured against the file system, the declared value is the quota.`);
    const value: DiskReport = {
      path: dataDir,
      total,
      used: d?.used ?? 0,
      free: d?.free ?? 0,
      pct: total > 0 ? Math.round(((d?.used ?? 0) / total) * 1000) / 10 : 0,
      fstype: mnt.fstype,
      device: mnt.device,
      mount: mnt.mount,
      quotaStatus,
      allocatedBytes: allocated.bytes,
      allocatedSource: allocated.source,
      hostTotal,
      usableFree: d?.free ?? 0,
      reservedBytes: d?.reserved ?? 0,
      inodes: d?.inodes ? { ...d.inodes, pct: d.inodes.total > 0 ? Math.round(((d.inodes.used ?? 0) / d.inodes.total) * 1000) / 10 : 0 } : null,
      scope,
      notes,
      breakdown,
      breakdownAt: this.breakdownCache?.at ?? null,
      breakdownScanning: this.breakdownScanning
    };
    this.diskCache = { at: now, value };
    return value;
  }

  private breakdownCache: { at: number; items: DiskReport['breakdown'] } | null = null;
  private breakdownScanning = false;
  private breakdownPromise: Promise<void> | null = null;

  private ensureBreakdown(dataDir: string, now: number): void {
    if (this.breakdownScanning) return;
    if (this.breakdownCache && now - this.breakdownCache.at < this.breakdownTtlMs) return;
    void this.refreshBreakdown(dataDir, now).catch(() => undefined);
  }

  /** Measures the data dir and its parts; awaits the walk (tests and explicit refreshes). */
  refreshBreakdown(dataDir: string, now = Date.now(), force = false): Promise<void> {
    if (this.breakdownPromise) return this.breakdownPromise;
    if (!force && this.breakdownCache && now - this.breakdownCache.at < this.breakdownTtlMs) return Promise.resolve();
    this.breakdownScanning = true;
    this.breakdownPromise = (async () => {
      try {
        const targets: Array<[string, string]> = [
          ['db', path.join(dataDir, 'arshia-panel.db')],
          ['bin', path.join(dataDir, 'bin')],
          ['backups', path.join(dataDir, 'backups')],
          ['tmp', path.join(dataDir, 'tmp')],
          ['web', path.join(dataDir, 'web')],
          ['xray', path.join(dataDir, 'xray')]
        ];
        const items: DiskReport['breakdown'] = [];
        for (const [label, p] of targets) {
          if (!fs.existsSync(p)) continue;
          const s = await walkSize(p);
          items.push({ label, path: p, bytes: s.bytes, files: s.files });
        }
        const total = await walkSize(dataDir);
        items.unshift({ label: 'data', path: dataDir, bytes: total.bytes, files: total.files });
        this.breakdownCache = { at: now, items };
      } finally {
        this.breakdownScanning = false;
        this.breakdownPromise = null;
      }
    })();
    return this.breakdownPromise;
  }

  // ---------------------------------------------------------------- container
  container(): ContainerReport {
    const env = process.env;
    const detail: string[] = [];
    const cgroupText = readFile(this.root, 'proc/1/cgroup') ?? '';
    const pid1Env = (() => {
      try {
        return fs.readFileSync(path.join(this.root, 'proc/1/environ')).toString('utf8');
      } catch {
        return '';
      }
    })();
    let runtime: string | null = null;
    const has = (p: string) => fs.existsSync(path.join(this.root, p));
    if (env.P_SERVER_UUID || has('home/container')) {
      runtime = 'pterodactyl';
      detail.push('Pterodactyl/Pelican style panel container (P_SERVER_UUID / /home/container).');
    } else if (/\bcontainer=lxc\b/.test(pid1Env) || /lxc/.test(cgroupText)) {
      runtime = 'lxc';
      detail.push('LXC container (container=lxc in PID 1 environment).');
    } else if (has('.dockerenv') || /docker|containerd|kubepods/.test(cgroupText)) {
      runtime = /kubepods/.test(cgroupText) ? 'kubernetes' : 'docker';
      detail.push(`Docker/Kubernetes cgroup markers (${runtime}).`);
    } else if (has('run/.containerenv')) {
      runtime = 'podman';
    } else if (/systemd-nspawn/.test(pid1Env)) {
      runtime = 'systemd-nspawn';
    } else {
      // no container marker: this is a plain host/VM. Say so instead of leaving it blank.
      runtime = 'host';
      detail.push('No container marker found (no /.dockerenv, no docker/lxc/pterocdactyl cgroup path): the panel runs on a plain host/VM.');
    }
    const m = this.memory();
    const c = this.cpu();
    if (m.scope === 'container') detail.push(`Memory limited by cgroup ${m.cgroupVersion} to ${(m.total / GiB).toFixed(2)} GiB.`);
    if (c.scope === 'container') detail.push(`CPU limited to ${c.effective} core(s)${c.quota != null ? ` (quota ${c.quota})` : ''}${c.cpusetList ? `, cpuset ${c.cpusetList}` : ''}.`);
    const d = this.cgDirFor(['memory']);
    const pidsCurrent = d ? num(readFile(this.root, `${d}/pids.current`)) : null;
    const pidsMaxRaw = d ? (readFile(this.root, `${d}/pids.max`) ?? '').trim() || null : null;
    const pidsMax = pidsMaxRaw && pidsMaxRaw !== 'max' ? num(pidsMaxRaw) : null;
    const limitsText = readFile(this.root, 'proc/self/limits');
    const openFilesMax = limitsText ? num(line(/^Max open files\s+(\d+)/m, limitsText)) : null;
    let openFiles: number | null = null;
    try {
      openFiles = fs.readdirSync(path.join(this.root, 'proc/self/fd')).length;
    } catch {
      openFiles = null;
    }
    let processes: number | null = null;
    try {
      processes = fs.readdirSync(path.join(this.root, 'proc')).filter((n) => /^\d+$/.test(n)).length;
    } catch {
      processes = null;
    }
    // PID 1 start time: /proc/1/stat field 22 (clock ticks since boot) + btime from /proc/stat
    let startedAt: number | null = null;
    const stat1 = readFile(this.root, 'proc/1/stat');
    const btime = num(line(/^btime\s+(\d+)$/m, readFile(this.root, 'proc/stat')));
    if (stat1 && btime != null) {
      const close = stat1.lastIndexOf(')');
      const fields = close > 0 ? stat1.slice(close + 2).split(/\s+/) : [];
      const startTicks = Number(fields[19]); // field 22 overall (1-based) → index 19 after comm/state
      if (Number.isFinite(startTicks) && startTicks >= 0) startedAt = (btime + startTicks / CLK_TCK) * 1000;
    }
    return {
      runtime,
      runtimeDetail: detail,
      os: (() => {
        const rel = readFile(this.root, 'etc/os-release');
        return rel ? (line(/^PRETTY_NAME="?([^"\n]+)"?$/m, rel) ?? 'Linux') : `${os.type()} ${os.release()}`;
      })(),
      kernel: os.release(),
      arch: process.arch,
      hostname: os.hostname(),
      cgroupVersion: m.cgroupVersion,
      hostUptimeSec: Math.round(os.uptime()),
      panelUptimeSec: Math.round(process.uptime()),
      startedAt,
      processes,
      pidsCurrent,
      pidsMax,
      openFiles,
      openFilesMax,
      uid: typeof process.getuid === 'function' ? process.getuid() : null,
      root: typeof process.getuid === 'function' && process.getuid() === 0,
      allocation: allocationFromEnv(env),
      limits: [
        { name: 'memory.max', value: m.limit != null ? `${m.limit} B` : m.cgroupVersion ? 'max (unlimited)' : 'not readable', source: `cgroup ${m.cgroupVersion ?? '—'}` },
        { name: 'cpu.max', value: c.quotaUs != null && c.periodUs ? `${c.quotaUs} ${c.periodUs}` : c.cgroupVersion ? 'max (no quota)' : 'not readable', source: `cgroup ${c.cgroupVersion ?? '—'}` },
        { name: 'cpu.weight/shares', value: c.weight != null ? String(c.weight) : 'default', source: `cgroup ${c.cgroupVersion ?? '—'}` },
        { name: 'cpuset', value: c.cpusetList ?? 'all host cores', source: `cgroup ${c.cgroupVersion ?? '—'}` },
        { name: 'pids.max', value: pidsMaxRaw === null ? 'not readable' : pidsMaxRaw === 'max' ? 'max (unlimited)' : pidsMaxRaw, source: `cgroup ${m.cgroupVersion ?? '—'}` }
      ]
    };
  }

  resources(dataDir: string, now = Date.now()): ResourcesReport {
    const memory = this.memory();
    const cpu = this.cpu(now);
    return { at: now, memory, cpu, disk: this.disk(dataDir, now), container: this.container() };
  }

  /** Directory of one controller hierarchy for this process (v2: the unified dir; v1: per-controller mount). */
  private cgDirFor(controller: Array<'memory' | 'cpu' | 'cpuacct'>): string | null {
    const self = readFile(this.root, 'proc/self/cgroup');
    const has = (p: string) => fs.existsSync(path.join(this.root, p));
    if (!self) return controller.includes('memory') ? this.cgDirMemory() : this.cgDirMemory();
    // v2 first: a single "0::/path" line, controllers at the mount
    if (has('sys/fs/cgroup/cgroup.controllers')) {
      const rel = /^0::(\/.*)$/m.exec(self)?.[1] ?? '/';
      const joined = path.posix.join('sys/fs/cgroup', rel);
      return has(joined) ? joined : 'sys/fs/cgroup';
    }
    for (const l of self.split('\n')) {
      const mm = /^\d+:([^:]*):(\/.*)$/.exec(l);
      if (!mm) continue;
      const ctrls = mm[1].split(',');
      if (!controller.some((c) => ctrls.includes(c))) continue;
      const mount = controller.includes('cpu')
        ? has('sys/fs/cgroup/cpu,cpuacct') ? 'sys/fs/cgroup/cpu,cpuacct' : has('sys/fs/cgroup/cpu') ? 'sys/fs/cgroup/cpu' : null
        : has('sys/fs/cgroup/memory') ? 'sys/fs/cgroup/memory' : null;
      if (!mount) continue;
      const nested = path.posix.join(mount, mm[2]);
      return has(nested) ? nested : mount;
    }
    return null;
  }

  /** The cgroup directory of this process (relative to root), from SysResources' detection. */
  private cgDirMemory(): string | null {
    const m = this.sys.memory();
    const cg = m.cgroup;
    if (!cg) return null;
    const self = readFile(this.root, 'proc/self/cgroup');
    if (!self) return cg === 'v2' ? 'sys/fs/cgroup' : null;
    if (cg === 'v2') {
      const rel = /^0::(\/.*)$/m.exec(self)?.[1] ?? '/';
      const joined = path.posix.join('sys/fs/cgroup', rel);
      return fs.existsSync(path.join(this.root, joined)) ? joined : 'sys/fs/cgroup';
    }
    // v1: one hierarchy per controller — the memory controller's path is the one we report from
    for (const l of self.split('\n')) {
      const mm = /^\d+:([^:]*):(\/.*)$/.exec(l);
      if (!mm || !mm[1].split(',').includes('memory')) continue;
      const mount = fs.existsSync(path.join(this.root, 'sys/fs/cgroup/memory')) ? 'sys/fs/cgroup/memory' : null;
      if (!mount) return null;
      const nested = path.posix.join(mount, mm[2]);
      return fs.existsSync(path.join(this.root, nested)) ? nested : mount;
    }
    return null;
  }
}

export { cpusetSize };