import type { AdapterUser, ConfigEntry, Endpoint } from '../types.js';

export const XRAY_PROTOCOLS = ['vless', 'vmess', 'trojan', 'shadowsocks'] as const;
export const XRAY_TRANSPORTS = ['ws', 'httpupgrade'] as const;
export type XrayProtocol = (typeof XRAY_PROTOCOLS)[number];
export type XrayTransport = (typeof XRAY_TRANSPORTS)[number];

export interface InboundRow {
  id: number;
  tag: string;
  protocol: XrayProtocol;
  transport: XrayTransport;
  path: string;
  enabled: boolean;
  settings: { method?: string };
}

/** Parameters shared by every serializer (share link, Clash, sing-box, Xray JSON). */
export interface XrayParams {
  protocol: XrayProtocol;
  transport: XrayTransport;
  address: string;
  port: number;
  uuid?: string;
  password?: string;
  method?: string;
  path: string;
  host: string;
  tls: boolean;
  sni: string;
  fingerprint: string;
  remark: string;
}

export const SS_METHODS = ['aes-256-gcm', 'aes-128-gcm', 'chacha20-ietf-poly1305'] as const;
export const DEFAULT_SS_METHOD = 'aes-256-gcm';

/** Private / loopback ranges every proxied connection is blocked from (protects the panel and the host network). */
export const BLOCKED_CIDRS = ['0.0.0.0/8', '127.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10'];

export const probeEmail = (tag: string) => `probe.${tag}`;
export const userEmail = (userId: number, tag: string) => `u${userId}.${tag}`;
export function parseEmail(email: string): { userId: number | null; tag: string; probe: boolean } | null {
  let m = /^u(\d+)\.(.+)$/.exec(email);
  if (m) return { userId: Number(m[1]), tag: m[2], probe: false };
  m = /^probe\.(.+)$/.exec(email);
  if (m) return { userId: null, tag: m[1], probe: true };
  return null;
}

function clientFor(ib: InboundRow, email: string, uuid: string, password: string): Record<string, unknown> {
  switch (ib.protocol) {
    case 'vless':
      return { id: uuid, email, level: 0 };
    case 'vmess':
      return { id: uuid, email, level: 0 };
    case 'trojan':
      return { password, email, level: 0 };
    case 'shadowsocks':
      return { password, method: ib.settings.method || DEFAULT_SS_METHOD, email, level: 0 };
  }
}

export function streamSettings(transport: XrayTransport, path: string, host = ''): Record<string, unknown> {
  if (transport === 'ws') return { network: 'ws', wsSettings: { path, ...(host ? { host } : {}) } };
  return { network: 'httpupgrade', httpupgradeSettings: { path, ...(host ? { host } : {}) } };
}

export interface ServerConfigInput {
  inbounds: Array<InboundRow & { internalPort: number }>;
  users: AdapterUser[];
  apiPort: number;
  probe: { uuid: string; password: string };
  egress?: Record<string, unknown> | null;
  logLevel?: string;
}

/** Full Xray server configuration. Inbounds listen on loopback only; the panel's gateway forwards to them. */
export function buildServerConfig(i: ServerConfigInput): Record<string, unknown> {
  const inbounds: Record<string, unknown>[] = [
    { tag: 'api', listen: '127.0.0.1', port: i.apiPort, protocol: 'dokodemo-door', settings: { address: '127.0.0.1' } }
  ];
  for (const ib of i.inbounds) {
    if (!ib.enabled) continue;
    const clients = [clientFor(ib, probeEmail(ib.tag), i.probe.uuid, i.probe.password)];
    for (const u of i.users) {
      if (!u.canConnect || !u.allowedProtocols.includes(ib.protocol)) continue;
      clients.push(clientFor(ib, userEmail(u.id, ib.tag), u.creds.uuid, u.creds.password));
    }
    const settings: Record<string, unknown> =
      ib.protocol === 'vless' ? { clients, decryption: 'none' } : ib.protocol === 'shadowsocks' ? { clients, network: 'tcp' } : { clients };
    inbounds.push({ tag: ib.tag, listen: '127.0.0.1', port: ib.internalPort, protocol: ib.protocol, settings, streamSettings: { ...streamSettings(ib.transport, ib.path), sockopt: { trustedXForwardedFor: ['X-Forwarded-For'] } } });
  }
  const outbounds: Record<string, unknown>[] = [];
  if (i.egress) outbounds.push({ ...i.egress, tag: 'egress' });
  outbounds.push({ protocol: 'freedom', tag: 'direct' }, { protocol: 'blackhole', tag: 'block' });
  return {
    log: { loglevel: i.logLevel || 'warning', access: 'none' },
    api: { tag: 'api', services: ['StatsService', 'HandlerService'] },
    stats: {},
    policy: {
      levels: { '0': { statsUserUplink: true, statsUserDownlink: true, statsUserOnline: true } },
      system: { statsInboundUplink: true, statsInboundDownlink: true }
    },
    inbounds,
    outbounds,
    routing: {
      domainStrategy: 'AsIs',
      rules: [
        { type: 'field', inboundTag: ['api'], outboundTag: 'api' },
        { type: 'field', ip: BLOCKED_CIDRS, outboundTag: 'block' },
        { type: 'field', domain: ['full:localhost'], outboundTag: 'block' },
        ...(i.egress ? [{ type: 'field', network: 'tcp,udp', outboundTag: 'egress' }] : [])
      ]
    }
  };
}

