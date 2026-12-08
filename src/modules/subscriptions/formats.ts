import type { ConfigEntry } from '../../adapters/types.js';
import type { XrayParams } from '../../adapters/xray/config.js';
import { xrayClientConfig } from '../../adapters/xray/config.js';
import { singboxProfile } from '../../adapters/singbox/format.js';

export const FORMATS = ['base64', 'plain', 'clash', 'singbox', 'xray', 'fragment', 'html', 'json'] as const;
export type SubFormat = (typeof FORMATS)[number];

/** Picks an output format from ?format= or the client's User-Agent (smart subscription). */
export function detectFormat(ua: string, accept: string, explicit?: string): SubFormat {
  const f = (explicit || '').toLowerCase();
  if (f === 'sing-box') return 'singbox';
  if (f === 'text' || f === 'links') return 'plain';
  if ((FORMATS as readonly string[]).includes(f)) return f as SubFormat;
  const u = ua.toLowerCase();
  if (/clash|mihomo|flclash|stash|nyanpasu/.test(u)) return 'clash';
  if (/sing-box|sfa\/|sfi\/|sfm\/|sft\//.test(u)) return 'singbox';
  if (/v2rayn|v2rayng|hiddify|shadowrocket|streisand|nekobox|nekoray|v2box|foxray|karing|happ|quantumult|surge|loon/.test(u)) return 'base64';
  if (/mozilla|chrome|safari|edg\//.test(u) && accept.includes('text/html')) return 'html';
  return 'base64';
}

const yq = (s: string | number | boolean) => (typeof s === 'string' ? JSON.stringify(s) : String(s));

/** Clash Meta (mihomo) form: no XHTTP and no gRPC "multi" mode there, so those configs are left out of Clash profiles. */
export function clashSupports(e: Pick<ConfigEntry, 'protocol' | 'params'>): boolean {
  if (e.protocol === 'mtproto') return false;
  const p = e.params as XrayParams;
  return p.transport !== 'xhttp' && !(p.transport === 'grpc' && p.mode === 'multi');
}

function clashProxy(e: ConfigEntry, name: string): string | null {
  if (!clashSupports(e)) return null;
  const p = e.params as XrayParams;
  const L: string[] = [`  - name: ${yq(name)}`, `    server: ${yq(p.address)}`, `    port: ${p.port}`, '    udp: true'];
  if (p.protocol === 'shadowsocks') {
    L.push('    type: ss', `    cipher: ${yq(p.method!)}`, `    password: ${yq(p.password!)}`, '    plugin: v2ray-plugin', '    plugin-opts:', '      mode: websocket', `      path: ${yq(p.path)}`);
    if (p.host) L.push(`      host: ${yq(p.host)}`);
    if (p.tls) L.push('      tls: true');
    return L.join('\n');
  }
  if (p.protocol === 'vless') L.push('    type: vless', `    uuid: ${yq(p.uuid!)}`);
  else if (p.protocol === 'vmess') L.push('    type: vmess', `    uuid: ${yq(p.uuid!)}`, '    alterId: 0', `    cipher: ${p.tls ? 'aes-128-gcm' : 'auto'}`);
  else L.push('    type: trojan', `    password: ${yq(p.password!)}`);
  if (p.security === 'reality') {
    L.push('    network: tcp', '    tls: true', `    servername: ${yq(p.sni)}`, `    client-fingerprint: ${yq(p.fingerprint)}`, '    reality-opts:', `      public-key: ${yq(p.pbk!)}`, `      short-id: ${yq(p.sid!)}`);
    if (p.flow) L.push(`    flow: ${p.flow}`);
    return L.join('\n');
  }
  L.push(`    network: ${p.transport === 'grpc' ? 'grpc' : 'ws'}`, `    tls: ${p.tls}`);
  if (p.tls) L.push(`    servername: ${yq(p.sni)}`, `    sni: ${yq(p.sni)}`, `    client-fingerprint: ${yq(p.fingerprint)}`);
  if (p.tls && p.transport !== 'grpc') L.push('    alpn:', '      - http/1.1');
  if (p.protocol === 'trojan' && !p.tls) L.push('    skip-cert-verify: false');
  if (p.transport === 'grpc') {
    L.push('    grpc-opts:', `      grpc-service-name: ${yq(p.path.replace(/^\//, ''))}`);
    return L.join('\n');
  }
  const [wsPath, wsQuery] = p.path.split('?');
  const ed = Number(new URLSearchParams(wsQuery || '').get('ed') || 0);
  L.push('    ws-opts:', `      path: ${yq(wsPath)}`);
  if (p.host) L.push('      headers:', `        Host: ${yq(p.host)}`);
  if (ed) L.push(`      max-early-data: ${ed}`, '      early-data-header-name: Sec-WebSocket-Protocol');
  if (p.transport === 'httpupgrade') L.push('      v2ray-http-upgrade: true');
  return L.join('\n');
}

/** Clash Meta (mihomo / FlClash / Clash Verge) profile with a latency-based "Fastest" group. */
export function clashProfile(entries: ConfigEntry[]): string {
  const names: string[] = [];
  const blocks: string[] = [];
  const used = new Set<string>();
  for (const e of entries) {
    let n = e.remark;
    for (let i = 2; used.has(n); i++) n = `${e.remark} ${i}`;
    const b = clashProxy(e, n);
    if (b) {
      used.add(n);
      names.push(n);
      blocks.push(b);
    }
  }
  const list = (arr: string[]) => (arr.length ? arr.map((n) => `      - ${yq(n)}`).join('\n') : '      - DIRECT');
  return [
    'mixed-port: 7890',
    'allow-lan: false',
    'mode: rule',
    'log-level: warning',
    'ipv6: true',
    'proxies:',
    blocks.join('\n') || '  []',
    'proxy-groups:',
    '  - name: "Proxy"',
    '    type: select',
    '    proxies:',
    list(['Fastest', ...names]),
    '  - name: "Fastest"',
    '    type: url-test',
    '    url: "https://www.gstatic.com/generate_204"',
    '    interval: 300',
    '    tolerance: 100',
    '    proxies:',
    list(names),
    'rules:',
    '  - GEOIP,PRIVATE,DIRECT,no-resolve',
    '  - MATCH,Proxy',
    ''
  ].join('\n');
}

export function render(format: SubFormat, entries: ConfigEntry[], opts: { fragment: { packets: string; length: string; interval: string }; single?: boolean }): { body: string; type: string; ext: string } {
  const links = entries.map((e) => e.link);
  switch (format) {
    case 'plain':
      return { body: links.join('\n') + '\n', type: 'text/plain; charset=utf-8', ext: 'txt' };
    case 'clash':
      return { body: clashProfile(entries), type: 'text/yaml; charset=utf-8', ext: 'yaml' };
    case 'singbox':
      return { body: JSON.stringify(singboxProfile(entries), null, 2), type: 'application/json; charset=utf-8', ext: 'json' };
    case 'xray':
    case 'fragment': {
      const xs = entries.filter((e) => e.protocol !== 'mtproto').map((e) => e.params as XrayParams);
      // v2rayN / Streisand accept an array of complete configs ("custom config" subscription)
      const arr = xs.map((p) => xrayClientConfig([p], { fragment: format === 'fragment' ? opts.fragment : null }));
      return { body: JSON.stringify(opts.single ? arr[0] ?? {} : arr, null, 2), type: 'application/json; charset=utf-8', ext: 'json' };
    }
    default:
      return { body: Buffer.from(links.join('\n'), 'utf8').toString('base64'), type: 'text/plain; charset=utf-8', ext: 'txt' };
  }
}
