import type { ConfigEntry } from '../../adapters/types.js';
import type { XrayParams } from '../../adapters/xray/config.js';
import { xrayClientConfig } from '../../adapters/xray/config.js';
import { singboxProfile, singboxSupports } from '../../adapters/singbox/format.js';

export const FORMATS = ['base64', 'plain', 'clash', 'singbox', 'xray', 'fragment', 'html', 'json'] as const;
export type SubFormat = (typeof FORMATS)[number];

/** Client apps the subscription is tailored for (by User-Agent). `unknown` gets the full list. */
export const CLIENTS = ['hiddify', 'nekobox', 'clash', 'singbox', 'v2rayng', 'v2rayn', 'v2raytun', 'v2box', 'streisand', 'happ', 'shadowrocket', 'browser', 'unknown'] as const;
export type SubClient = (typeof CLIENTS)[number];

/** Recognises the client app from its User-Agent. Order matters: Hiddify ("… like ClashMeta v2ray sing-box") and
 *  NekoBox ("… Prefer ClashMeta Format") mention other cores, and "v2rayNG" contains "v2rayN". */
export function detectClient(ua: string): SubClient {
  const u = ua.toLowerCase();
  if (/hiddify/.test(u)) return 'hiddify';
  if (/nekobox|nekoray/.test(u)) return 'nekobox';
  if (/clash|mihomo|flclash|stash|nyanpasu/.test(u)) return 'clash';
  if (/sing-box|singbox|sfa\/|sfi\/|sfm\/|sft\//.test(u)) return 'singbox';
  if (/v2rayng/.test(u)) return 'v2rayng';
  if (/v2raytun/.test(u)) return 'v2raytun';
  if (/v2box/.test(u)) return 'v2box';
  if (/v2rayn/.test(u)) return 'v2rayn';
  if (/streisand/.test(u)) return 'streisand';
  if (/(^|[^a-z])happ\b/.test(u)) return 'happ';
  if (/shadowrocket/.test(u)) return 'shadowrocket';
  if (/mozilla|chrome|safari|edg\//.test(u)) return 'browser';
  return 'unknown';
}

/** The format an explicit ?format= asks for, or null when absent/unrecognised (then the User-Agent decides).
 *  An explicit format is honoured as-is: the route must not then UA-tailor the config list away. */
export function explicitFormat(explicit?: string): SubFormat | null {
  const f = (explicit || '').toLowerCase();
  if (f === 'sing-box') return 'singbox';
  if (f === 'text' || f === 'links') return 'plain';
  if ((FORMATS as readonly string[]).includes(f)) return f as SubFormat;
  return null;
}

/** Picks an output format from ?format= or the client's User-Agent (smart subscription). */
export function detectFormat(ua: string, accept: string, explicit?: string): SubFormat {
  const asked = explicitFormat(explicit);
  if (asked) return asked;
  const c = detectClient(ua);
  if (c === 'clash' || c === 'nekobox') return 'clash';
  if (c === 'singbox') return 'singbox';
  if (c === 'browser' && accept.includes('text/html')) return 'html';
  return 'base64';
}

/** Whether a client app can import and run this config (Amyrax-style tailoring: no profile-import errors).
 *  - Xray-core apps (v2rayNG, v2rayN, v2RayTun, V2Box, Streisand, Happ): every Xray config incl. XHTTP, gRPC-multi and REALITY;
 *    not Shadowsocks-over-WS (needs the SIP003 v2ray-plugin, which these apps do not run).
 *  - sing-box-core apps (Hiddify, NekoBox, sing-box) and Clash Meta / mihomo, Shadowrocket: no XHTTP, no gRPC-multi.
 *  - MTProto (tg://) is only for Telegram: never in an app subscription (it stays on the page and in the full list). */
/** MTProto (tg://) and Sudoku (its own sudoku:// scheme) are not Xray configs: no Xray, Clash or
 *  sing-box profile can carry them, and the core that speaks them is not xray. */
export const isXrayConfig = (e: Pick<ConfigEntry, 'protocol'>): boolean => e.protocol !== 'mtproto' && e.protocol !== 'sudoku';

export function clientSupports(client: SubClient, e: Pick<ConfigEntry, 'protocol' | 'params'> & { link?: string }): boolean {
  if (client === 'unknown' || client === 'browser') return true;
  if (e.protocol === 'mtproto') return false;
  // Sudoku has a native mihomo type; no other client family can read it.
  if (e.protocol === 'sudoku') return client === 'clash' ? clashSupports(e) : false;
  const p = e.params as XrayParams;
  switch (client) {
    case 'v2rayng':
    case 'v2rayn':
    case 'v2raytun':
    case 'v2box':
    case 'streisand':
    case 'happ':
      return p.protocol !== 'shadowsocks';
    case 'clash':
      return clashSupports(e);
    case 'singbox':
      return singboxSupports(e);
    default: // hiddify, nekobox, shadowrocket
      return p.transport !== 'xhttp' && !(p.transport === 'grpc' && p.mode === 'multi');
  }
}

/** The configs a client app gets; unknown clients and browsers get the full list. */
export function tailorFor(client: SubClient, entries: ConfigEntry[]): ConfigEntry[] {
  return entries.filter((e) => clientSupports(client, e));
}

const yq = (s: string | number | boolean) => (typeof s === 'string' ? JSON.stringify(s) : String(s));

/** Clash Meta (mihomo) form: no XHTTP and no gRPC "multi" mode there, so those configs are left out of Clash profiles. */
export function clashSupports(e: Pick<ConfigEntry, 'protocol' | 'params'> & { link?: string }): boolean {
  // Mihomo (Clash.Meta) has a native `type: sudoku`; it needs the link to carry the client key.
  if (e.protocol === 'sudoku') return !!e.link && parseSudokuLink(e.link) !== null;
  if (e.protocol === 'mtproto') return false;
  const p = e.params as XrayParams;
  if (p.transport === 'xhttp' || (p.transport === 'grpc' && p.mode === 'multi')) return false;
  // Mihomo's Trojan always wraps TLS (a tls:false Trojan entry still dials TLS and dies against a cleartext
  // inbound), and its Trojan has no HTTPUpgrade transport — both forms are dead entries, so leave them out.
  if (p.protocol === 'trojan' && p.security !== 'reality' && (!p.tls || p.transport === 'httpupgrade')) return false;
  return true;
}

/** Sudoku link payload from the core: h host, p port, k client key, a ascii mode, e aead, x packed downlink, hd/hm/ht/hh/hy/hx httpmask. */
export function parseSudokuLink(link: string): Record<string, any> | null {
  if (!link || !link.startsWith('sudoku://')) return null;
  try {
    const p = JSON.parse(Buffer.from(link.slice('sudoku://'.length), 'base64url').toString('utf8'));
    if (!p || !p.h || !p.p || !p.k) return null;
    return p;
  } catch {
    return null;
  }
}

/** One Sudoku proxy in mihomo's own schema (not disguised as another protocol). */
function clashSudoku(e: ConfigEntry, name: string): string | null {
  const p = parseSudokuLink(e.link);
  if (!p) return null;
  const ascii = String(p.a || 'entropy');
  const tableType = ascii === 'ascii' ? 'prefer_ascii' : ascii === 'entropy' ? 'prefer_entropy' : ascii;
  return [
    `  - name: ${yq(name)}`,
    '    type: sudoku',
    `    server: ${yq(p.h)}`,
    `    port: ${Number(p.p)}`,
    `    key: ${yq(p.k)}`,
    `    aead-method: ${yq(p.e || 'chacha20-poly1305')}`,
    // the core writes 5/15 for every server it manages; the client must match it
    '    padding-min: 5',
    '    padding-max: 15',
    `    table-type: ${yq(tableType)}`,
    '    httpmask:',
    `      disable: ${p.hd === true}`,
    `      mode: ${yq(p.hm || 'legacy')}`,
    `      tls: ${p.ht === true}`,
    `      host: ${yq(p.hh || '')}`,
    `      path-root: ${yq(p.hy || '')}`,
    `      multiplex: ${yq(p.hx || 'off')}`,
    `    enable-pure-downlink: ${p.x !== true}`
  ].join('\n');
}

function clashProxy(e: ConfigEntry, name: string): string | null {
  if (!clashSupports(e)) return null;
  if (e.protocol === 'sudoku') return clashSudoku(e, name);
  const p = e.params as XrayParams;
  // SS-over-WS carries no UDP (the server inbound is tcp-only), so it must not advertise udp; the rest can.
  const L: string[] = [`  - name: ${yq(name)}`, `    server: ${yq(p.address)}`, `    port: ${p.port}`, `    udp: ${p.protocol !== 'shadowsocks'}`];
  if (p.protocol === 'shadowsocks') {
    // mux: false — v2ray-plugin mux (smux) is not demultiplexed by the Xray SS-WS inbound; a muxed client hangs.
    L.push('    type: ss', `    cipher: ${yq(p.method!)}`, `    password: ${yq(p.password!)}`, '    plugin: v2ray-plugin', '    plugin-opts:', '      mode: websocket', `      path: ${yq(p.path)}`, '      mux: false');
    if (p.host) L.push(`      host: ${yq(p.host)}`);
    if (p.tls) L.push('      tls: true');
    return L.join('\n');
  }
  if (p.protocol === 'vless') L.push('    type: vless', `    uuid: ${yq(p.uuid!)}`);
  else if (p.protocol === 'vmess') L.push('    type: vmess', `    uuid: ${yq(p.uuid!)}`, '    alterId: 0', `    cipher: ${p.tls ? 'aes-128-gcm' : 'auto'}`);
  else L.push('    type: trojan', `    password: ${yq(p.password!)}`);
  if (p.security === 'reality') {
    // support-x25519mlkem768: current Xray REALITY servers require the MLKEM key share; Mihomo strips it
    // unless this flag is set, and the handshake then times out / falls back to the borrowed site.
    L.push('    network: tcp', '    tls: true', `    servername: ${yq(p.sni)}`, `    client-fingerprint: ${yq(p.fingerprint)}`, '    reality-opts:', `      public-key: ${yq(p.pbk!)}`, `      short-id: ${yq(p.sid!)}`, '      support-x25519mlkem768: true');
    if (p.flow) L.push(`    flow: ${p.flow}`);
    return L.join('\n');
  }
  // raw TCP is `network: tcp` in mihomo; only ws / httpupgrade use the ws family. Emitting `network: ws` for a
  // raw inbound (VLESS + TLS on the panel's own certificate) produced a Clash profile that could never connect.
  L.push(`    network: ${p.transport === 'raw' ? 'tcp' : p.transport === 'grpc' ? 'grpc' : 'ws'}`, `    tls: ${p.tls}`);
  if (p.tls) L.push(`    servername: ${yq(p.sni)}`, `    sni: ${yq(p.sni)}`, `    client-fingerprint: ${yq(p.fingerprint)}`);
  if (p.tls && p.transport !== 'grpc') L.push('    alpn:', '      - http/1.1');
  if (p.flow) L.push(`    flow: ${p.flow}`);
  if (p.transport === 'raw') return L.join('\n');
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
      const xs = entries.filter(isXrayConfig).map((e) => e.params as XrayParams);
      // v2rayN / Streisand accept an array of complete configs ("custom config" subscription)
      const arr = xs.map((p) => xrayClientConfig([p], { fragment: format === 'fragment' ? opts.fragment : null }));
      return { body: JSON.stringify(opts.single ? arr[0] ?? {} : arr, null, 2), type: 'application/json; charset=utf-8', ext: 'json' };
    }
    default:
      return { body: Buffer.from(links.join('\n'), 'utf8').toString('base64'), type: 'text/plain; charset=utf-8', ext: 'txt' };
  }
}
