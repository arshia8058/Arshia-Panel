import { describe, expect, it } from 'vitest';
import { availability, cmpVersion, findProfile, getProfile, PROFILES, validateCombo } from '../../src/profiles/registry.js';
import { clientVariants, XRAY_PROTOCOLS, XRAY_TRANSPORTS, type XhttpMode } from '../../src/adapters/xray/config.js';

describe('Connection Profile registry', () => {
  it('ids are unique and stable', () => {
    const ids = PROFILES.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(getProfile('vless-raw-reality')?.label).toBe('REALITY-Vision');
    expect(getProfile('vless-ws-ed-none')?.label).toBe('WS-0RTT');
    expect(getProfile('vless-xhttp-stream-one-reality')?.label).toBe('REALITY-XHTTP-one');
  });
  it('never lists an invalid combination', () => {
    for (const p of PROFILES) {
      expect(p.security === 'reality' ? p.protocol : 'vless').toBe('vless');
      expect(p.security === 'reality' && ['ws', 'httpupgrade'].includes(p.transport)).toBe(false);
    }
    expect(findProfile('vmess', 'raw', 'reality')).toBeUndefined();
    expect(findProfile('vless', 'ws', 'reality')).toBeUndefined();
    expect(findProfile('vless', 'httpupgrade', 'reality')).toBeUndefined();
  });
  it('host limits are listed as unsupported_on_host with a reason, not hidden', () => {
    for (const id of ['vless-raw-none', 'vless-grpc-gun-tls', 'vless-grpc-gun-reality', 'shadowsocks-grpc-gun-none', 'vless-xhttp-stream-up-tls']) {
      const p = getProfile(id);
      expect(p, id).toBeDefined();
      expect(p!.status).toBe('unsupported_on_host');
      expect(p!.reason).toBeTruthy();
    }
    // raw + TLS became a supported profile (v1.8.0): offered once the panel holds a certificate, gated at runtime
    const tls = getProfile('vless-raw-tls');
    expect(tls!.status).toBe('supported');
    expect(tls!.requiresDirectTls).toBe(true);
  });
  it('validateCombo: REALITY only for VLESS over raw/XHTTP/gRPC; TLS not over raw/gRPC on this host', () => {
    expect(validateCombo({ protocol: 'vless', transport: 'raw', security: 'reality' })).toEqual({ ok: true });
    expect(validateCombo({ protocol: 'vless', transport: 'xhttp', security: 'reality', mode: 'stream-one' })).toEqual({ ok: true });
    expect(validateCombo({ protocol: 'trojan', transport: 'xhttp', security: 'reality' }).ok).toBe(false);
    expect(validateCombo({ protocol: 'vless', transport: 'ws', security: 'reality' }).ok).toBe(false);
    expect(validateCombo({ protocol: 'vmess', transport: 'grpc', security: 'none', mode: 'multi' }).ok).toBe(false);
    expect(validateCombo({ protocol: 'vless', transport: 'ws', security: 'tls', mode: 'ed' })).toEqual({ ok: true });
    expect(validateCombo({ protocol: 'vless', transport: 'quic', security: 'none' }).ok).toBe(false);
  });
  it('every variant the generator offers today maps to a supported profile with the same label (no sub-link change)', () => {
    const modes: XhttpMode[] = ['packet-up', 'stream-up', 'stream-one'];
    for (const protocol of XRAY_PROTOCOLS)
      for (const transport of XRAY_TRANSPORTS)
        for (const sec of ['none', 'reality'] as const) {
          if (!validateCombo({ protocol, transport, security: sec }).ok) continue;
          const ib = { protocol, transport, settings: { security: sec, modes } };
          for (const edge of [false, true]) {
            if (edge && sec === 'reality') continue;
            for (const v of clientVariants(ib, edge)) {
              const p = findProfile(protocol, transport, edge ? 'tls' : sec, v.mode);
              if (edge && transport === 'grpc') {
                expect(p?.status).toBe('unsupported_on_host');
                continue;
              }
              expect(p, `${protocol}/${transport}/${sec}/${v.mode}/${edge}`).toBeDefined();
              expect(p!.status).toBe('supported');
              expect(p!.label).toBe(v.label);
            }
          }
        }
  });
});

describe('Xray version gating', () => {
  it('compares versions numerically across the 1.8.x → YY.M.D scheme change', () => {
    expect(cmpVersion('1.8.24', '24.9.30')).toBe(-1);
    expect(cmpVersion('24.11.30', '24.11.11')).toBe(1);
    expect(cmpVersion('26.11.9', '26.11.9')).toBe(0);
  });
  it('gates by minimum version with a reason and an upgrade path', () => {
    const one = getProfile('vless-xhttp-stream-one-reality')!;
    expect(availability(one, '26.11.9')).toEqual({ active: true });
    const a = availability(one, '24.11.11');
    expect(a.active).toBe(false);
    expect(a.reason).toContain('24.11.30');
    expect(a.upgrade).toBeTruthy();
    expect(availability(getProfile('vless-ws-none')!, '1.8.24').active).toBe(false);
    expect(availability(getProfile('vless-ws-none')!, null).active).toBe(false);
    expect(availability(getProfile('vless-raw-none')!, '26.11.9')).toMatchObject({ active: false });
  });
});

