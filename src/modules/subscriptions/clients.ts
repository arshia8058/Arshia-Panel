/**
 * Import catalogue for the public subscription page.
 *
 * Every deep link here is copied from the client's own documentation (or from a panel that ships the
 * link and is maintained against those docs); a client without a documented scheme gets QR + copy
 * instead of a guessed link. `source` is the page the link form was taken from — it is rendered as a
 * tooltip so the claim can be checked.
 */

export type Platform = 'android' | 'ios' | 'windows' | 'macos' | 'linux';
export type SubFormat = 'base64' | 'clash' | 'singbox';

export interface ClientSpec {
  id: string;
  name: string;
  /** Short line under the name: what it is / who it is for. */
  tagline: { fa: string; en: string };
  platforms: Platform[];
  format: SubFormat;
  /** 'deeplink' opens the app; 'copy' offers the URL + QR only (no documented scheme). */
  import: 'deeplink' | 'copy';
  /** Builds the href. Only defined when `import === 'deeplink'`. */
  link?: (subUrl: string, name: string) => string;
  /** Documented scheme, used to assert the built link is what we claim. */
  scheme?: string;
  download: string;
  source: string;
  /** Protocols this client really terminates (used to warn instead of promising). */
  protocols: string[];
  note?: { fa: string; en: string };
}

const enc = encodeURIComponent;

