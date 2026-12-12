import { describe, expect, it } from 'vitest';
import { CLIENT_CATALOG, clientDeepLink, clientSubUrl, orderForPlatform } from '../../src/modules/subscriptions/clients.js';

const BASE = 'https://panel.example/sub/TOKEN';

describe('subscription client catalogue', () => {
  it('has unique ids and https download pages', () => {
    const ids = CLIENT_CATALOG.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of CLIENT_CATALOG) {
      expect(c.download.startsWith('https://'), c.id).toBe(true);
      expect(c.source.startsWith('https://'), c.id).toBe(true);
      expect(c.platforms.length, c.id).toBeGreaterThan(0);
    }
  });

  it('only builds a deep link for clients that declare a scheme', () => {
    for (const c of CLIENT_CATALOG) {
      const link = clientDeepLink(c, BASE, 'ali');
      if (c.import === 'copy') {
        expect(link, c.id).toBeNull();
        expect(c.link, c.id).toBeUndefined();
      } else {
        expect(link, c.id).toBeTruthy();
        expect(link!.startsWith(`${c.scheme}://`), `${c.id}: ${link}`).toBe(true);
      }
    }
  });

  it('never leaks an unencoded query separator into a url= parameter', () => {
    for (const c of CLIENT_CATALOG) {
      const link = clientDeepLink(c, BASE, 'ali');
      if (!link || !link.includes('url=')) continue;
      const value = link.split('url=')[1].split('&')[0].split('#')[0];
      expect(value, c.id).not.toContain('?');
      expect(value).toContain('%3A%2F%2F');
    }
  });

  it('points each family at the format it can actually read', () => {
    expect(clientSubUrl(BASE, 'base64')).toBe(BASE);
    expect(clientSubUrl(BASE, 'clash')).toBe(`${BASE}?format=clash`);
    expect(clientSubUrl(BASE, 'singbox')).toBe(`${BASE}?format=singbox`);
    // an existing query or anchor must not survive
    expect(clientSubUrl(`${BASE}?x=1#frag`, 'clash')).toBe(`${BASE}?format=clash`);
  });

  it('gives sing-box a sing-box profile, not base64', () => {
    const sb = CLIENT_CATALOG.find((c) => c.id === 'singbox')!;
    expect(clientDeepLink(sb, BASE, 'ali')).toContain(encodeURIComponent(`${BASE}?format=singbox`));
  });

  it('uses each documented query form', () => {
    const by = (id: string) => CLIENT_CATALOG.find((c) => c.id === id)!;
    expect(clientDeepLink(by('v2rayng'), BASE, 'ali')).toBe(`v2rayng://install-sub?url=${encodeURIComponent(BASE)}`);
    expect(clientDeepLink(by('nekobox'), BASE, 'ali')).toBe(`sn://subscription?url=${encodeURIComponent(BASE)}&name=ali`);
    expect(clientDeepLink(by('clashmeta'), BASE, 'ali')).toContain(`clashmeta://install-config?url=${encodeURIComponent(`${BASE}?format=clash`)}&name=ali`);
    expect(clientDeepLink(by('v2box'), BASE, 'ali')).toBe(`v2box://install-sub?url=${encodeURIComponent(BASE)}&name=ali`);
    expect(clientDeepLink(by('streisand'), BASE, 'ali')).toBe(`streisand://import/${encodeURIComponent(BASE)}`);
    expect(clientDeepLink(by('v2raytun'), BASE, 'ali')).toBe(`v2raytun://import/${BASE}`);
  });

  it('uses the path form for hiddify and happ, with the name after #', () => {
    const hid = CLIENT_CATALOG.find((c) => c.id === 'hiddify')!;
    expect(clientDeepLink(hid, BASE, 'ali')).toBe(`hiddify://import/${BASE}#ali`);
    const happ = CLIENT_CATALOG.find((c) => c.id === 'happ')!;
    expect(clientDeepLink(happ, BASE, 'ali')).toBe(`happ://add/${BASE}`);
  });

  it('sends Shadowrocket the base64 form of the URL', () => {
    const sr = CLIENT_CATALOG.find((c) => c.id === 'shadowrocket')!;
    const link = clientDeepLink(sr, BASE, 'ali')!;
    const payload = link.slice('shadowrocket://add/sub://'.length).split('?remark=')[0];
    expect(Buffer.from(payload, 'base64url').toString('utf8')).toBe(BASE);
    expect(link).toContain('?remark=ali');
  });

  it('orders apps for the detected platform and keeps every app available', () => {
    const android = orderForPlatform('android');
    expect(android.length).toBe(CLIENT_CATALOG.length);
    expect(android[0].platforms).toContain('android');
    const firstDesktop = android.findIndex((c) => !c.platforms.includes('android'));
    expect(android.slice(firstDesktop).every((c) => !c.platforms.includes('android'))).toBe(true);
    expect(orderForPlatform('other').map((c) => c.id)).toEqual(CLIENT_CATALOG.map((c) => c.id));
  });

  it('claims Sudoku only where the profile carries it (Clash family)', () => {
    for (const c of CLIENT_CATALOG) {
      if (c.protocols.includes('sudoku')) expect(c.format, c.id).toBe('clash');
    }
  });

  it('never advertises the Telegram MTProto proxy as a client protocol', () => {
    for (const c of CLIENT_CATALOG) expect(c.protocols, c.id).not.toContain('mtproto');
  });
});
