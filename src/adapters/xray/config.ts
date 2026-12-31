import crypto from 'node:crypto';
import { labelFor } from '../../profiles/registry.js';
import type { AdapterUser, ConfigEntry, Endpoint } from '../types.js';

export const XRAY_PROTOCOLS = ['vless', 'vmess', 'trojan', 'shadowsocks'] as const;
export const XRAY_TRANSPORTS = ['ws', 'httpupgrade', 'grpc', 'xhttp', 'raw'] as const;
export const XHTTP_MODES = ['packet-up', 'stream-up', 'stream-one'] as const;
export type XhttpMode = (typeof XHTTP_MODES)[number];
export type XrayProtocol = (typeof XRAY_PROTOCOLS)[number];
export type XrayTransport = (typeof XRAY_TRANSPORTS)[number];

export interface InboundRow {
  id: number;
  tag: string;
  protocol: XrayProtocol;
  transport: XrayTransport;
  path: string;
  enabled: boolean;
  settings: InboundSettings;
}

export interface InboundSettings {
  method?: string;
  /** 'reality' = REALITY TLS terminated by Xray; 'tls' = a real certificate terminated by Xray (raw TCP only).
   *  Both receive the raw ClientHello on the panel port and are routed by SNI. */
  security?: 'none' | 'reality' | 'tls';
  /** REALITY: server name clients put in the ClientHello (also the gateway's routing key). */
  sni?: string;
  /** tls: the certificate's name — the SNI clients must send (also the gateway's routing key). */
  tlsSni?: string;
  /** tls: PEM files written by the panel into <data>/tls (never inside the inbound row itself). */
  certFile?: string;
  keyFile?: string;
  /** REALITY: real TLS site whose handshake is borrowed (host:port). */
  target?: string;
  /** XHTTP: client modes offered in subscriptions (the server accepts every mode). */
  modes?: XhttpMode[];
  /** Filled at runtime from the encrypted REALITY key (never stored in the inbound row). */
  realityPublicKey?: string;
  realityShortId?: string;
}

/** Xray REALITY key pair + short id (stored encrypted in panel state). */
export interface RealityKeys {
  privateKey: string;
  publicKey: string;
  shortId: string;
}

/** x25519 key pair in the encoding Xray uses (raw 32 bytes, base64url without padding). */
export function newRealityKeys(): RealityKeys {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pub = publicKey.export({ format: 'jwk' }).x!;
  const priv = privateKey.export({ format: 'jwk' }).d!;
  return { privateKey: priv, publicKey: pub, shortId: crypto.randomBytes(4).toString('hex') };
}

export const DEFAULT_REALITY = { sni: 'www.microsoft.com', target: 'www.microsoft.com:443', xhttpSni: 'www.apple.com', xhttpTarget: 'www.apple.com:443' };

/** One client-side variant of an inbound (gRPC gun/multi, XHTTP mode). */
export interface Variant {
  mode?: string;
  label: string;
}

/** Client variants a subscription offers for an inbound. Every one is covered by the real connection tests.
 *  edge = the HTTPS name (a CDN such as Cloudflare in front): XHTTP there is packet-up only, the mode every CDN passes
 *  (stream-up needs the CDN to stream request bodies, which Cloudflare does not). */
export function clientVariants(ib: Pick<InboundRow, 'protocol' | 'transport' | 'settings'>, edge = false): Variant[] {
  // which variants exist is decided by the Connection Profile registry; labels come from it too
  const reality = ib.settings.security === 'reality';
  const sec = reality ? 'reality' : edge ? 'tls' : 'none';
  const v = (mode?: string): Variant => ({ ...(mode ? { mode } : {}), label: labelFor(ib.transport, sec, mode) });
  if (ib.transport === 'grpc') return ib.protocol === 'vless' ? [v('gun'), v('multi')] : [v('gun')];
  if (ib.transport === 'xhttp') {
    // edge = the HTTPS name (a CDN in front): XHTTP there is packet-up only (registry: only packet-up passes the edge)
    if (edge && !reality) return [v('packet-up')];
    const modes = ib.settings.modes?.length ? ib.settings.modes : reality ? (['stream-one', 'stream-up', 'packet-up'] as XhttpMode[]) : (['packet-up', 'stream-up'] as XhttpMode[]);
    return modes.map((m) => v(m));
  }
  if (ib.transport === 'raw') return [v()];
  // WebSocket 0-RTT: the first payload rides in the Sec-WebSocket-Protocol header (?ed=2048), saving one round trip
  if (ib.transport === 'ws' && ib.protocol !== 'shadowsocks') return [v(), v('ed')];
  return [v()];
}

