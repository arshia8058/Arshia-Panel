import type { ConfigEntry } from '../types.js';
import type { XrayParams } from '../xray/config.js';

/** Whether sing-box can express this config: sing-box has no XHTTP transport and no gRPC "multi" mode. */
export function singboxSupports(e: Pick<ConfigEntry, 'protocol' | 'params'>): boolean {
  if (e.protocol === 'mtproto') return false;
  // The stable sing-box schema has no Sudoku outbound. The panel must not turn Sudoku into Trojan or another type.
  if (e.protocol === 'sudoku') return false;
  const p = e.params as XrayParams;
  return p.transport !== 'xhttp' && !(p.transport === 'grpc' && p.mode === 'multi');
}

/** sing-box outbound for one Xray-family config (sing-box ≥ 1.11 schema). MTProto / XHTTP / gRPC-multi have no sing-box form. */
export function singboxOutbound(e: ConfigEntry, tag: string): Record<string, unknown> | null {
  if (!singboxSupports(e)) return null;
  const p = e.params as XrayParams;
  const utls = { enabled: true, fingerprint: p.fingerprint || 'chrome' };
  const tls =
    p.security === 'reality'
      ? { tls: { enabled: true, server_name: p.sni, utls, reality: { enabled: true, public_key: p.pbk, short_id: p.sid } } }
      : p.tls
        ? { tls: { enabled: true, server_name: p.sni || p.host || p.address, utls, ...(p.transport === 'grpc' ? {} : { alpn: ['http/1.1'] }) } }
        : {};
  if (p.protocol === 'shadowsocks') {
    const opts = ['mode=websocket', `path=${p.path}`, ...(p.host ? [`host=${p.host}`] : []), ...(p.tls ? ['tls'] : [])].join(';');
    return { type: 'shadowsocks', tag, server: p.address, server_port: p.port, method: p.method, password: p.password, plugin: 'v2ray-plugin', plugin_opts: opts };
  }
  const transport =
    p.transport === 'ws'
      ? (() => {
          const [path, q] = p.path.split('?');
          const ed = Number(new URLSearchParams(q || '').get('ed') || 0);
          return { type: 'ws', path, ...(p.host ? { headers: { Host: p.host } } : {}), ...(ed ? { max_early_data: ed, early_data_header_name: 'Sec-WebSocket-Protocol' } : {}) };
        })()
      : p.transport === 'grpc'
        ? { type: 'grpc', service_name: p.path.replace(/^\//, '') }
        : p.transport === 'raw'
          ? null
          : { type: 'httpupgrade', path: p.path, ...(p.host ? { host: p.host } : {}) };
  const base = { tag, server: p.address, server_port: p.port, ...(transport ? { transport } : {}), ...tls };
  if (p.protocol === 'vless') return { type: 'vless', ...base, uuid: p.uuid, ...(p.flow ? { flow: p.flow } : {}) };
  // sing-box resolves VMess "auto" to no body encryption when TLS is on, which Xray's VMess inbound rejects (verified
  // through the HTTPS edge); an explicit AEAD cipher works with every Xray version.
  if (p.protocol === 'vmess') return { type: 'vmess', ...base, uuid: p.uuid, security: p.tls ? 'aes-128-gcm' : 'auto', alter_id: 0 };
  return { type: 'trojan', ...base, password: p.password };
}

/** Full sing-box client profile with "Auto Select" (urltest) and a manual selector. */
export function singboxProfile(entries: ConfigEntry[]): Record<string, unknown> {
  const outs: Record<string, unknown>[] = [];
  const used = new Set<string>();
  for (const e of entries) {
    let tag = e.remark;
    for (let i = 2; used.has(tag); i++) tag = `${e.remark} ${i}`;
    const o = singboxOutbound(e, tag);
    if (o) {
      used.add(tag);
      outs.push(o);
    }
  }
  const tags = outs.map((o) => o.tag as string);
  return {
    log: { level: 'warn' },
    dns: { servers: [{ tag: 'remote', type: 'tls', server: '1.1.1.1', detour: 'Select' }, { tag: 'local', type: 'local' }], final: 'remote' },
    inbounds: [
      { type: 'tun', tag: 'tun-in', address: ['172.19.0.1/30', 'fdfe:dcba:9876::1/126'], auto_route: true, strict_route: true },
      { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 }
    ],
    outbounds: [
      { type: 'selector', tag: 'Select', outbounds: ['Auto Select', ...tags], default: 'Auto Select' },
      { type: 'urltest', tag: 'Auto Select', outbounds: tags.length ? tags : ['direct'], url: 'https://www.gstatic.com/generate_204', interval: '5m', tolerance: 100 },
      ...outs,
      { type: 'direct', tag: 'direct' }
    ],
    route: { rules: [{ action: 'sniff' }, { protocol: 'dns', action: 'hijack-dns' }, { ip_is_private: true, outbound: 'direct' }], final: 'Select', auto_detect_interface: true, default_domain_resolver: 'local' }
  };
}
