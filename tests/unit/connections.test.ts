import { describe, expect, it } from 'vitest';
import { openDatabase, type DB } from '../../src/db/database.js';
import { ConnectionService, type TunnelSessionLike } from '../../src/services/connections.js';
import type { UserRow } from '../../src/modules/users/service.js';

const DAY = 86_400_000;

function userRow(id: number, username: string, extra: Partial<UserRow> = {}): UserRow {
  return {
    id,
    username,
    status: 'active',
    effectiveStatus: 'active',
    createdAt: 0,
    updatedAt: 0,
    expireAt: null,
    durationDays: 30,
    startOnFirstUse: false,
    activatedAt: null,
    quotaBytes: 0,
    usedUp: 0,
    usedDown: 0,
    used: 0,
    lifetimeUsed: 0,
    resetPeriod: 'none',
    lastResetAt: null,
    allowedProtocols: ['vless'],
    allowedSchemes: [],
    allowedSecurities: [],
    allowedTransports: [],
    configCount: 0,
    createdBy: null,
    deviceLimit: 0,
    connLimitEnabled: false,
    note: '',
    lastActivityAt: null,
    ...extra
  };
}

class FakeGateway {
  tunnels: TunnelSessionLike[] = [];
  closeTunnel(id: string): boolean {
    const t = this.tunnels.find((x) => x.id === id);
    if (!t) return false;
    this.tunnels = this.tunnels.filter((x) => x.id !== id);
    return true;
  }
  listTunnels() {
    return this.tunnels;
  }
  add(id: string, ip: string, protocol = 'vless', tag = 'vless-ws', startedAt = Date.now()) {
    const t: TunnelSessionLike = { id, ip, protocol, inboundTag: tag, startedAt, close: () => this.closeTunnel(id) };
    this.tunnels.push(t);
    return t;
  }
  drop(id: string) {
    this.tunnels = this.tunnels.filter((x) => x.id !== id);
  }
}

class FakeXray {
  state = 'running';
  online: Array<{ email: string; ips: Array<{ ip: string; lastSeen: number }> }> = [];
  async onlineDetails() {
    return this.online;
  }
}

class FakeMtproto {
  sessions: Array<{ id: string; userId: number; ip: string; startedAt: number; close: () => void }> = [];
  activeSessions() {
    return this.sessions;
  }
}

async function setup(opts: { users: UserRow[]; historyDays?: number; geo?: boolean; geoService?: any } = { users: [] }) {
  const db: DB = await openDatabase(':memory:', { driver: 'sqljs' });
  const gw = new FakeGateway();
  const xray = new FakeXray();
  const mt = new FakeMtproto();
  const users = new Map(opts.users.map((u) => [u.id, u]));
  const svc = new ConnectionService({
    db,
    gateway: () => gw,
    xray,
    mtproto: mt,
    users: () => ({ get: (id: number) => users.get(id) ?? null, all: () => [...users.values()] }),
    inbounds: () => [{ tag: 'vless-ws', protocol: 'vless' }],
    geo: opts.geoService ?? ({ peek: () => ({ ip: '', country: null, isp: null, org: null, asn: null, state: 'unknown', at: null }) } as any),
    geoEnabled: () => opts.geo ?? false,
    historyDays: () => opts.historyDays ?? 90,
    log: () => undefined
  });
  return { db, gw, xray, mt, users, svc };
}