export const EARLY_DATA = 2048;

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
  /** 'reality' when the link uses REALITY (then tls is false and pbk/sid are set); 'tls' for a real certificate. */
  security?: 'reality' | 'tls';
  pbk?: string;
  sid?: string;
  flow?: string;
  /** XHTTP mode or gRPC mode (gun | multi). */
  mode?: string;
  /** Short variant label (WS, HU, gRPC, XHTTP-packet, REALITY-Vision …). */
  variant?: string;
  /** TLS ALPN list as in share links ("h2", "http/1.1"); default by transport (tlsAlpn). */
  alpn?: string;
}

/** ALPN a TLS link offers: XHTTP prefers HTTP/2 to the HTTPS edge (one multiplexed TLS connection) but must keep
 *  http/1.1 as a fallback — an h2-only offer dies on edges/CDNs that will not negotiate h2 for this name, while
 *  packet-up works fine over HTTP/1.1. gRPC is HTTP/2 by definition; WebSocket / HTTPUpgrade need HTTP/1.1 (Xray
 *  has no WebSocket over HTTP/2). The edge speaks HTTP/1.1 to the panel regardless: the client-to-edge protocol
 *  is independent of the edge-to-origin one. */
export const tlsAlpn = (p: Pick<XrayParams, 'transport' | 'alpn'>) => p.alpn || (p.transport === 'xhttp' ? 'h2,http/1.1' : p.transport === 'grpc' ? 'h2' : 'http/1.1');

export const SS_METHODS = ['aes-256-gcm', 'aes-128-gcm', 'chacha20-ietf-poly1305'] as const;
export const DEFAULT_SS_METHOD = 'aes-256-gcm';

/** Private / loopback ranges every proxied connection is blocked from (protects the panel and the host network). */
export const BLOCKED_CIDRS = ['0.0.0.0/8', '127.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10'];
/** Loopback ranges (IPv4 + IPv6) that ARSHIA_EGRESS_ALLOW_PRIVATE=1 lets through the freedom outbound's final rules. */
export const LOOPBACK_CIDRS = ['127.0.0.0/8', '::1/128'] as const;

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
      // Vision flow: raw VLESS with REALITY or with a real certificate (both are raw TLS on the panel port)
      const vision = ib.transport === 'raw' && ib.protocol === 'vless' && (ib.settings.security === 'reality' || ib.settings.security === 'tls');
      return vision ? { id: uuid, email, level: 0, flow: 'xtls-rprx-vision' } : { id: uuid, email, level: 0 };
    case 'vmess':
      return { id: uuid, email, level: 0 };
    case 'trojan':
      return { password, email, level: 0 };
    case 'shadowsocks':
      return { password, method: ib.settings.method || DEFAULT_SS_METHOD, email, level: 0 };
  }
}

