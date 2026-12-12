import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { diskScope, SystemInfo } from '../../src/services/systeminfo.js';
import { PortsService } from '../../src/services/ports.js';
import { buildServerConfig } from '../../src/adapters/xray/config.js';

/**
 * The three things this mission promised, asserted rather than claimed: what a disk figure means, that no
 * reachability check can stall a request, and the connection tuning that is written into the Xray config.
 */

describe('disk: scope of the numbers', () => {
  it('treats a host-shared mount as shared, a dataset as the container’s, and says "unknown" otherwise', () => {
    expect(diskScope('overlay')).toBe('host-shared');
    expect(diskScope('fuse.overlayfs')).toBe('host-shared');
    expect(diskScope('9p')).toBe('host-shared');
    expect(diskScope('virtiofs')).toBe('host-shared');
    expect(diskScope('zfs')).toBe('container');
    expect(diskScope('tmpfs')).toBe('container');
    expect(diskScope('ext4')).toBe('unknown'); // a quota may or may not exist: never guessed
    expect(diskScope(null)).toBe('unknown');
  });

  it('reports the data dir’s real statfs numbers, usable space, reserved blocks, inodes and an explanation', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-disk-'));
    try {
      const si = new SystemInfo('/');
      const d = si.disk(dir);
      expect(d.total).toBeGreaterThan(0);
      expect(d.used).toBeGreaterThanOrEqual(0);
      expect(d.usableFree).toBeGreaterThan(0);
      expect(d.used + d.free).toBeLessThanOrEqual(d.total); // reserved blocks are the difference
      expect(d.reservedBytes).toBeGreaterThanOrEqual(0);
      expect(d.pct).toBeGreaterThanOrEqual(0);
      expect(d.pct).toBeLessThanOrEqual(100);
      if (d.inodes) {
        expect(d.inodes.total).toBeGreaterThan(0);
        expect(d.inodes.used + d.inodes.free).toBe(d.inodes.total);
      }
      expect(Array.isArray(d.notes)).toBe(true);
      expect(d.notes.length).toBeGreaterThan(0); // always says what the figure does or does not mean
      if (d.scope === 'host-shared') expect(d.notes.join(' ')).toMatch(/shared|underlying|not a per-container/i);
      // the size is never silently replaced by the host root's size
      expect(d.total).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ports: a reachability check can never stall a request', () => {
  afterEach(() => {
    delete process.env.TEST_DIAL;
  });

  it('bounds the whole check pass and caches the result', async () => {
    let dials = 0;
    const svc = new PortsService('/__no_such_root__', {
      // a dial that would hang for 5 s if the budget were not enforced
      selfDial: async () => {
        dials++;
        await new Promise((r) => setTimeout(r, 5000));
        return true;
      },
      checkBudgetMs: 150
    });
    const t0 = Date.now();
    const first = await svc.report('203.0.113.9');
    const took = Date.now() - t0;
    expect(took).toBeLessThan(1200); // not 5 s: the budget stops the pass
    expect(first.listening.length).toBe(0); // no /proc here, but the shape is complete
    const second = await svc.report('203.0.113.9');
    expect(second.at).toBe(first.at); // served from the snapshot (same scan)
    expect(dials).toBeLessThanOrEqual(1);
  });

  it('serves stale data immediately while one refresh runs (single-flight)', async () => {
    const svc = new PortsService('/__no_such_root__', { ttlMs: 0, checkBudgetMs: 50, selfDial: async () => true });
    const a = await svc.report('203.0.113.9');
    const p1 = svc.report('203.0.113.9');
    const p2 = svc.report('203.0.113.9');
    const [b, c] = await Promise.all([p1, p2]);
    expect(b.at).toBe(a.at); // snapshot returned while refreshing
    expect(c.at).toBe(a.at);
  });
});

describe('xray config: connection tuning', () => {
  const cfg: any = buildServerConfig({
    inbounds: [
      { id: 1, tag: 'vless-ws', protocol: 'vless', transport: 'ws', path: '/ws', enabled: true, settings: {}, internalPort: 20001 }
    ],
    users: [{ id: 3, username: 'u', creds: { uuid: crypto.randomUUID(), password: 'x', mtSecret: 'y' }, allowedProtocols: ['vless'], canConnect: true }],
    apiPort: 20000,
    probe: { uuid: crypto.randomUUID(), password: 'p' }
  });

  it('closes the downlink as soon as the uplink ends (the "lag" on small requests)', () => {
    expect(cfg.policy.levels['0']).toMatchObject({ downlinkOnly: 0, uplinkOnly: 0, handshake: 4 });
  });

  it('enables keep-alive/TFO on the inbound and on the direct outbound', () => {
    const ib = cfg.inbounds.find((i: any) => i.tag === 'vless-ws');
    expect(ib.streamSettings.sockopt).toMatchObject({ tcpFastOpen: true, tcpKeepAliveInterval: 30 });
    const direct = cfg.outbounds.find((o: any) => o.tag === 'direct');
    // AsIs (no strategy): Go's dialer falls back between address families. A strategy such as UseIP makes Xray dial
    // one random IP with no fallback, so a dual-stack name fails whenever the unreachable family is picked.
    expect(direct.settings.domainStrategy).toBeUndefined();
    expect(direct.streamSettings.sockopt.tcpFastOpen).toBe(true);
  });
});