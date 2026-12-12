import type { ConfigEntry } from '../../adapters/types.js';
import type { XrayParams } from '../../adapters/xray/config.js';
import { xrayClientConfig } from '../../adapters/xray/config.js';
import { singboxProfile, singboxSupports } from '../../adapters/singbox/format.js';
import { sudokuYamlFromEntries } from '../../adapters/sudoku/yaml.js';

/** `yaml` is the Sudoku YAML profile (mihomo `type: sudoku`), not a conversion of Sudoku into another protocol. */
export const FORMATS = ['base64', 'plain', 'clash', 'singbox', 'xray', 'fragment', 'html', 'json', 'yaml'] as const;
export type SubFormat = (typeof FORMATS)[number];

/** Client apps the subscription is tailored for (by User-Agent). `unknown` gets the full list. */
export const CLIENTS = ['hiddify', 'nekobox', 'clash', 'singbox', 'v2rayng', 'v2rayn', 'streisand', 'happ', 'shadowrocket', 'browser', 'unknown'] as const;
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
  if (/v2rayn/.test(u)) return 'v2rayn';
  if (/streisand/.test(u)) return 'streisand';
  if (/(^|[^a-z])happ\b/.test(u)) return 'happ';
  if (/shadowrocket/.test(u)) return 'shadowrocket';
  if (/mozilla|chrome|safari|edg\//.test(u)) return 'browser';
  return 'unknown';
}

/** Picks an output format from ?format= or the client's User-Agent (smart subscription). */
export function detectFormat(ua: string, accept: string, explicit?: string): SubFormat {
  const f = (explicit || '').toLowerCase();
  if (f === 'sing-box') return 'singbox';
  if (f === 'sudoku-yaml' || f === 'mihomo') return 'yaml';
  if (f === 'text' || f === 'links') return 'plain';
  if ((FORMATS as readonly string[]).includes(f)) return f as SubFormat;
  const c = detectClient(ua);
  if (c === 'clash' || c === 'nekobox') return 'clash';
  if (c === 'singbox') return 'singbox';
  if (c === 'browser' && accept.includes('text/html')) return 'html';
  return 'base64';
}

/** Whether a client app can import and run this config (Amyrax-style tailoring: no profile-import errors).
 *  - Xray-core apps (v2rayNG, v2rayN, Streisand, Happ): every Xray config incl. XHTTP, gRPC-multi and REALITY;
 *    not Shadowsocks-over-WS (needs the SIP003 v2ray-plugin, which these apps do not run).
 *  - sing-box-core apps (Hiddify, NekoBox, sing-box) and Clash Meta / mihomo, Shadowrocket: no XHTTP, no gRPC-multi.
 *  - MTProto (tg://) is only for Telegram: never in an app subscription (it stays on the page and in the full list). */
export function clientSupports(client: SubClient, e: Pick<ConfigEntry, 'protocol' | 'params'>): boolean {
  // Sudoku has a native `sudoku://` link: only clients that take raw links get it (official apps / generic),
  // never an Xray-core or sing-box app that would reject it. Clash clients get the separate YAML profile.
  if (e.protocol === 'sudoku') return client === 'unknown' || client === 'browser';
  if (client === 'unknown' || client === 'browser') return true;
  if (e.protocol === 'mtproto') return false;
  const p = e.params as XrayParams;
  switch (client) {
    case 'v2rayng':
    case 'v2rayn':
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
export function clashSupports(e: Pick<ConfigEntry, 'protocol' | 'params'>): boolean {
  if (e.protocol === 'mtproto') return false;
  // Sudoku is not a Clash proxy type in the Clash subscription; its mihomo profile is the `yaml` format.
  if (e.protocol === 'sudoku') return false;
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

/**
 * The entries a format can really carry. Sudoku leaves every format that would have to convert it:
 * Clash profiles, sing-box profiles and Xray JSON. Native `sudoku://` links stay in link formats,
 * and the `yaml` format carries the mihomo `type: sudoku` profile.
 */
export function entriesForFormat(format: SubFormat, entries: ConfigEntry[]): { entries: ConfigEntry[]; dropped: ConfigEntry[] } {
  const keep = (e: ConfigEntry): boolean => {
    if (format === 'yaml') return e.protocol === 'sudoku';
    if (e.protocol === 'sudoku') return format === 'base64' || format === 'plain' || format === 'html' || format === 'json';
    if (format === 'xray' || format === 'fragment') return e.protocol !== 'mtproto';
    if (format === 'singbox') return singboxSupports(e);
    return true;
  };
  const kept: ConfigEntry[] = [];
  const dropped: ConfigEntry[] = [];
  for (const e of entries) (keep(e) ? kept : dropped).push(e);
  return { entries: kept, dropped };
}

/** Clear, actionable error when the chosen format cannot serve the user's configs. */
export function formatError(format: SubFormat): string {
  if (format === 'yaml') return 'This user has no Sudoku config, so there is no Sudoku YAML profile.';
  if (format === 'clash') return 'Sudoku has no Clash entry in this profile. Use ?format=yaml (mihomo / CMFA) or the sudoku:// native link.';
  if (format === 'singbox') return 'sing-box cannot import Sudoku. Use ?format=yaml (mihomo / CMFA) or the sudoku:// native link.';
  if (format === 'xray' || format === 'fragment') return 'Xray JSON cannot carry Sudoku. Use ?format=yaml (mihomo / CMFA) or the sudoku:// native link.';
  return `The ${format} format cannot carry these configs.`;
}

export function render(format: SubFormat, entries: ConfigEntry[], opts: { fragment: { packets: string; length: string; interval: string }; single?: boolean }): { body: string; type: string; ext: string } {
  const kept = entriesForFormat(format, entries).entries;
  const links = kept.map((e) => e.link);
  switch (format) {
    case 'plain':
      return { body: links.join('\n') + '\n', type: 'text/plain; charset=utf-8', ext: 'txt' };
    case 'yaml':
      return { body: sudokuYamlFromEntries(kept), type: 'text/yaml; charset=utf-8', ext: 'yaml' };
    case 'clash':
      return { body: clashProfile(kept), type: 'text/yaml; charset=utf-8', ext: 'yaml' };
    case 'singbox':
      return { body: JSON.stringify(singboxProfile(kept), null, 2), type: 'application/json; charset=utf-8', ext: 'json' };
    case 'xray':
    case 'fragment': {
      const xs = kept.filter((e) => e.protocol !== 'mtproto').map((e) => e.params as XrayParams);
      // v2rayN / Streisand accept an array of complete configs ("custom config" subscription)
      const arr = xs.map((p) => xrayClientConfig([p], { fragment: format === 'fragment' ? opts.fragment : null }));
      return { body: JSON.stringify(opts.single ? arr[0] ?? {} : arr, null, 2), type: 'application/json; charset=utf-8', ext: 'json' };
    }
    default:
      return { body: Buffer.from(links.join('\n'), 'utf8').toString('base64'), type: 'text/plain; charset=utf-8', ext: 'txt' };
  }
}