/** Registry order is the fallback display order; the page re-sorts by the detected platform. */
export const CLIENT_CATALOG: ClientSpec[] = [
  {
    id: 'v2rayng',
    name: 'v2rayNG',
    tagline: { fa: 'اندروید · ساده و پرکاربرد', en: 'Android · the common choice' },
    platforms: ['android'],
    format: 'base64',
    import: 'deeplink',
    // v2rayng://install-sub?url=<url-encoded subscription>
    link: (u) => `v2rayng://install-sub?url=${enc(u)}`,
    scheme: 'v2rayng',
    download: 'https://github.com/2dust/v2rayNG/releases',
    source: 'https://github.com/2dust/v2rayNG/issues/3470',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'socks', 'wireguard'],
    note: { fa: 'برای VLESS/VMess/Trojan/SS. پروکسی تلگرام را نمی‌شناسد.', en: 'VLESS/VMess/Trojan/SS; it has no MTProto proxy.' }
  },
  {
    id: 'nekobox',
    name: 'NekoBox',
    tagline: { fa: 'اندروید · هسته sing-box', en: 'Android · sing-box core' },
    platforms: ['android'],
    format: 'base64',
    import: 'deeplink',
    // sn://subscription?url=<url-encoded>&name=<name>
    link: (u, n) => `sn://subscription?url=${enc(u)}&name=${enc(n)}`,
    scheme: 'sn',
    download: 'https://github.com/MatsuriDayo/NekoBoxForAndroid/releases',
    source: 'https://docs.nx-panel.org/addons/sub-themes',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2'],
    note: { fa: 'اگر نسخه‌ات لینک sn:// را باز نکرد، از کپی استفاده کن.', en: 'If your build ignores sn://, use copy.' }
  },
  {
    id: 'hiddify',
    name: 'Hiddify',
    tagline: { fa: 'اندروید · iOS · دسکتاپ', en: 'Android · iOS · desktop' },
    platforms: ['android', 'ios', 'windows', 'macos', 'linux'],
    format: 'base64',
    import: 'deeplink',
    // hiddify://import/<link>#<name>
    link: (u, n) => `hiddify://import/${u.split('#')[0]}#${enc(n)}`,
    scheme: 'hiddify',
    download: 'https://hiddify.com/app/',
    source: 'https://hiddify.com/app/URL-Scheme/',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2']
  },
  {
    id: 'v2raytun',
    name: 'v2RayTun',
    tagline: { fa: 'اندروید · iOS', en: 'Android · iOS' },
    platforms: ['android', 'ios', 'windows'],
    format: 'base64',
    import: 'deeplink',
    // v2raytun://import/<link>
    link: (u) => `v2raytun://import/${u.split('#')[0]}`,
    scheme: 'v2raytun',
    download: 'https://v2raytun.com/',
    source: 'https://docs.nx-panel.org/addons/sub-themes',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks']
  },
  {
    id: 'flclash',
    name: 'FlClash',
    tagline: { fa: 'اندروید · ویندوز · مک · لینوکس', en: 'Android · Windows · macOS · Linux' },
    platforms: ['android', 'windows', 'macos', 'linux'],
    format: 'clash',
    import: 'deeplink',
    // flclash://install-config?url=<url-encoded clash profile>
    link: (u) => `flclash://install-config?url=${enc(u)}`,
    scheme: 'flclash',
    download: 'https://github.com/chen08209/FlClash/releases',
    source: 'https://mistgate.app/guide/client-apps/',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'sudoku'],
    note: { fa: 'پروفایل Clash؛ Sudoku هم داخلش می‌آید.', en: 'Clash profile; Sudoku rides along.' }
  },
  {
    id: 'clashmeta',
    name: 'Clash Meta for Android',
    tagline: { fa: 'اندروید · پروفایل Clash', en: 'Android · Clash profile' },
    platforms: ['android'],
    format: 'clash',
    import: 'deeplink',
    // clashmeta://install-config?url=<url-encoded>&name=<name>
    link: (u, n) => `clashmeta://install-config?url=${enc(u)}&name=${enc(n)}`,
    scheme: 'clashmeta',
    download: 'https://github.com/MetaCubeX/ClashMetaForAndroid/releases',
    source: 'https://mistgate.app/guide/client-apps/',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'sudoku']
  },
  {
    id: 'clash-verge',
    name: 'Clash Verge Rev',
    tagline: { fa: 'ویندوز · مک · لینوکس', en: 'Windows · macOS · Linux' },
    platforms: ['windows', 'macos', 'linux'],
    format: 'clash',
    import: 'deeplink',
    // clash-verge://install-config?url=<url-encoded>&name=<name>
    link: (u, n) => `clash-verge://install-config?url=${enc(u)}&name=${enc(n)}`,
    scheme: 'clash-verge',
    download: 'https://github.com/clash-verge-rev/clash-verge-rev/releases',
    source: 'https://mistgate.app/guide/client-apps/',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'sudoku']
  },
  {
    id: 'singbox',
    name: 'sing-box',
    tagline: { fa: 'iOS · اندروید · مک · دسکتاپ', en: 'iOS · Android · macOS · desktop' },
    platforms: ['ios', 'android', 'macos', 'windows', 'linux'],
    format: 'singbox',
    import: 'deeplink',
    // sing-box://import-remote-profile?url=<url-encoded sing-box profile>#<name>
    link: (u, n) => `sing-box://import-remote-profile?url=${enc(u)}#${enc(n)}`,
    scheme: 'sing-box',
    download: 'https://sing-box.sagernet.org/clients/',
    source: 'https://sing-box.sagernet.org/',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2'],
    note: { fa: 'این دکمه پروفایل sing-box می‌دهد، نه base64.', en: 'This button hands over a sing-box profile, not base64.' }
  },
  {
    id: 'shadowrocket',
    name: 'Shadowrocket',
    tagline: { fa: 'iOS · iPadOS', en: 'iOS · iPadOS' },
    platforms: ['ios'],
    format: 'base64',
    import: 'deeplink',
    // shadowrocket://add/sub://<base64 url>?remark=<name>
    link: (u, n) => `shadowrocket://add/sub://${Buffer.from(u, 'utf8').toString('base64url')}?remark=${enc(n)}`,
    scheme: 'shadowrocket',
    download: 'https://apps.apple.com/app/shadowrocket/id932747118',
    source: 'https://docs.nx-panel.org/addons/sub-themes',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks']
  },
  {
    id: 'streisand',
    name: 'Streisand',
    tagline: { fa: 'iOS · macOS', en: 'iOS · macOS' },
    platforms: ['ios', 'macos'],
    format: 'base64',
    import: 'deeplink',
    // streisand://import/<url-encoded link>
    link: (u) => `streisand://import/${enc(u)}`,
    scheme: 'streisand',
    download: 'https://apps.apple.com/app/streisand/id6450534064',
    source: 'https://docs.nx-panel.org/addons/sub-themes',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks']
  },
  {
    id: 'happ',
    name: 'Happ',
    tagline: { fa: 'iOS · اندروید · دسکتاپ', en: 'iOS · Android · desktop' },
    platforms: ['ios', 'android', 'windows', 'macos'],
    format: 'base64',
    import: 'deeplink',
    // happ://add/<link>
    link: (u) => `happ://add/${u.split('#')[0]}`,
    scheme: 'happ',
    download: 'https://happ.su/',
    source: 'https://mistgate.app/guide/client-apps/',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks']
  },
  {
    id: 'v2box',
    name: 'V2Box',
    tagline: { fa: 'iOS · macOS', en: 'iOS · macOS' },
    platforms: ['ios', 'macos'],
    format: 'base64',
    import: 'deeplink',
    // v2box://install-sub?url=<url-encoded>&name=<name>
    link: (u, n) => `v2box://install-sub?url=${enc(u)}&name=${enc(n)}`,
    scheme: 'v2box',
    download: 'https://apps.apple.com/app/v2box-v2ray-client/id6446814690',
    source: 'https://docs.nx-panel.org/addons/sub-themes',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks']
  },
  {
    id: 'mihomo-party',
    name: 'Mihomo Party',
    tagline: { fa: 'ویندوز · مک · لینوکس', en: 'Windows · macOS · Linux' },
    platforms: ['windows', 'macos', 'linux'],
    format: 'clash',
    import: 'copy',
    download: 'https://github.com/mihomo-party-org/mihomo-party/releases',
    source: 'https://github.com/mihomo-party-org/mihomo-party',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'sudoku'],
    note: { fa: 'Deep Link مستند ندارد؛ در برنامه «Import from URL» را بزن و لینک کپی‌شده را بگذار.', en: 'No documented deep link; use Import from URL and paste the copied link.' }
  },
  {
    id: 'nekoray',
    name: 'NekoRay',
    tagline: { fa: 'ویندوز · لینوکس', en: 'Windows · Linux' },
    platforms: ['windows', 'linux'],
    format: 'base64',
    import: 'copy',
    download: 'https://github.com/MatsuriDayo/nekoray/releases',
    source: 'https://github.com/MatsuriDayo/nekoray',
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks'],
    note: { fa: 'لینک اختصاصی ندارد؛ از کپی/QR استفاده کن.', en: 'No scheme; use copy/QR.' }
  }
];

const FORMAT_SUFFIX: Record<SubFormat, string> = { base64: '', clash: '?format=clash', singbox: '?format=singbox' };

/** The subscription URL a given client family must fetch (keeps the user's own path/token). */
export function clientSubUrl(base: string, format: SubFormat): string {
  const clean = base.replace(/\?.*$/, '').replace(/#.*$/, '');
  return clean + FORMAT_SUFFIX[format];
}

/** Builds the deep link for a client, or null when the client has no documented scheme. */
export function clientDeepLink(c: ClientSpec, base: string, name: string): string | null {
  if (c.import !== 'deeplink' || !c.link) return null;
  return c.link(clientSubUrl(base, c.format), name);
}

/** Clients for a platform first (stable order otherwise), so a phone never scrolls past desktop apps. */
export function orderForPlatform(platform: Platform | 'other'): ClientSpec[] {
  if (platform === 'other') return [...CLIENT_CATALOG];
  const on = CLIENT_CATALOG.filter((c) => c.platforms.includes(platform));
  const off = CLIENT_CATALOG.filter((c) => !c.platforms.includes(platform));
  return [...on, ...off];
}

export function clientsFor(platform: Platform | 'other'): ClientSpec[] {
  return orderForPlatform(platform);
}
