#!/usr/bin/env node
// Real numbers for the connected-IP data path. Nothing here mocks the code under test:
//  - providerCalls: how many upstream geo requests 50 unresolvable IPs produce over 10 polls. A failed lookup must
//    be remembered, not retried on every poll (8 s) — that is the stability number.
//  - pollMs / listMs: latency of ConnectionService.poll() and list() with 2,000 live tunnels from 500 IPs.
// Usage: npm run build:server && node scripts/conn-bench.mjs
import { openDatabase } from '../dist/server/db/database.js';
import { ConnectionService } from '../dist/server/services/connections.js';
import { IpInfoService } from '../dist/server/services/ipinfo.js';

const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
const r2 = (n) => Math.round(n * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- failed-lookup retry rate
let providerCalls = 0;
const fail = async () => {
  providerCalls++;
  throw new Error('provider down');
};
const cache = new Map();
const ipinfo = new IpInfoService(
  { getState: (k) => cache.get(k) ?? null, setState: (k, v) => cache.set(k, v) },
  [['fail', fail]]
);
const ips = Array.from({ length: 50 }, (_, i) => `5.${(i % 200) + 1}.${Math.floor(i / 200) + 1}.${(i % 250) + 1}`);
for (let round = 0; round < 10; round++) {
  for (const ip of ips) ipinfo.peek(ip);
  await sleep(10);
}
await sleep(50);

// ---------------------------------------------------------------- poll + list latency
const db = await openDatabase(':memory:', { driver: 'sqljs' });
const USERS = 500;
const TUNNELS = 2000;
const users = Array.from({ length: USERS }, (_, i) => ({
  id: i + 1,
  username: `u${i + 1}`,
  status: 'active',
  effectiveStatus: 'active',
  connLimitEnabled: false,
  deviceLimit: 0
}));
const userById = new Map(users.map((u) => [u.id, u]));
const tunnels = Array.from({ length: TUNNELS }, (_, i) => {
  const ip = `5.${(i % USERS) + 1}.10.1`;
  return { id: `t${i}`, ip, protocol: 'vless', inboundTag: 'vless-ws', startedAt: Date.now() - i * 100, close: () => undefined };
});
const online = users.map((u, i) => ({ email: `u${u.id}.vless-ws`, ips: [{ ip: `5.${i + 1}.10.1`, lastSeen: Date.now() }] }));
const geo = {
  peek: (ip) => ({ ip, country: 'de', isp: 'Test ISP', org: 'Test Org', asn: 'AS64500', state: 'ok', at: Date.now() }),
  lookup: async (ip) => geo.peek(ip)
};
const svc = new ConnectionService({
  db,
  gateway: () => ({ listTunnels: () => tunnels, closeTunnel: () => false }),
  xray: { state: 'running', onlineDetails: async () => online },
  mtproto: { activeSessions: () => [] },
  users: () => ({ get: (id) => userById.get(id) ?? null, all: () => users }),
  inbounds: () => [{ tag: 'vless-ws', protocol: 'vless' }],
  geo,
  geoEnabled: () => true,
  historyDays: () => 90,
  log: () => undefined
});

await svc.poll();
const pollMs = [];
for (let i = 0; i < 20; i++) {
  const t = performance.now();
  await svc.poll();
  pollMs.push(performance.now() - t);
}
const listMs = [];
for (let i = 0; i < 50; i++) {
  const t = performance.now();
  svc.list({ sort: 'newest' });
  listMs.push(performance.now() - t);
}
const searchMs = [];
for (let i = 0; i < 50; i++) {
  const t = performance.now();
  svc.list({ search: 'u499' });
  searchMs.push(performance.now() - t);
}
const s = svc.stats();

console.log(
  JSON.stringify(
    {
      providerCallsFor50FailedIpsOver10Polls: providerCalls,
      pollMs: r2(med(pollMs)),
      listMs: r2(med(listMs)),
      listSearchMs: r2(med(searchMs)),
      sessions: s.activeSessions,
      attributed: s.activeUsers,
      unattributed: s.unattributed,
      dbRows: db.prepare('SELECT COUNT(*) c FROM connection_sessions').get().c,
      dbRowsWithGeo: db.prepare('SELECT COUNT(*) c FROM connection_sessions WHERE country IS NOT NULL').get().c
    },
    null,
    2
  )
);