// ------------------------------------------------------------------ client configs

export function paramsFor(user: AdapterUser, ib: InboundRow, ep: Endpoint, remark: string): XrayParams {
  return {
    protocol: ib.protocol,
    transport: ib.transport,
    address: ep.address,
    port: ep.port,
    uuid: ib.protocol === 'vless' || ib.protocol === 'vmess' ? user.creds.uuid : undefined,
    password: ib.protocol === 'trojan' || ib.protocol === 'shadowsocks' ? user.creds.password : undefined,
    method: ib.protocol === 'shadowsocks' ? ib.settings.method || DEFAULT_SS_METHOD : undefined,
    path: (ep.pathPrefix || '') + ib.path,
    host: ep.hostHeader || (ep.tls ? ep.sni || ep.address : ''),
    tls: ep.tls,
    sni: ep.tls ? ep.sni || ep.hostHeader || ep.address : '',
    fingerprint: ep.fingerprint || 'chrome',
    remark
  };
}

const enc = encodeURIComponent;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

function hostFmt(h: string) {
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

/** Standard share link (v2rayN / v2rayNG / Hiddify / Streisand / Shadowrocket conventions). */
export function shareLink(p: XrayParams): string {
  const host = hostFmt(p.address);
  if (p.protocol === 'vmess') {
    const obj = {
      v: '2', ps: p.remark, add: p.address, port: String(p.port), id: p.uuid, aid: '0', scy: 'auto', net: p.transport, type: 'none',
      host: p.host, path: p.path, tls: p.tls ? 'tls' : '', sni: p.sni, fp: p.tls ? p.fingerprint : ''
    };
    return `vmess://${b64(JSON.stringify(obj))}`;
  }
  if (p.protocol === 'shadowsocks') {
    const opts = ['v2ray-plugin', 'mode=websocket', `path=${p.path}`, ...(p.host ? [`host=${p.host}`] : []), ...(p.tls ? ['tls'] : [])].join(';');
    return `ss://${b64url(`${p.method}:${p.password}`)}@${host}:${p.port}/?plugin=${enc(opts)}#${enc(p.remark)}`;
  }
  const q = new URLSearchParams();
  if (p.protocol === 'vless') q.set('encryption', 'none');
  q.set('type', p.transport);
  q.set('path', p.path);
  if (p.host) q.set('host', p.host);
  q.set('security', p.tls ? 'tls' : 'none');
  if (p.tls) {
    q.set('sni', p.sni);
    q.set('fp', p.fingerprint);
  }
  const cred = p.protocol === 'vless' ? p.uuid! : enc(p.password!);
  return `${p.protocol}://${cred}@${host}:${p.port}?${q.toString()}#${enc(p.remark)}`;
}

/** Parses a share link produced by this panel (or a compatible one) back to parameters. */
export function parseShareLink(link: string): XrayParams {
  const s = link.trim();
  if (s.startsWith('vmess://')) {
    const o = JSON.parse(Buffer.from(s.slice(8), 'base64').toString('utf8'));
    const net = o.net === 'httpupgrade' ? 'httpupgrade' : o.net === 'ws' ? 'ws' : null;
    if (!net) throw new Error(`unsupported vmess transport: ${o.net}`);
    return {
      protocol: 'vmess', transport: net, address: o.add, port: Number(o.port), uuid: o.id, path: o.path || '/', host: o.host || '',
      tls: o.tls === 'tls', sni: o.sni || '', fingerprint: o.fp || 'chrome', remark: o.ps || ''
    };
  }
  const u = new URL(s);
  const proto = u.protocol.replace(':', '');
  const address = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port);
  const remark = decodeURIComponent(u.hash.replace(/^#/, ''));
  if (proto === 'ss') {
    const userinfo = decodeURIComponent(u.username);
    const decoded = userinfo.includes(':') ? userinfo : Buffer.from(userinfo, 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    const plugin = (u.searchParams.get('plugin') || '').split(';');
    if (plugin[0] && plugin[0] !== 'v2ray-plugin') throw new Error(`unsupported ss plugin: ${plugin[0]}`);
    const kv = Object.fromEntries(plugin.slice(1).map((x) => [x.split('=')[0], x.split('=').slice(1).join('=')]));
    if (!plugin[0]) throw new Error('plain Shadowsocks (no transport) is not supported by this panel');
    return {
      protocol: 'shadowsocks', transport: 'ws', address, port, method: decoded.slice(0, i), password: decoded.slice(i + 1), path: kv.path || '/',
      host: kv.host || '', tls: 'tls' in kv, sni: kv.host || '', fingerprint: 'chrome', remark
    };
  }
  if (proto !== 'vless' && proto !== 'trojan') throw new Error(`unsupported link type: ${proto}`);
  const type = u.searchParams.get('type') || 'tcp';
  if (type !== 'ws' && type !== 'httpupgrade') throw new Error(`unsupported transport: ${type}`);
  const tls = u.searchParams.get('security') === 'tls';
  return {
    protocol: proto, transport: type, address, port,
    uuid: proto === 'vless' ? decodeURIComponent(u.username) : undefined,
    password: proto === 'trojan' ? decodeURIComponent(u.username) : undefined,
    path: u.searchParams.get('path') || '/', host: u.searchParams.get('host') || '', tls,
    sni: u.searchParams.get('sni') || '', fingerprint: u.searchParams.get('fp') || 'chrome', remark
  };
}

/** Xray outbound object for the given parameters. */
export function outboundFromParams(p: XrayParams, tag = 'proxy', opts: { fragment?: boolean } = {}): Record<string, unknown> {
  const stream: Record<string, unknown> = { ...streamSettings(p.transport, p.path, p.host), security: p.tls ? 'tls' : 'none' };
  if (p.tls) stream.tlsSettings = { serverName: p.sni || p.host || p.address, fingerprint: p.fingerprint || 'chrome', alpn: ['http/1.1'] };
  if (opts.fragment) stream.sockopt = { dialerProxy: 'fragment' };
  let settings: Record<string, unknown>;
  if (p.protocol === 'vless') settings = { vnext: [{ address: p.address, port: p.port, users: [{ id: p.uuid, encryption: 'none' }] }] };
  else if (p.protocol === 'vmess') settings = { vnext: [{ address: p.address, port: p.port, users: [{ id: p.uuid, security: 'auto' }] }] };
  else if (p.protocol === 'trojan') settings = { servers: [{ address: p.address, port: p.port, password: p.password }] };
  else settings = { servers: [{ address: p.address, port: p.port, method: p.method, password: p.password }] };
  return { tag, protocol: p.protocol, settings, streamSettings: stream };
}

/** Complete Xray client config (v2rayN / Streisand "custom config", also used by the real connection tests). */
export function xrayClientConfig(list: XrayParams[], opts: { socksPort?: number; httpPort?: number; fragment?: { packets: string; length: string; interval: string } | null } = {}): Record<string, unknown> {
  const outbounds: Record<string, unknown>[] = list.map((p, i) => outboundFromParams(p, i === 0 ? 'proxy' : `proxy-${i}`, { fragment: !!opts.fragment && p.tls }));
  if (opts.fragment) outbounds.push({ tag: 'fragment', protocol: 'freedom', settings: { fragment: opts.fragment } });
  outbounds.push({ tag: 'direct', protocol: 'freedom' }, { tag: 'block', protocol: 'blackhole' });
  return {
    remarks: list[0]?.remark || 'Arshia-Panel',
    log: { loglevel: 'warning' },
    dns: { servers: ['1.1.1.1', '8.8.8.8'] },
    inbounds: [
      { tag: 'socks', listen: '127.0.0.1', port: opts.socksPort ?? 10808, protocol: 'socks', settings: { udp: true }, sniffing: { enabled: true, destOverride: ['http', 'tls'] } },
      { tag: 'http', listen: '127.0.0.1', port: opts.httpPort ?? 10809, protocol: 'http' }
    ],
    outbounds,
    routing: { domainStrategy: 'AsIs', rules: [] }
  };
}

export function entryFromParams(p: XrayParams, inboundTag: string, ep: Endpoint): ConfigEntry {
  return { protocol: p.protocol, transport: p.transport, inboundTag, remark: p.remark, link: shareLink(p), endpoint: ep, params: p as unknown as Record<string, any> };
}