export function streamSettings(transport: XrayTransport, path: string, host = '', mode?: string): Record<string, unknown> {
  if (transport === 'ws') return { network: 'ws', wsSettings: { path, ...(host ? { host } : {}) } };
  if (transport === 'grpc') return { network: 'grpc', grpcSettings: { serviceName: path.replace(/^\//, ''), ...(mode === 'multi' ? { multiMode: true } : {}) } };
  if (transport === 'xhttp') return { network: 'xhttp', xhttpSettings: { path, ...(host ? { host } : {}), mode: mode || 'auto' } };
  if (transport === 'raw') return { network: 'raw' };
  return { network: 'httpupgrade', httpupgradeSettings: { path, ...(host ? { host } : {}) } };
}

/** Inbounds that work through an HTTPS reverse proxy that speaks HTTP/1.1 to the panel (Altare HTTPS names). */
/** What is served on the HTTPS name: WS / WS-0RTT / HTTPUpgrade (incl. SS-WS) always; cleartext XHTTP only when the
 *  admin turned "XHTTP on HTTPS name" on. gRPC, REALITY and MTProto stay on direct IP:port. */
export const edgeCapable = (ib: Pick<InboundRow, 'transport' | 'settings'>, xhttp = false) => ib.settings.security !== 'reality' && (ib.transport === 'ws' || ib.transport === 'httpupgrade' || (xhttp && ib.transport === 'xhttp'));

/** Whether the gateway hands this inbound whole TCP connections (with a PROXY v1 header) rather than WS upgrades. */
export const rawPiped = (ib: Pick<InboundRow, 'transport' | 'settings'>) => ib.transport === 'xhttp' || ib.transport === 'raw' || ib.settings.security === 'reality';

export interface ServerConfigInput {
  inbounds: Array<InboundRow & { internalPort: number }>;
  users: AdapterUser[];
  apiPort: number;
  probe: { uuid: string; password: string };
  egress?: Record<string, unknown> | null;
  logLevel?: string;
  reality?: RealityKeys | null;
  /** BASE_PATH: cleartext XHTTP requests reach Xray unmodified, so its path includes the prefix. */
  basePath?: string;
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
    const reality = ib.settings.security === 'reality';
    const directTls = ib.settings.security === 'tls';
    if (reality && !i.reality) continue;
    // TLS terminated by Xray itself: it needs the certificate files the panel wrote to <data>/tls
    if (directTls && (!ib.settings.certFile || !ib.settings.keyFile)) continue;
    const path = ib.transport === 'xhttp' && !reality ? (i.basePath || '') + ib.path : ib.path;
    // sockopt: keep-alive + TFO on the inbound. tcpNoDelay is on by default in Xray; the keep-alive pair and TFO
    // cut a syscall round-trip per connection and keep NAT/firewall state alive between requests (measurable on
    // mobile networks, where the first packet after an idle period is otherwise dropped and re-sent).
    const stream: Record<string, unknown> = {
      ...streamSettings(ib.transport, path),
      sockopt: rawPiped(ib)
        ? { acceptProxyProtocol: true, tcpFastOpen: true, tcpKeepAliveInterval: 30 }
        : { trustedXForwardedFor: ['X-Forwarded-For'], tcpFastOpen: true, tcpNoDelay: true, tcpKeepAliveIdle: 60, tcpKeepAliveInterval: 30 }
    };
    if (reality) {
      const target = ib.settings.target || DEFAULT_REALITY.target;
      stream.security = 'reality';
      // minClientVer explicit: newer Xray substitutes a high floor (26.3.27) for an empty value, which
      // silently refuses Mihomo/sing-box/older Xray clients (they report no/too-old Xray version) by falling
      // back to the borrowed site. "0.0.0" is the value that removes the floor.
      stream.realitySettings = { target, serverNames: [ib.settings.sni || target.split(':')[0]], privateKey: i.reality!.privateKey, shortIds: [i.reality!.shortId], minClientVer: '0.0.0' };
    } else if (directTls) {
      stream.security = 'tls';
      stream.tlsSettings = {
        certificates: [{ certificateFile: ib.settings.certFile, keyFile: ib.settings.keyFile }],
        serverName: ib.settings.tlsSni || undefined,
        alpn: ['h2', 'http/1.1'],
        minVersion: '1.2'
      };
    }
    inbounds.push({ tag: ib.tag, listen: '127.0.0.1', port: ib.internalPort, protocol: ib.protocol, settings, streamSettings: stream });
  }
  const outbounds: Record<string, unknown>[] = [];
  // every outbound gets the same connection tuning: TFO (saves the SYN round-trip on repeat connections) and a
  // keep-alive interval that fits inside common NAT timeouts
  const outSockopt = { tcpFastOpen: true, tcpNoDelay: true, tcpKeepAliveIdle: 60, tcpKeepAliveInterval: 30 };
  if (i.egress) outbounds.push({ ...i.egress, tag: 'egress', streamSettings: { ...(i.egress.streamSettings as object), sockopt: outSockopt } });
  // Xray's freedom outbound already refuses private/loopback destinations reached through a domain name (finalRules
  // default: the connection is blackholed). ARSHIA_EGRESS_ALLOW_PRIVATE=1 lets loopback through: benchmark/test-only
  // (scripts/xhttp-bench.mjs, scripts/real-connectivity.mjs --long). Both loopbacks: freedom resolves the name itself and
  // may pick the IPv6 answer (a name like localtest.me has A 127.0.0.1 and AAAA ::1; dual-stack hosts get ::1 first).
  const allowLoopback = process.env.ARSHIA_EGRESS_ALLOW_PRIVATE === '1';
  outbounds.push(
    {
      protocol: 'freedom',
      tag: 'direct',
      // Keep Xray's default domain strategy (AsIs): Go's dialer resolves the name and falls back between address
      // families (Happy Eyeballs). Do NOT set UseIP here: with a strategy, freedom dials ONE randomly chosen address
      // (ips[dice.Roll(len(ips))]) and never falls back, so a dual-stack name whose IPv6 route is dead fails on every
      // attempt that picks ::1 — 5 retries still fail 1 time in 32 (measured: ~3 % of connections in CI).
      settings: { ...(allowLoopback ? { finalRules: [{ action: 'allow', ip: [...LOOPBACK_CIDRS] }] } : {}) },
      streamSettings: { sockopt: outSockopt }
    },
    { protocol: 'blackhole', tag: 'block' }
  );
  return {
    log: { loglevel: i.logLevel || 'warning', access: 'none' },
    api: { tag: 'api', services: ['StatsService', 'HandlerService'] },
    stats: {},
    policy: {
      levels: {
        '0': {
          statsUserUplink: true,
          statsUserDownlink: true,
          statsUserOnline: true,
          // latency: a handshake may take 4 s (mobile), an idle tunnel is kept 300 s (instead of 5 min default it is
          // explicit), and downlinkOnly 0 closes the downlink as soon as the uplink is done — with the default 5 s
          // the last bytes of a request/response are held back, which is exactly the perceived "lag" on small requests
          handshake: 4,
          connIdle: 300,
          uplinkOnly: 0,
          downlinkOnly: 0
        }
      },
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

export function paramsFor(user: AdapterUser, ib: InboundRow, ep: Endpoint, remark: string, variant: Variant = clientVariants(ib)[0]): XrayParams {
  const reality = ib.settings.security === 'reality';
  const base: XrayParams = {
    protocol: ib.protocol,
    transport: ib.transport,
    address: ep.address,
    port: ep.port,
    uuid: ib.protocol === 'vless' || ib.protocol === 'vmess' ? user.creds.uuid : undefined,
    password: ib.protocol === 'trojan' || ib.protocol === 'shadowsocks' ? user.creds.password : undefined,
    method: ib.protocol === 'shadowsocks' ? ib.settings.method || DEFAULT_SS_METHOD : undefined,
    path: ib.transport === 'grpc' || reality ? ib.path : (ep.pathPrefix || '') + ib.path,
    host: ep.hostHeader || (ep.tls ? ep.sni || ep.address : ''),
    tls: ep.tls,
    sni: ep.tls ? ep.sni || ep.hostHeader || ep.address : '',
    fingerprint: ep.fingerprint || 'chrome',
    remark,
    variant: variant.label,
    ...(variant.mode ? { mode: variant.mode } : {})
  };
  if (ib.transport === 'ws' && variant.mode === 'ed') base.path += `?ed=${EARLY_DATA}`;
  if (reality) {
    // REALITY replaces TLS: the panel port must receive the raw ClientHello, so an HTTPS front (ep.tls) does not apply.
    Object.assign(base, { tls: false, host: '', security: 'reality', sni: ib.settings.sni || (ib.settings.target || DEFAULT_REALITY.target).split(':')[0], pbk: ib.settings.realityPublicKey, sid: ib.settings.realityShortId, fingerprint: ep.fingerprint || 'chrome' });
    if (ib.transport === 'raw') base.flow = 'xtls-rprx-vision';
  } else if (ib.settings.security === 'tls') {
    // a real certificate terminated by Xray: real TLS on the panel port, so the link carries TLS + the certificate's name
    Object.assign(base, { tls: true, security: 'tls', host: '', sni: ib.settings.tlsSni || ep.address, fingerprint: ep.fingerprint || 'chrome' });
    if (base.path) base.path = ib.path;
    if (ib.transport === 'raw' && ib.protocol === 'vless') base.flow = 'xtls-rprx-vision';
  }
  return base;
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
    const grpc = p.transport === 'grpc';
    const obj: Record<string, string | undefined> = {
      v: '2', ps: p.remark, add: p.address, port: String(p.port), id: p.uuid, aid: '0', scy: 'auto', net: p.transport,
      // `type` is the shared v2rayN field: gRPC mode, XHTTP mode, else the header type. A separate `mode`
      // field is nonstandard — parsers ignore it and fall back to auto, losing packet-up on the HTTPS edge.
      type: grpc || p.transport === 'xhttp' ? p.mode || (grpc ? 'gun' : 'auto') : 'none', host: p.host, path: grpc ? p.path.replace(/^\//, '') : p.path, tls: p.tls ? 'tls' : '', sni: p.sni, fp: p.tls ? p.fingerprint : ''
    };
    if (p.tls && !grpc) obj.alpn = tlsAlpn(p);
    return `vmess://${b64(JSON.stringify(obj))}`;
  }
  if (p.protocol === 'shadowsocks') {
    // mux=0: the plugin defaults to mux=1 (smux), which the Xray SS-WS inbound does not demultiplex.
    const opts = ['v2ray-plugin', 'mode=websocket', 'mux=0', `path=${p.path}`, ...(p.host ? [`host=${p.host}`] : []), ...(p.tls ? ['tls'] : [])].join(';');
    // SIP002: only the userinfo is base64url; host, port, plugin and the tag stay in the clear,
    // which is what v2rayN/v2rayNG/Hiddify/sing-box/Clash parse. Encoding the whole authority (the
    // old form here) left every client without a host or port.
    return `ss://${b64url(`${p.method}:${p.password}`)}@${host}:${p.port}/?plugin=${enc(opts)}#${enc(p.remark)}`;
  }
  const q = new URLSearchParams();
  if (p.protocol === 'vless') q.set('encryption', 'none');
  if (p.flow) q.set('flow', p.flow);
  q.set('type', p.transport === 'raw' ? 'tcp' : p.transport);
  if (p.transport === 'grpc') {
    q.set('serviceName', p.path.replace(/^\//, ''));
    q.set('mode', p.mode || 'gun');
  } else if (p.transport === 'raw') {
    q.set('headerType', 'none');
  } else {
    q.set('path', p.path);
    if (p.host) q.set('host', p.host);
    if (p.transport === 'xhttp') q.set('mode', p.mode || 'auto');
  }
  if (p.security === 'reality') {
    q.set('security', 'reality');
    q.set('sni', p.sni);
    q.set('fp', p.fingerprint);
    q.set('pbk', p.pbk!);
    q.set('sid', p.sid!);
    q.set('spx', '/');
  } else {
    q.set('security', p.tls ? 'tls' : 'none');
    if (p.tls) {
      q.set('sni', p.sni);
      q.set('fp', p.fingerprint);
      if (p.transport !== 'grpc') q.set('alpn', tlsAlpn(p));
    }
  }
  const cred = p.protocol === 'vless' ? p.uuid! : enc(p.password!);
  return `${p.protocol}://${cred}@${host}:${p.port}?${q.toString()}#${enc(p.remark)}`;
}

/** Parses a share link produced by this panel (or a compatible one) back to parameters. */
export function parseShareLink(link: string): XrayParams {
  const s = link.trim();
  if (s.startsWith('vmess://')) {
    const o = JSON.parse(Buffer.from(s.slice(8), 'base64').toString('utf8'));
    const net = (XRAY_TRANSPORTS as readonly string[]).includes(o.net) && o.net !== 'raw' ? (o.net as XrayTransport) : null;
    if (!net) throw new Error(`unsupported vmess transport: ${o.net}`);
    return {
      protocol: 'vmess', transport: net, address: o.add, port: Number(o.port), uuid: o.id, path: net === 'grpc' ? '/' + (o.path || '') : o.path || '/', host: o.host || '',
      tls: o.tls === 'tls', sni: o.sni || '', fingerprint: o.fp || 'chrome', remark: o.ps || '', ...(o.alpn ? { alpn: String(o.alpn) } : {}),
      // XHTTP mode rides in `type` (v2rayN convention); accept the legacy nonstandard `mode` field too so
      // links this panel issued before the fix still round-trip. A header type ("none") is not a mode.
      ...(net === 'grpc' ? { mode: o.type === 'multi' ? 'multi' : 'gun' } : net === 'xhttp' ? { mode: (XHTTP_MODES as readonly string[]).includes(o.type) || o.type === 'auto' ? o.type : o.mode || 'auto' } : {})
    };
  }
  const u = new URL(s);
  const proto = u.protocol.replace(':', '');
  const address = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port);
  const remark = decodeURIComponent(u.hash.replace(/^#/, ''));
  if (proto === 'ss') {
    const userinfo = decodeURIComponent(u.username);
    const decoded = userinfo.includes(':') ? userinfo : Buffer.from(userinfo, 'base64url').toString('utf8');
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
  const q = u.searchParams;
  const type = q.get('type') || 'tcp';
  const transport: XrayTransport | null = type === 'tcp' || type === 'raw' ? 'raw' : (XRAY_TRANSPORTS as readonly string[]).includes(type) ? (type as XrayTransport) : null;
  if (!transport) throw new Error(`unsupported transport: ${type}`);
  const security = q.get('security') || 'none';
  const reality = security === 'reality';
  const out: XrayParams = {
    protocol: proto, transport, address, port,
    uuid: proto === 'vless' ? decodeURIComponent(u.username) : undefined,
    password: proto === 'trojan' ? decodeURIComponent(u.username) : undefined,
    path: transport === 'grpc' ? '/' + (q.get('serviceName') || '') : q.get('path') || '/', host: q.get('host') || '', tls: security === 'tls',
    sni: q.get('sni') || '', fingerprint: q.get('fp') || 'chrome', remark
  };
  if (q.get('flow')) out.flow = q.get('flow')!;
  if (q.get('alpn')) out.alpn = q.get('alpn')!;
  if (transport === 'grpc') out.mode = q.get('mode') === 'multi' ? 'multi' : 'gun';
  if (transport === 'xhttp') out.mode = q.get('mode') || 'auto';
  if (reality) Object.assign(out, { security: 'reality', pbk: q.get('pbk') || '', sid: q.get('sid') || '' });
  else if (out.tls) out.security = 'tls';
  if (transport === 'raw' && !reality && security !== 'tls') throw new Error('plain TCP without TLS/REALITY is not offered by this panel');
  return out;
}

/** Xray outbound object for the given parameters. */
/**
 * WS 0-RTT travels as `?ed=N` inside the share-link path (the v2rayN convention). Xray's own client does not read
 * a query out of `wsSettings.path`: it needs the clean path plus `maxEarlyData` and `earlyDataHeaderName`, so the
 * query has to be lifted out here — leaving it in the path meant the JSON subscription and the panel's own
 * connectivity test connected without early data (and sent `?ed=2048` as a literal request query).
 */
export function splitEarlyData(path: string): { path: string; ed: number } {
  const i = path.indexOf('?');
  if (i < 0) return { path, ed: 0 };
  const q = new URLSearchParams(path.slice(i + 1));
  const ed = Number(q.get('ed') || 0);
  return { path: path.slice(0, i), ed: Number.isFinite(ed) && ed > 0 ? ed : 0 };
}

export interface FragmentSettings { packets: string; length: string; interval: string }

export function outboundFromParams(p: XrayParams, tag = 'proxy', opts: { fragment?: FragmentSettings | null } = {}): Record<string, unknown> {
  const early = p.transport === 'ws' ? splitEarlyData(p.path) : null;
  const stream: Record<string, unknown> = { ...streamSettings(p.transport, early ? early.path : p.path, p.host, p.mode), security: p.security === 'reality' ? 'reality' : p.tls ? 'tls' : 'none' };
  if (early?.ed) {
    (stream.wsSettings as Record<string, unknown>).maxEarlyData = early.ed;
    (stream.wsSettings as Record<string, unknown>).earlyDataHeaderName = 'Sec-WebSocket-Protocol';
  }
  // REALITY client key: `password` is the current field name (the old `publicKey` is only a legacy alias).
  if (p.security === 'reality') stream.realitySettings = { serverName: p.sni, fingerprint: p.fingerprint || 'chrome', password: p.pbk, shortId: p.sid, spiderX: '/' };
  else if (p.tls) stream.tlsSettings = { serverName: p.sni || p.host || p.address, fingerprint: p.fingerprint || 'chrome', alpn: (p.alpn || (p.transport === 'grpc' ? 'h2,http/1.1' : tlsAlpn(p))).split(',') };
  // Current Xray fragment form: a finalmask TCP layer on the proxy outbound itself, applied after
  // TLS/REALITY processing. The old freedom-outbound fragment + sockopt.dialerProxy form is deprecated
  // in Xray 26.11.9 and broke REALITY-Vision traffic in CI #124 (client started, HTTP failed), while the
  // same config without fragment passed. Older cores that do not know finalmask ignore the unknown
  // streamSettings key and still connect (just unfragmented), so this degrades instead of failing.
  if (opts.fragment) stream.finalmask = { tcp: [{ type: 'fragment', settings: { packets: opts.fragment.packets, lengths: [opts.fragment.length], delays: [opts.fragment.interval] } }] };
  // Flat outbound settings (current Xray): address/port/credentials sit directly in `settings`. The nested
  // vnext[]/servers[] form is rejected by current cores ("settings.vnext has been removed").
  let settings: Record<string, unknown>;
  if (p.protocol === 'vless') settings = { address: p.address, port: p.port, id: p.uuid, encryption: 'none', ...(p.flow ? { flow: p.flow } : {}) };
  else if (p.protocol === 'vmess') settings = { address: p.address, port: p.port, id: p.uuid, alterId: 0, security: 'auto' };
  else if (p.protocol === 'trojan') settings = { address: p.address, port: p.port, password: p.password };
  else settings = { address: p.address, port: p.port, method: p.method, password: p.password };
  return { tag, protocol: p.protocol, settings, streamSettings: stream };
}

/** TLS fragmenting only applies when the first packet is a TLS ClientHello on a single connection (TLS / REALITY-Vision; XHTTP's own dialer does not pass through it — verified failing, so not offered). */
export const fragmentable = (p: XrayParams) => (p.tls && p.transport !== 'xhttp') || (p.security === 'reality' && p.transport === 'raw');

/** Complete Xray client config (v2rayN / Streisand "custom config", also used by the real connection tests). */
export function xrayClientConfig(list: XrayParams[], opts: { socksPort?: number; httpPort?: number; fragment?: FragmentSettings | null } = {}): Record<string, unknown> {
  const outbounds: Record<string, unknown>[] = list.map((p, i) => outboundFromParams(p, i === 0 ? 'proxy' : `proxy-${i}`, { fragment: opts.fragment && fragmentable(p) ? opts.fragment : null }));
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
  return { protocol: p.protocol, transport: p.transport, variant: p.variant, inboundTag, remark: p.remark, link: shareLink(p), endpoint: ep, params: p as unknown as Record<string, any> };
}