describe('connection limit (DISCONNECT policy, sessions not IPs)', () => {
  it('allows the first two sessions and closes only the newest extra one', async () => {
    const { db, gw, xray, svc } = await setup({ users: [userRow(1, 'ali', { deviceLimit: 2, connLimitEnabled: true })] });
    xray.online = [
      { email: 'u1.vless-ws', ips: [{ ip: '5.0.0.1', lastSeen: 1 }] },
      { email: 'u1.vless-ws', ips: [{ ip: '5.0.0.2', lastSeen: 1 }, { ip: '5.0.0.3', lastSeen: 1 }] }
    ];
    gw.add('a', '5.0.0.1', 'vless', 'vless-ws', 1000);
    gw.add('b', '5.0.0.2', 'vless', 'vless-ws', 2000);
    gw.add('c', '5.0.0.3', 'vless', 'vless-ws', 3000);
    await svc.poll();
    expect(svc.liveIds().sort()).toEqual(['a', 'b']);
    expect(gw.tunnels.map((t) => t.id)).toEqual(['a', 'b']);
    const closed = db.prepare('SELECT id, close_reason FROM connection_sessions WHERE ended_at IS NOT NULL').all() as any[];
    expect(closed).toEqual([{ id: 'c', close_reason: 'connection_limit' }]);
    expect((db.prepare('SELECT COUNT(*) c FROM connection_rejections').get() as any).c).toBe(1);
    expect(svc.stats().rejected24h).toBe(1);
  });

  it('does not touch any session when the limit is disabled', async () => {
    const { gw, xray, svc } = await setup({ users: [userRow(1, 'ali', { deviceLimit: 1, connLimitEnabled: false })] });
    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.0.0.1', lastSeen: 1 }, { ip: '5.0.0.2', lastSeen: 1 }] }];
    gw.add('a', '5.0.0.1', 'vless', 'vless-ws', 1000);
    gw.add('b', '5.0.0.2', 'vless', 'vless-ws', 2000);
    await svc.poll();
    expect(svc.liveIds().sort()).toEqual(['a', 'b']);
    expect(svc.userSummary(1).status).toBe('off');
  });
});

describe('mobile IP change in Iran', () => {
  it('a new IP after the old tunnel closed is one new session, not an extra violation', async () => {
    const { db, gw, xray, svc } = await setup({ users: [userRow(1, 'ali', { deviceLimit: 2, connLimitEnabled: true })] });
    gw.add('old', '5.10.0.1', 'vless', 'vless-ws', 1000);
    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.10.0.1', lastSeen: 1 }] }];
    await svc.poll();
    expect(svc.userSummary(1).active).toBe(1);

    // airplane mode: the carrier drops the TCP connection, the client comes back from a new public IP
    gw.drop('old');
    gw.add('new', '5.20.0.9', 'vless', 'vless-ws', 2000);
    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.20.0.9', lastSeen: 2 }] }];
    await svc.poll();

    expect(svc.userSummary(1).active).toBe(1);
    expect(gw.tunnels.map((t) => t.id)).toEqual(['new']);
    expect((db.prepare('SELECT COUNT(*) c FROM connection_rejections').get() as any).c).toBe(0);
    const rows = db.prepare('SELECT id, close_reason, ended_at FROM connection_sessions ORDER BY started_at').all() as any[];
    expect(rows.length).toBe(2);
    expect(rows[0]).toMatchObject({ id: 'old', close_reason: 'normal' });
    expect(rows[0].ended_at).toBeTruthy();
    expect(rows[1]).toMatchObject({ id: 'new', close_reason: null, ended_at: null });
  });

  it('never merges two live connections from the same IP into one session', async () => {
    const { gw, xray, svc } = await setup({ users: [userRow(1, 'ali', { deviceLimit: 0, connLimitEnabled: false })] });
    gw.add('a', '5.30.0.1', 'vless', 'vless-ws', 1000);
    gw.add('b', '5.30.0.1', 'vless', 'vless-ws', 2000);
    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.30.0.1', lastSeen: 1 }] }];
    await svc.poll();
    expect(svc.liveIds().sort()).toEqual(['a', 'b']);
    expect(svc.stats().uniqueIps).toBe(1);
    expect(svc.stats().activeSessions).toBe(2);
  });

  it('does not attribute or kill a tunnel when several users share one carrier NAT IP', async () => {
    const { gw, xray, svc } = await setup({ users: [userRow(1, 'ali', { deviceLimit: 1, connLimitEnabled: true }), userRow(2, 'sara', { deviceLimit: 5, connLimitEnabled: true })] });
    gw.add('a', '5.40.0.1', 'vless', 'vless-ws', 1000);
    gw.add('b', '5.40.0.1', 'vless', 'vless-ws', 2000);
    xray.online = [
      { email: 'u1.vless-ws', ips: [{ ip: '5.40.0.1', lastSeen: 1 }] },
      { email: 'u2.vless-ws', ips: [{ ip: '5.40.0.1', lastSeen: 1 }] }
    ];
    await svc.poll();
    expect(svc.liveIds().sort()).toEqual(['a', 'b']);
    const s = svc.stats();
    expect(s.shared).toBe(2);
    expect(s.unattributed).toBe(2);
    expect(s.activeUsers).toBe(0);
  });
});

