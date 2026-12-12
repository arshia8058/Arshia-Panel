import type { ConfigEntry } from '../types.js';

/**
 * mihomo (Clash Meta) is the only mainstream core that really speaks the Sudoku protocol; its outbound is
 * `type: sudoku`. This module writes that profile from the real per-user values (key, AEAD, padding, table type,
 * HTTPMask, pure downlink) — never a VLESS/VMess/Trojan/Shadowsocks conversion.
 * Field reference: https://wiki.metacubex.one/en/config/proxies/sudoku
 */
export interface SudokuNode {
  /** Node name (the user's alias). */
  name: string;
  server: string;
  port: number;
  key: string;
  aead: string;
  paddingMin: number;
  paddingMax: number;
  tableType: string;
  enablePureDownlink: boolean;
  multiplex: string;
  httpmask: { disable: boolean; mode: string; tls: boolean; host: string; pathRoot: string };
}

const q = (s: string) => JSON.stringify(s);
const b = (v: boolean) => (v ? 'true' : 'false');

export function isSudokuEntry(e: Pick<ConfigEntry, 'protocol'>): boolean {
  return e.protocol === 'sudoku';
}

/** Reads the Sudoku parameters the entry carries; null when a field a client needs is missing. */
export function sudokuNodeFromEntry(e: ConfigEntry): SudokuNode | null {
  if (!isSudokuEntry(e)) return null;
  const s = (e.params as any)?.sudoku;
  if (!s || typeof s.key !== 'string' || !s.key) return null;
  const server = String(s.server || e.endpoint?.address || '').trim();
  const port = Number(s.port || e.endpoint?.port || 0);
  if (!server || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const hm = s.httpmask ?? {};
  return {
    name: String(s.name || e.remark || 'Sudoku'),
    server,
    port,
    key: s.key,
    aead: String(s.aead || 'chacha20-poly1305'),
    paddingMin: Number(s.paddingMin) || 0,
    paddingMax: Number(s.paddingMax) || 0,
    tableType: String(s.tableType || 'prefer_entropy'),
    enablePureDownlink: s.enablePureDownlink !== false,
    multiplex: String(s.multiplex || 'off'),
    httpmask: {
      disable: !!hm.disable,
      mode: String(hm.mode || 'legacy'),
      tls: !!hm.tls,
      host: String(hm.host || ''),
      pathRoot: String(hm.pathRoot || '')
    }
  };
}

/** A mihomo profile that contains Sudoku proxies only (native `sudoku://` links stay the other official output). */
export function sudokuYaml(nodes: SudokuNode[]): string {
  const names: string[] = [];
  const used = new Set<string>();
  const blocks: string[] = [];
  for (const n of nodes) {
    let name = n.name;
    for (let i = 2; used.has(name); i++) name = `${n.name} ${i}`;
    used.add(name);
    names.push(name);
    blocks.push(
      [
        `  - name: ${q(name)}`,
        '    type: sudoku',
        `    server: ${q(n.server)}`,
        `    port: ${n.port}`,
        `    key: ${q(n.key)}`,
        `    aead-method: ${q(n.aead)}`,
        `    padding-min: ${n.paddingMin}`,
        `    padding-max: ${n.paddingMax}`,
        `    table-type: ${q(n.tableType)}`,
        `    multiplex: ${q(n.multiplex)}`,
        '    httpmask:',
        `      disable: ${b(n.httpmask.disable)}`,
        `      mode: ${q(n.httpmask.mode)}`,
        `      tls: ${b(n.httpmask.tls)}`,
        `      host: ${q(n.httpmask.host)}`,
        `      path-root: ${q(n.httpmask.pathRoot)}`,
        `    enable-pure-downlink: ${b(n.enablePureDownlink)}`
      ].join('\n')
    );
  }
  const list = (arr: string[]) => (arr.length ? arr.map((n) => `      - ${q(n)}`).join('\n') : '      - DIRECT');
  const selectable = names.length ? ['Fastest', ...names] : [];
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
    list(selectable),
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

export function sudokuYamlFromEntries(entries: ConfigEntry[]): string {
  const nodes: SudokuNode[] = [];
  for (const e of entries) {
    const n = sudokuNodeFromEntry(e);
    if (n) nodes.push(n);
  }
  return sudokuYaml(nodes);
}
