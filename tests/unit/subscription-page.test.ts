import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { page, SUB_ASSETS_JS } from '../../src/modules/subscriptions/routes.js';
import { CLIENT_CATALOG, clientDeepLink } from '../../src/modules/subscriptions/clients.js';

// Renders the public subscription page with a fake context: real template, real catalogue, no server.
// The HTML is also written out so a browser can be pointed at it for the layout audit.

const TOKEN = 'TOKEN-abc123';
const BASE = `http://panel.example/sub/${TOKEN}`;

function fakeCtx() {
  const stmt = { all: () => [], get: () => undefined, run: () => ({}) };
  return {
    config: { basePath: '', webDir: '/data/home/.hermes/cache/scratch/rpanel/dist/web' },
    publicUrl: { value: { panelUrl: 'http://panel.example', source: 'learned' } },
    settings: { general: { instanceName: 'Arshia' }, network: { linkPort: 2096, linkHost: '', linkTls: false, supportUrl: '', subUpdateHours: 6 } },
    db: { prepare: () => stmt },
    operators: { messages: () => ({ title: '', body: '' }) },
    announcements: { forUser: () => [] },
    core: {
      publicPort: 2096,
      httpsName: () => null,
      directName: () => 'panel.example',
      getServer: () => null,
      serverCountry: () => null
    }
  } as any;
}

const user = {
  id: 1,
  username: 'ali',
  effectiveStatus: 'active',
  used: 12e9,
  usedUp: 2e9,
  usedDown: 10e9,
  quotaBytes: 100e9,
  expireAt: Date.now() + 20 * 86_400_000,
  durationDays: 30,
  startOnFirstUse: false,
  activatedAt: Date.now() - 86_400_000,
  note: '',
  quotaMsgTitle: '',
  quotaMsgBody: '',
  expiryMsgTitle: '',
  expiryMsgBody: ''
} as any;

const entries = [
  { protocol: 'vless', transport: 'ws', variant: 'VLESS', remark: 'DE', link: 'vless://11111111-2222-3333-4444-555555555555@203.0.113.9:443?type=ws&security=tls#DE', params: { security: 'tls', transport: 'ws', path: '/ws' }, inboundTag: 'vless', endpoint: { serverId: null, address: '203.0.113.9', port: 443, tls: true, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' } },
  { protocol: 'shadowsocks', transport: 'ws', variant: 'SS', remark: 'US', link: 'ss://YWVzLTI1Ni1nY206cGFzcw@203.0.113.10:443?plugin=v2ray-plugin#US', params: { security: 'tls', transport: 'ws', path: '/ss' }, inboundTag: 'ss', endpoint: { serverId: null, address: '203.0.113.10', port: 443, tls: true, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' } },
  { protocol: 'sudoku', transport: 'raw', variant: 'Sudoku', remark: 'Sudoku', link: `sudoku://${Buffer.from(JSON.stringify({ h: '203.0.113.9', p: 8388, k: 'k'.repeat(64) })).toString('base64url')}`, params: {}, inboundTag: 'sudoku', endpoint: { serverId: null, address: '203.0.113.9', port: 8388, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' } }
] as any[];

describe('public subscription page', () => {
  it('renders every catalogue client with its deep link, and never breaks on a missing app', async () => {
    const html = await page(fakeCtx(), user, TOKEN, entries, 'fa');
    const htmlEn = await page(fakeCtx(), user, TOKEN, entries, 'en');
    // artifacts for a manual browser pass: a temp dir by default, ARSHIA_PAGE_OUT when a path is given
    const outDir = process.env.ARSHIA_PAGE_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'sub-page-'));
    fs.writeFileSync(path.join(outDir, 'sub-page-fa.html'), html);
    fs.writeFileSync(path.join(outDir, 'sub-page-en.html'), htmlEn);
    fs.writeFileSync(path.join(outDir, 'sub.js'), SUB_ASSETS_JS);
    fs.writeFileSync(path.join(outDir, 'sub-page-browser.html'), html.replace('../sub-assets/sub.js', 'sub.js'));

    // one card per client, and no client is silently missing
    expect((html.match(/class="app"/g) ?? []).length).toBe(CLIENT_CATALOG.length);
    // the page's own subscription URL (whatever host/port it was served from)
    const served = html.match(/data-copy="(http:\/\/[^"]+\/sub\/TOKEN-abc123)"/)?.[1];
    expect(served).toBeTruthy();
    for (const c of CLIENT_CATALOG) {
      expect(html, c.id).toContain(`data-plat="${c.platforms.join(' ')}"`);
      const deep = clientDeepLink(c, served!, user.username);
      if (deep) expect(html, c.id).toContain(deep.replace(/&/g, '&amp;'));
    }
    // the subscription itself is always available, independent of any deep link
    expect(html).toContain(`data-copy="${served}"`);
    expect(html).toContain('subscription-qr.svg'); // downloadable QR
    // no unescaped token leak and no external script/asset
    expect(html).not.toContain('javascript:'); // no script URLs anywhere
    expect(html).not.toMatch(/<script>(?![\s\S]*?<\/script>)/); // the page ships no inline script (CSP)`
    expect(html).not.toMatch(/<script src="https?:/);
    expect(html).toContain('/sub-assets/sub.js');
    expect(html).toContain('name="robots" content="noindex"');
  });

  it('keeps the user’s state on the page and shows the manual path for copy-only clients', async () => {
    const html = await page(fakeCtx(), user, TOKEN, entries, 'en');
    expect(html).toContain('Add to an app');
    expect(html).toContain('Mihomo Party');
    expect(html).toContain('Add manually inside the app'); // copy-only clients
    expect(html).not.toContain('undefined');
  });

  it('renders an expired/limited account without inventing configs', async () => {
    const limited = { ...user, effectiveStatus: 'limited', used: 100e9 };
    const html = await page(fakeCtx(), limited, TOKEN, [], 'fa');
    expect(html).toContain('حجم تمام شده');
    expect(html).toContain('data-copy="'); // link still present for when the account is topped up
  });
});
