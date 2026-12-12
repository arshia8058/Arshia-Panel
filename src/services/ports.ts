import fs from 'node:fs';
import path from 'node:path';

/**
 * Real socket table of this container, read from /proc/net/{tcp,tcp6,udp,udp6} — not from `ss`/`netstat`
 * (which may not exist in a slim container) and not from any cached assumption.
 *
 * Important: being listed here only proves a socket is BOUND/LISTENING inside this network namespace.
 * It does NOT prove the port is reachable from the internet:
 *  - a loopback-bound socket is reachable only inside the container → `uncheckable`;
 *  - UDP inbound reachability cannot be measured from inside the container → `uncheckable`;
 *  - a TCP socket on a wildcard/public address is `unverified` unless an external checker is configured
 *    (ARSHIA_PORT_CHECK_URL), because a self-dial is a hairpin, not an internet check.
 * Nothing is ever reported as "open to the internet" without a real external answer.
 */
export type PortReach = 'external_confirmed' | 'external_failed' | 'unverified' | 'uncheckable';

export interface PortEntry {
  protocol: 'tcp' | 'udp';
  port: number;
  /** Bound address as written (0.0.0.0, ::, 127.0.0.1, 172.17.0.2 …). */
  address: string;
  family: 4 | 6;
  /** TCP: LISTEN. UDP: unconnected socket (a bound receiver). */
  state: string;
  /** Process that owns the socket when it could be resolved from /proc/<pid>/fd. */
  pid: number | null;
  process: string | null;
  /** Well-known service name for the port, or null. */
  service: string | null;
  /** True when the socket is bound to a wildcard address (all interfaces). */
  wildcard: boolean;
  reach: PortReach;
  /** Why `reach` is what it is — shown in the UI. */
  reachDetail: string;
  /** A real external check by a configured checker (null = no checker configured / not a TCP port). */
  external: boolean | null;
  checkedAt: number | null;
  /** TCP self-dial to the panel's public address (hairpin): true = the host's own stack answered. Not proof. */
  selfDial: boolean | null;
}

export interface PortsReport {
  at: number;
  tcpSupported: boolean;
  udpSupported: boolean;
  listening: PortEntry[];
  udp: PortEntry[];
  /** Public address the panel believes clients use (from the caller), null when not detected. */
  publicHost: string | null;
  /** External checker configured? */
  checkerConfigured: boolean;
  notes: string[];
  /** True when this snapshot is served while a fresher one is computed (stale-while-revalidate). */
  refreshing?: boolean;
}

const WELL_KNOWN: Record<number, string> = {
  22: 'ssh', 25: 'smtp', 53: 'dns', 80: 'http', 110: 'pop3', 143: 'imap', 443: 'https', 465: 'smtps', 587: 'smtp-submission',
  993: 'imaps', 995: 'pop3s', 3000: 'dev-http', 3306: 'mysql', 5432: 'postgres', 6379: 'redis', 8080: 'http-alt', 8443: 'https-alt',
  9090: 'prometheus', 27017: 'mongodb', 51820: 'wireguard', 3478: 'stun'
};

/** 8 hex chars (IPv4, little-endian) or 32 hex chars (IPv6, four little-endian 32-bit groups). */
export function ipFromHex(hex: string): { address: string; family: 4 | 6 } | null {
  const h = hex.trim().toUpperCase();
  if (/^[0-9A-F]{8}$/.test(h)) {
    const b = Buffer.from(h, 'hex');
    return { address: `${b[3]}.${b[2]}.${b[1]}.${b[0]}`, family: 4 };
  }
  if (/^[0-9A-F]{32}$/.test(h)) {
    // the kernel prints four 32-bit words, each little-endian → byte-swap every word
    const hextets: number[] = [];
    for (let w = 0; w < 4; w++) {
      const chunk = h.slice(w * 8, w * 8 + 8);
      const le = parseInt(chunk, 16) >>> 0;
      const be = (((le & 0xff) << 24) | ((le & 0xff00) << 8) | ((le >>> 8) & 0xff00) | ((le >>> 24) & 0xff)) >>> 0;
      hextets.push((be >>> 16) & 0xffff, be & 0xffff);
    }
    // longest run of zero hextets → "::"
    let bestStart = -1;
    let bestLen = 1;
    for (let i = 0; i < 8; ) {
      if (hextets[i] !== 0) {
        i++;
        continue;
      }
      let j = i;
      while (j < 8 && hextets[j] === 0) j++;
      if (j - i > bestLen) {
        bestStart = i;
        bestLen = j - i;
      }
      i = j;
    }
    const hex = hextets.map((x) => x.toString(16));
    const address = bestStart >= 0 ? `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}` : hex.join(':');
    return { address: address.replace(/^:::$/, '::'), family: 6 };
  }
  return null;
}