describe('IP data stability', () => {
  class DeferredGeo {
    private answers = new Map<string, { country: string | null; isp: string | null; org: string | null; asn: string | null }>();
    private resolvers = new Map<string, (v: any) => void>();
    pending: string[] = [];
    peek(ip: string) {
      const a = this.answers.get(ip);
      if (a) return { ip, ...a, state: 'ok', at: 1 };
      if (!this.pending.includes(ip)) this.pending.push(ip);
      return { ip, country: null, isp: null, org: null, asn: null, state: 'pending', at: null };
    }
    lookup(ip: string) {
      return new Promise((resolve) => this.resolvers.set(ip, resolve));
    }
    resolve(ip: string, a: { country: string | null; isp: string | null; org: string | null; asn: string | null }) {
      this.answers.set(ip, a);
      this.resolvers.get(ip)?.({ ip, ...a, state: 'ok', at: Date.now() });
    }
  }

  it('writes a geo answer that arrives after the session ended into its history row', async () => {
    const geo = new DeferredGeo();
    const { db, gw, xray, svc } = await setup({ users: [userRow(1, 'ali')], geo: true, geoService: geo });
    gw.add('short', '5.90.0.1', 'vless', 'vless-ws', 1000);
    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.90.0.1', lastSeen: 1 }] }];
    await svc.poll();
    expect(geo.pending).toEqual(['5.90.0.1']);
    gw.drop('short');
    await svc.poll();
    const before = db.prepare('SELECT ended_at, country, isp FROM connection_sessions WHERE id = ?').get('short') as any;
    expect(before.ended_at).toBeTruthy();
    expect(before.country).toBeNull();

    geo.resolve('5.90.0.1', { country: 'de', isp: 'Deutsche Telekom', org: 'DT', asn: 'AS3320' });
    await new Promise((r) => setTimeout(r, 0));
    const after = db.prepare('SELECT country, isp, asn FROM connection_sessions WHERE id = ?').get('short') as any;
    expect(after).toEqual({ country: 'de', isp: 'Deutsche Telekom', asn: 'AS3320' });
    expect(svc.history({ userId: 1 }).items[0]).toMatchObject({ source_ip: '5.90.0.1', country: 'de' });
  });

  it('puts known geo data on the row from the first poll', async () => {
    const geo = {
      peek: (ip: string) => ({ ip, country: 'ir', isp: 'MCI', org: 'MCI', asn: 'AS197207', state: 'ok', at: 1 })
    } as any;
    const { db, gw, xray, svc } = await setup({ users: [userRow(1, 'ali')], geo: true, geoService: geo });
    gw.add('a', '5.91.0.1', 'vless', 'vless-ws', 1000);
    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.91.0.1', lastSeen: 1 }] }];
    await svc.poll();
    const row = db.prepare('SELECT country, isp, asn FROM connection_sessions WHERE id = ?').get('a') as any;
    expect(row).toEqual({ country: 'ir', isp: 'MCI', asn: 'AS197207' });
  });

  it('clears the shared flag when the core becomes unambiguous about the IP', async () => {
    const { gw, xray, svc } = await setup({ users: [userRow(1, 'ali'), userRow(2, 'sara')], geo: false });
    gw.add('a', '5.92.0.1', 'vless', 'vless-ws', 1000);
    xray.online = [
      { email: 'u1.vless-ws', ips: [{ ip: '5.92.0.1', lastSeen: 1 }] },
      { email: 'u2.vless-ws', ips: [{ ip: '5.92.0.1', lastSeen: 1 }] }
    ];
    await svc.poll();
    expect(svc.stats().shared).toBe(1);
    expect(svc.stats().activeUsers).toBe(0);

    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.92.0.1', lastSeen: 1 }] }];
    await svc.poll();
    expect(svc.stats().shared).toBe(0);
    expect(svc.stats().activeUsers).toBe(1);
    expect(svc.userSummary(1).active).toBe(1);
  });
});