describe('profile lookup for generated configs', () => {
  it('maps inbound × variant × endpoint to the profile id', async () => {
    const { profileFor } = await import('../../src/adapters/xray/service.js');
    const ws = { protocol: 'vless' as const, transport: 'ws' as const, settings: {} };
    expect(profileFor(ws, { mode: 'ed', label: 'WS-0RTT' }, {})?.id).toBe('vless-ws-ed-none');
    expect(profileFor(ws, { label: 'WS' }, { httpOnly: true })?.id).toBe('vless-ws-tls');
    const r = { protocol: 'vless' as const, transport: 'raw' as const, settings: { security: 'reality' as const } };
    expect(profileFor(r, { label: 'REALITY-Vision' }, {})?.id).toBe('vless-raw-reality');
  });
});

describe('/api/admin/profiles + inbound validation through the registry', () => {
  it('serves the registry with availability, and the inbound API rejects invalid / host-unsupported combos', async () => {
    const { makeApp, login, api } = await import('../helpers/app.js');
    const t = await makeApp();
    try {
      const a = api(t.app, await login(t.app));
      const r = await a('GET', '/api/admin/profiles');
      expect(r.status).toBe(200);
      expect(r.json.profiles.length).toBe(PROFILES.length);
      expect(r.json.profiles.find((p: any) => p.id === 'vless-raw-none')).toMatchObject({ status: 'unsupported_on_host', availability: { active: false } });
      for (const body of [
        { protocol: 'vless', transport: 'ws', security: 'reality', path: '/rx1' },
        { protocol: 'vmess', transport: 'raw', security: 'reality', path: '/rx2' },
        { protocol: 'vless', transport: 'raw', path: '/rx3' },
        { protocol: 'shadowsocks', transport: 'httpupgrade', path: '/rx4' }
      ])
        expect((await a('POST', '/api/admin/inbounds', body)).status, JSON.stringify(body)).toBe(400);
      expect((await a('POST', '/api/admin/inbounds', { protocol: 'trojan', transport: 'httpupgrade', path: '/okhu1' })).json).toMatchObject({ ok: true });
    } finally {
      await t.close();
    }
  });
});

describe('v1.5.0 profile_settings migration and per-profile switch', () => {
  it('upgrade from a v1.4.0 schema is idempotent and keeps every config link; a disabled profile drops only its links', async () => {
    const { makeApp, login, api } = await import('../helpers/app.js');
    const { migrate, schemaVersion } = await import('../../src/db/database.js');
    const t = await makeApp();
    try {
      const a = api(t.app, await login(t.app));
      const u = (await a('POST', '/api/admin/users', { username: 'profmig', quotaGb: 1, days: 30 })).json;
      const links = async () => ((await a('GET', `/api/admin/users/${u.id}/configs`)).json.items as any[]).filter((c) => c.protocol !== 'mtproto');
      const before = await links();
      expect(before.length).toBeGreaterThan(0);
      expect(before.every((c) => typeof c.profileId === 'string')).toBe(true);
      // simulate the v1.4.0 database (no profile_settings, previous user_version), then upgrade twice
      const db = (t.ctx as any).db;
      db.exec('DROP TABLE profile_settings');
      // v1.4.0 = schema 3; profile_settings is migration 4, per-user config selection is migration 5
      db.pragma('user_version = 3');
      migrate(db);
      migrate(db);
      expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion());
      expect((await links()).map((c) => c.link)).toEqual(before.map((c) => c.link));
      // switch one profile off: exactly its links disappear; back on: identical set again
      const target = before.find((c) => c.profileId === 'vless-ws-none') ?? before[0];
      expect((await a('PUT', `/api/admin/profiles/${target.profileId}`, { enabled: false })).json).toMatchObject({ ok: true });
      const off = await links();
      expect(off.map((c) => c.link)).toEqual(before.filter((c) => c.profileId !== target.profileId).map((c) => c.link));
      await a('PUT', `/api/admin/profiles/${target.profileId}`, { enabled: true });
      expect((await links()).map((c) => c.link)).toEqual(before.map((c) => c.link));
      // an unsupported-on-host profile cannot be switched on; unknown ids are 404
      expect((await a('PUT', '/api/admin/profiles/vless-raw-none', { enabled: true })).status).toBe(400);
      expect((await a('PUT', '/api/admin/profiles/nope', { enabled: true })).status).toBe(404);
    } finally {
      await t.close();
    }
  });
});