/** One parsed row of /proc/net/tcp*. Exported for tests. */
export function parseNetTable(text: string, proto: 'tcp' | 'udp'): Array<{ address: string; family: 4 | 6; port: number; state: string; inode: string; uid: string }> {
  const out: Array<{ address: string; family: 4 | 6; port: number; state: string; inode: string; uid: string }> = [];
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10) continue;
    const [hexIp, hexPort] = (f[1] ?? '').split(':');
    if (!hexIp || !hexPort) continue;
    const ip = ipFromHex(hexIp);
    const port = parseInt(hexPort, 16);
    if (!ip || !Number.isFinite(port)) continue;
    // TCP: 0A = LISTEN. UDP: 07 = unconnected receiver (what a server binds).
    const st = f[3] ?? '';
    if (proto === 'tcp' && st !== '0A') continue;
    if (proto === 'udp' && st !== '07') continue;
    out.push({ address: ip.address, family: ip.family, port, state: proto === 'tcp' ? 'LISTEN' : 'UNCONNECTED', inode: f[9] ?? '', uid: f[7] ?? '' });
  }
  return out;
}

export class PortsService {
  private pidCache: { at: number; map: Map<string, { pid: number; process: string }> } | null = null;
  private lastReport: PortsReport | null = null;

  constructor(
    private readonly root = '/',
    private readonly opts: {
      checkerUrl?: string;
      selfDial?: (host: string, port: number) => Promise<boolean>;
      pidCacheMs?: number;
      maxChecks?: number;
      now?: () => number;
      /** How long the whole reachability pass may take (self-dial + external checks), in ms. */
      checkBudgetMs?: number;
      /** How long a finished report is served before a refresh starts, in ms. */
      ttlMs?: number;
    } = {}
  ) {}

  private read(p: string): string | null {
    try {
      return fs.readFileSync(path.join(this.root, p), 'utf8');
    } catch {
      return null;
    }
  }

  /** socket inode → owning process, from /proc/<pid>/fd (bounded, cached). */
  private inodeOwners(now: number): Map<string, { pid: number; process: string }> {
    const ttl = this.opts.pidCacheMs ?? 5000;
    if (this.pidCache && now - this.pidCache.at < ttl) return this.pidCache.map;
    const map = new Map<string, { pid: number; process: string }>();
    let pids: string[] = [];
    try {
      pids = fs.readdirSync(path.join(this.root, 'proc')).filter((n) => /^\d+$/.test(n)).slice(0, 4000);
    } catch {
      pids = [];
    }
    for (const p of pids) {
      let fds: string[] = [];
      try {
        fds = fs.readdirSync(path.join(this.root, `proc/${p}/fd`));
      } catch {
        continue;
      }
      for (const fd of fds) {
        let link: string | null = null;
        try {
          link = fs.readlinkSync(path.join(this.root, `proc/${p}/fd/${fd}`));
        } catch {
          continue;
        }
        const m = /^socket:\[(\d+)\]$/.exec(link);
        if (!m) continue;
        if (map.has(m[1])) continue;
        const comm = (this.read(`proc/${p}/comm`) ?? '').trim();
        map.set(m[1], { pid: Number(p), process: comm || null || `pid ${p}` });
      }
    }
    this.pidCache = { at: now, map };
    return map;
  }

  private checks = 0;
  /** Epoch ms after which no new reachability check may start (keeps a request from hanging on dials). */
  private budgetUntil = 0;
  private async externalCheck(host: string, port: number, proto: 'tcp' | 'udp'): Promise<boolean | null> {
    const url = this.opts.checkerUrl;
    if (!url) return null;
    if (this.checks >= (this.opts.maxChecks ?? 8)) return null;
    if (Date.now() > this.budgetUntil) return null;
    this.checks++;
    try {
      const u = url.replace('{host}', encodeURIComponent(host)).replace('{port}', String(port)).replace('{proto}', proto);
      const res = await fetch(u, { signal: AbortSignal.timeout(Math.max(300, Math.min(3000, this.budgetUntil - Date.now()))) });
      if (!res.ok) return null;
      const j: any = await res.json().catch(() => null);
      if (j && typeof j.open === 'boolean') return j.open;
      if (j && typeof j.reachable === 'boolean') return j.reachable;
      return null;
    } catch {
      return null;
    }
  }

  private snap: { at: number; value: PortsReport } | null = null;
  private inflight: Promise<PortsReport> | null = null;

