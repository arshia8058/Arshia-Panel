import type { ConfigEntry } from '../types.js';
import type { XrayParams } from '../xray/config.js';

/** sing-box outbound for one Xray-family config (sing-box ≥ 1.11 schema). MTProto is not a sing-box protocol. */
export function singboxOutbound(e: ConfigEntry, tag: string): Record<string, unknown> | null {
  if (e.protocol === 'mtproto') return null;
  const p = e.params as XrayParams;
  const tls = p.tls ? { tls: { enabled: true, server_name: p.sni || p.host || p.address, utls: { enabled: true, fingerprint: p.fingerprint || 'chrome' } } } : {};
  if (p.protocol === 'shadowsocks') {
    const opts = ['mode=websocket', `path=${p.path}`, ...(p.host ? [`host=${p.host}`] : []), ...(p.tls ? ['tls'] : [])].join(';');
    return { type: 'shadowsocks', tag, server: p.address, server_port: p.port, method: p.method, password: p.password, plugin: 'v2ray-plugin', plugin_opts: opts };
  }
  const transport =
    p.transport === 'ws'
      ? { type: 'ws', path: p.path, ...(p.host ? { headers: { Host: p.host } } : {}) }
      : { type: 'httpupgrade', path: p.path, ...(p.host ? { host: p.host } : {}) };
  const base = { tag, server: p.address, server_port: p.port, transport, ...tls };
  if (p.protocol === 'vless') return { type: 'vless', ...base, uuid: p.uuid };
  if (p.protocol === 'vmess') return { type: 'vmess', ...base, uuid: p.uuid, security: 'auto', alter_id: 0 };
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