describe('MTProto and lifecycle', () => {
  it('counts exact MTProto handshakes and enforces the limit per session', async () => {
    const { xray, mt, svc } = await setup({ users: [userRow(1, 'ali', { deviceLimit: 2, connLimitEnabled: true })] });
    xray.online = [];
    let closed = 0;
    mt.sessions = [
      { id: 'm1', userId: 1, ip: '5.50.0.1', startedAt: 1000, close: () => closed++ },
      { id: 'm2', userId: 1, ip: '5.50.0.2', startedAt: 2000, close: () => closed++ },
      { id: 'm3', userId: 1, ip: '5.50.0.2', startedAt: 3000, close: () => closed++ }
    ];
    await svc.poll();
    expect(closed).toBe(1);
    expect(svc.liveIds().sort()).toEqual(['m1', 'm2']);
    expect(svc.userSummary(1).active).toBe(2);
  });

  it('closes the sessions of a suspended user at once', async () => {
    const { gw, xray, users, svc } = await setup({ users: [userRow(1, 'ali', { deviceLimit: 0 })] });
    gw.add('a', '5.60.0.1', 'vless', 'vless-ws', 1000);
    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.60.0.1', lastSeen: 1 }] }];
    await svc.poll();
    expect(svc.userSummary(1).active).toBe(1);
    users.set(1, userRow(1, 'ali', { status: 'suspended', effectiveStatus: 'suspended' }));
    await svc.poll();
    expect(svc.userSummary(1).active).toBe(0);
    expect(gw.tunnels.length).toBe(0);
  });

  it('marks rows left open by the previous process as server_restart', async () => {
    const { db, gw, xray, svc } = await setup({ users: [userRow(1, 'ali')] });
    gw.add('a', '5.70.0.1', 'vless', 'vless-ws', 1000);
    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.70.0.1', lastSeen: 1 }] }];
    await svc.poll();
    // a new process opens the same database
    new ConnectionService({
      db,
      gateway: () => null,
      xray,
      mtproto: { activeSessions: () => [] },
      users: () => ({ get: () => null, all: () => [] }),
      inbounds: () => [],
      geo: { peek: () => ({}) } as any,
      geoEnabled: () => false,
      historyDays: () => 90,
      log: () => undefined
    });
    const row = db.prepare('SELECT ended_at, close_reason FROM connection_sessions WHERE id = ?').get('a') as any;
    expect(row.close_reason).toBe('server_restart');
    expect(row.ended_at).toBeTruthy();
  });

  it('prunes history older than the retention setting', async () => {
    const { db, svc } = await setup({ users: [], historyDays: 30 });
    db.prepare('INSERT INTO connection_sessions(id, protocol, started_at, last_seen_at, ended_at, close_reason) VALUES (?, ?, ?, ?, ?, ?)').run('old', 'vless', Date.now() - 40 * DAY, Date.now() - 40 * DAY, Date.now() - 40 * DAY, 'normal');
    db.prepare('INSERT INTO connection_sessions(id, protocol, started_at, last_seen_at, ended_at, close_reason) VALUES (?, ?, ?, ?, ?, ?)').run('fresh', 'vless', Date.now() - 2 * DAY, Date.now() - 2 * DAY, Date.now() - 2 * DAY, 'normal');
    expect(svc.prune()).toBe(1);
    const ids = (db.prepare('SELECT id FROM connection_sessions').all() as any[]).map((r) => r.id);
    expect(ids).toEqual(['fresh']);
  });

  it('keeps history per user across a restart of the service object', async () => {
    const { db, gw, xray, svc } = await setup({ users: [userRow(1, 'ali')] });
    gw.add('a', '5.80.0.1', 'vless', 'vless-ws', 1000);
    xray.online = [{ email: 'u1.vless-ws', ips: [{ ip: '5.80.0.1', lastSeen: 1 }] }];
    await svc.poll();
    gw.drop('a');
    await svc.poll();
    const h = svc.history({ userId: 1 });
    expect(h.total).toBe(1);
    expect(h.items[0]).toMatchObject({ source_ip: '5.80.0.1', username: 'ali', close_reason: 'normal' });
    expect((db.prepare('SELECT COUNT(*) c FROM connection_sessions').get() as any).c).toBe(1);
  });
});