  /**
   * The report the UI asks for: always answered from the last snapshot when one exists (even if it is being
   * refreshed), so a slow self-dial or external checker can never stall a request. Concurrent callers share one
   * scan instead of each starting their own.
   */
  async report(publicHost: string | null, now = this.opts.now?.() ?? Date.now()): Promise<PortsReport> {
    const ttl = this.opts.ttlMs ?? 4000;
    if (this.snap && now - this.snap.at < ttl) return this.snap.value;
    if (this.inflight) return this.snap ? { ...this.snap.value, refreshing: true } : this.inflight;
    const run = this.scan(publicHost, now)
      .then((v) => {
        this.snap = { at: Date.now(), value: v };
        this.inflight = null;
        return v;
      })
      .catch((e) => {
        this.inflight = null;
        throw e;
      });
    this.inflight = run;
    // stale-while-revalidate: the caller gets the previous snapshot immediately, the fresh one lands next time
    if (this.snap) {
      void run.catch(() => {});
      return { ...this.snap.value, refreshing: true };
    }
    return run;
  }

  private async scan(publicHost: string | null, now: number): Promise<PortsReport> {
    this.checks = 0;
    this.budgetUntil = Date.now() + (this.opts.checkBudgetMs ?? 450);
    const tcp4 = this.read('proc/net/tcp');
    const tcp6 = this.read('proc/net/tcp6');
    const udp4 = this.read('proc/net/udp');
    const udp6 = this.read('proc/net/udp6');
    const owners = this.inodeOwners(now);
    const checkerConfigured = !!this.opts.checkerUrl;
    const notes: string[] = [];
    if (!this.opts.checkerUrl) notes.push('No external port checker is configured (ARSHIA_PORT_CHECK_URL): TCP ports are reported as «unverified», never as «open to the internet».');
    notes.push('UDP inbound reachability cannot be measured from inside the container; UDP sockets are listed but their external state is «uncheckable».');

    const build = async (rows: ReturnType<typeof parseNetTable>, proto: 'tcp' | 'udp'): Promise<PortEntry[]> => {
      const seen = new Set<string>();
      const out: PortEntry[] = [];
      for (const r of rows) {
        const k = `${proto}|${r.address}|${r.port}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const wildcard = r.address === '0.0.0.0' || r.address === '::';
        const loopback = r.address === '127.0.0.1' || r.address === '::1';
        const owner = r.inode ? owners.get(r.inode) : undefined;
        let reach: PortReach = 'unverified';
        let reachDetail = 'Listening; external reachability has not been verified.';
        let external: boolean | null = null;
        let checkedAt: number | null = null;
        let selfDial: boolean | null = null;
        if (loopback || (r.family === 6 && r.address === '::1')) {
          reach = 'uncheckable';
          reachDetail = 'Bound to loopback only — reachable inside this container, never from outside.';
        } else if (proto === 'udp') {
          reach = 'uncheckable';
          reachDetail = 'UDP socket is bound; inbound UDP reachability cannot be checked from inside the container.';
        } else if (publicHost && this.opts.selfDial && (wildcard || r.address === publicHost)) {
          try {
            // never let a slow dial outlive the budget: the remaining time is the dial's own deadline
            const left = this.budgetUntil - Date.now();
            if (left > 0)
              selfDial = await Promise.race([
                this.opts.selfDial(publicHost, r.port),
                new Promise<null>((res) => setTimeout(() => res(null), left))
              ]);
          } catch {
            selfDial = null;
          }
        }
        if (proto === 'tcp' && reach !== 'uncheckable') {
          const ext = publicHost ? await this.externalCheck(publicHost, r.port, proto) : null;
          if (ext != null) {
            external = ext;
            checkedAt = now;
            reach = ext ? 'external_confirmed' : 'external_failed';
            reachDetail = ext ? 'An external checker reached this port from the internet.' : 'An external checker could not reach this port from the internet.';
          } else {
            reach = 'unverified';
            reachDetail = selfDial === true
              ? 'Listening on the public interface; a self-dial succeeded (hairpin, not proof of internet reachability).'
              : 'Listening; external reachability has not been verified.';
          }
        }
        out.push({
          protocol: proto,
          port: r.port,
          address: r.address,
          family: r.family,
          state: r.state,
          pid: owner?.pid ?? null,
          process: owner?.process ?? null,
          service: WELL_KNOWN[r.port] ?? null,
          wildcard,
          reach,
          reachDetail,
          external,
          checkedAt,
          selfDial
        });
      }
      return out.sort((a, b) => a.port - b.port || a.address.localeCompare(b.address));
    };

    const listening = await build(parseNetTable(tcp4 ?? '', 'tcp').concat(parseNetTable(tcp6 ?? '', 'tcp')), 'tcp');
    const udp = await build(parseNetTable(udp4 ?? '', 'udp').concat(parseNetTable(udp6 ?? '', 'udp')), 'udp');
    const report: PortsReport = {
      at: now,
      tcpSupported: tcp4 != null || tcp6 != null,
      udpSupported: udp4 != null || udp6 != null,
      listening,
      udp,
      publicHost,
      checkerConfigured,
      notes
    };
    this.lastReport = report;
    return report;
  }

  last(): PortsReport | null {
    return this.lastReport;
  }
}