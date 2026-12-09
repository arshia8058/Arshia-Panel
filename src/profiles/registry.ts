/**
 * Connection Profiles: the single registry of every client configuration the panel can offer.
 *
 * Three independent dimensions — Protocol, Transport, Security — plus an optional client-side variant (WS 0-RTT,
 * gRPC gun/multi, XHTTP mode). A Connection Profile is one VALID combination of them. Definitions here are pure data:
 * no UI, DB or config-generation code lives in this file (see docs/PROFILES-PLAN.md).
 *
 * Security semantics on this panel:
 *  - none    : plaintext on the panel port (direct IP:port).
 *  - tls     : TLS terminated by the HTTPS edge in front of the panel (the panel itself holds no certificate),
 *              so it only exists for plain-HTTP transports the edge can forward.
 *  - reality : REALITY terminated by Xray behind the panel's SNI gateway (direct IP:port only).
 */
export const PROTOCOLS = ['vless', 'vmess', 'trojan', 'shadowsocks'] as const;
export const TRANSPORTS = ['raw', 'ws', 'httpupgrade', 'grpc', 'xhttp'] as const;
export const SECURITIES = ['none', 'tls', 'reality'] as const;
export type Protocol = (typeof PROTOCOLS)[number];
export type Transport = (typeof TRANSPORTS)[number];
export type Security = (typeof SECURITIES)[number];

export const PROTOCOL_LABEL: Record<Protocol, string> = { vless: 'VLESS', vmess: 'VMess', trojan: 'Trojan', shadowsocks: 'Shadowsocks' };
export const TRANSPORT_LABEL: Record<Transport, { en: string; fa: string }> = {
  raw: { en: 'TCP (raw)', fa: 'TCP خام' },
  ws: { en: 'WebSocket', fa: 'وب‌سوکت' },
  httpupgrade: { en: 'HTTPUpgrade', fa: 'HTTPUpgrade' },
  grpc: { en: 'gRPC', fa: 'gRPC' },
  xhttp: { en: 'XHTTP', fa: 'XHTTP' }
};

/**
 * Minimum Xray-core versions, from the official release notes:
 *  - REALITY + XTLS Vision ............ v1.8.0   https://xtls.github.io/about/news.html (2023.3.9 v1.8.0)
 *  - HTTPUpgrade transport ............ v1.8.9   https://github.com/XTLS/Xray-core/releases/tag/v1.8.9
 *  - HTTPUpgrade 0-RTT (?ed=) ......... v1.8.10  https://xtls.github.io/about/news.html (2024.3.18 v1.8.10)
 *  - "raw" transport name (was "tcp") . v24.9.30 https://github.com/XTLS/Xray-core/releases/tag/v24.9.30
 *  - XHTTP (and REALITY over XHTTP) ... v24.10.31 https://github.com/XTLS/Xray-core/releases/tag/v24.10.31
 *  - XHTTP stream-up mode ............. v24.11.11 https://github.com/XTLS/Xray-core/releases/tag/v24.11.11
 *  - XHTTP stream-one mode ............ v24.11.30 https://github.com/XTLS/Xray-core/releases/tag/v24.11.30
 * The panel writes "raw" in its server config, so v24.9.30 is the floor for every profile.
 */
export const MIN_XRAY = {
  base: '24.9.30',
  reality: '1.8.0',
  httpupgrade: '1.8.9',
  xhttp: '24.10.31',
  'xhttp-stream-up': '24.11.11',
  'xhttp-stream-one': '24.11.30'
} as const;

export type SupportStatus = 'supported' | 'unsupported_on_host' | 'invalid';

export interface ConnectionProfile {
  /** Unique, stable id (never renamed; used in DB rows and API). */
  id: string;
  name: { en: string; fa: string };
  protocol: Protocol;
  transport: Transport;
  security: Security;
  /** Client variant: WS 'ed' (0-RTT), gRPC 'gun'|'multi', XHTTP mode. */
  mode?: string;
  /** Short client-side label (identical to the pre-1.5 variant labels so remarks stay unchanged). */
  label: string;
  /** Inbound parameters the profile needs. */
  params: string[];
  status: SupportStatus;
  /** Why it is not supported on this host (status !== 'supported'). */
  reason?: string;
  /** Minimum Xray-core version. */
  minXray: string;
  /** True when this profile needs the panel's own certificate (Settings → Security → Direct TLS). */
  requiresDirectTls?: boolean;
  /** Default enabled flag for new installs (existing installs keep their inbound rows). */
  enabledByDefault: boolean;
}

/** Validation of one combination — shared by the API (admin routes) and the UI (served via /api/admin/profiles). */
export function validateCombo(c: { protocol: string; transport: string; security: string; mode?: string }): { ok: true } | { ok: false; reason: string; host?: boolean } {
  const { protocol: p, transport: t, security: s, mode } = c;
  if (!(PROTOCOLS as readonly string[]).includes(p)) return { ok: false, reason: `unknown protocol: ${p}` };
  if (!(TRANSPORTS as readonly string[]).includes(t)) return { ok: false, reason: `unknown transport: ${t}` };
  if (!(SECURITIES as readonly string[]).includes(s)) return { ok: false, reason: `unknown security: ${s}` };
  // Protocol-level truths (Xray-core): REALITY is a VLESS feature (also Trojan in newer cores, not offered here).
  if (s === 'reality' && p !== 'vless') return { ok: false, reason: 'REALITY is offered for VLESS only' };
  // REALITY needs a transport that runs on raw TLS bytes: raw TCP, XHTTP, gRPC — never WebSocket / HTTPUpgrade.
  if (s === 'reality' && (t === 'ws' || t === 'httpupgrade')) return { ok: false, reason: 'REALITY cannot carry WebSocket or HTTPUpgrade' };
  if (mode !== undefined) {
    const allowed: Record<Transport, string[]> = { ws: ['ed'], httpupgrade: [], raw: [], grpc: ['gun', 'multi'], xhttp: ['packet-up', 'stream-up', 'stream-one'] };
    if (!allowed[t as Transport].includes(mode)) return { ok: false, reason: `mode ${mode} is not valid for ${t}` };
    if (t === 'grpc' && mode === 'multi' && p !== 'vless') return { ok: false, reason: 'gRPC multi is offered for VLESS only' };
    if (t === 'ws' && mode === 'ed' && p === 'shadowsocks') return { ok: false, reason: 'WS 0-RTT is not offered for Shadowsocks' };
  }
  // Host limits (single TCP port, no UDP, HTTPS edge that terminates TLS). Valid elsewhere, unsupported here.
  if (p === 'shadowsocks' && t !== 'ws') return { ok: false, host: true, reason: 'Shadowsocks is served over WebSocket only on the shared panel port' };
  // raw TCP: only VLESS, and only behind a real security layer — REALITY, or TLS with a certificate the panel holds
  // (Settings → Security → Direct TLS). Plain raw TCP is never offered: it is trivially fingerprinted.
  if (t === 'raw' && s === 'tls' && p !== 'vless') return { ok: false, host: true, reason: 'TLS raw TCP is offered for VLESS only' };
  if (t === 'raw' && s === 'none') return { ok: false, host: true, reason: 'plain raw TCP is trivially fingerprinted; use REALITY or raw TLS' };
  if (s === 'reality' && t === 'grpc') return { ok: false, host: true, reason: 'REALITY gRPC is not served by this panel (XHTTP stream-up replaces it upstream); use REALITY XHTTP' };
  if (s === 'tls' && t === 'grpc') return { ok: false, host: true, reason: 'the HTTPS edge speaks HTTP/1.1 to the panel; gRPC needs HTTP/2 to the origin' };
  if (s === 'tls' && t === 'xhttp' && mode && mode !== 'packet-up') return { ok: false, host: true, reason: 'only XHTTP packet-up passes the HTTPS edge (CDNs do not stream request bodies)' };
  return { ok: true };
}

const modeShort: Record<string, string> = { 'packet-up': 'packet', 'stream-up': 'stream', 'stream-one': 'one' };
/** Client-side label of a variant (remarks / share links). Single source for the generator in adapters/xray/config.ts. */
export function labelFor(t: Transport, s: Security, mode?: string): string {
  if (t === 'grpc') return mode === 'multi' ? 'gRPC-multi' : 'gRPC';
  if (t === 'xhttp') return `${s === 'reality' ? 'REALITY-' : ''}XHTTP-${modeShort[mode!]}`;
  if (t === 'raw') return s === 'reality' ? 'REALITY-Vision' : s === 'tls' ? 'TCP-TLS' : 'TCP';
  if (t === 'ws') return mode === 'ed' ? 'WS-0RTT' : 'WS';
  return 'HU';
}
function minFor(t: Transport, s: Security, mode?: string): string {
  if (t === 'xhttp') return mode === 'stream-one' ? MIN_XRAY['xhttp-stream-one'] : mode === 'stream-up' ? MIN_XRAY['xhttp-stream-up'] : MIN_XRAY.xhttp;
  return MIN_XRAY.base;
}

export const profileId = (p: string, t: string, s: string, mode?: string) => [p, t, mode, s].filter(Boolean).join('-');

function build(): ConnectionProfile[] {
  const out: ConnectionProfile[] = [];
  const modes: Record<Transport, (string | undefined)[]> = { raw: [undefined], ws: [undefined, 'ed'], httpupgrade: [undefined], grpc: ['gun', 'multi'], xhttp: ['packet-up', 'stream-up', 'stream-one'] };
  for (const p of PROTOCOLS)
    for (const t of TRANSPORTS)
      for (const s of SECURITIES)
        for (const mode of modes[t]) {
          const v = validateCombo({ protocol: p, transport: t, security: s, mode });
          if (!v.ok && !v.host) continue; // invalid combos are never offered (not even listed)
          const label = labelFor(t, s, mode);
          const secTxt = s === 'none' ? '' : s === 'tls' ? ' + TLS' : ' + REALITY';
          const params = ['path'];
          if (p === 'shadowsocks') params.push('method');
          if (s === 'reality') params.push('sni', 'target');
          if (t === 'xhttp') params.push('modes');
          out.push({
            id: profileId(p, t, s, mode),
            name: { en: `${PROTOCOL_LABEL[p]} ${label}${secTxt}`, fa: `${PROTOCOL_LABEL[p]} روی ${TRANSPORT_LABEL[t].fa}${mode ? ` (${mode})` : ''}${secTxt}` },
            protocol: p,
            transport: t,
            security: s,
            ...(mode ? { mode } : {}),
            label,
            params,
            status: v.ok ? 'supported' : 'unsupported_on_host',
            ...(v.ok ? {} : { reason: v.reason }),
            minXray: minFor(t, s, mode),
            ...(t === 'raw' && s === 'tls' ? { requiresDirectTls: true } : {}),
            enabledByDefault: v.ok
          });
        }
  return out;
}

export const PROFILES: readonly ConnectionProfile[] = build();
const byId = new Map(PROFILES.map((p) => [p.id, p]));
export const getProfile = (id: string) => byId.get(id);
export function findProfile(p: string, t: string, s: string, mode?: string) {
  return byId.get(profileId(p, t, s, mode));
}

/** Compare dotted Xray versions ("1.8.24" < "24.9.30" < "26.11.9"). */
export function cmpVersion(a: string, b: string): number {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

export interface ProfileAvailability {
  active: boolean;
  reason?: string;
  upgrade?: string;
}
/** Version gate: is this profile usable with the installed Xray-core (null = unknown/not installed)? */
export function availability(profile: ConnectionProfile, xrayVersion: string | null, opts: { directTls?: boolean } = {}): ProfileAvailability {
  if (profile.status !== 'supported') return { active: false, reason: profile.reason };
  if (profile.requiresDirectTls && !opts.directTls)
    return { active: false, reason: 'raw TCP + TLS needs a certificate the panel terminates itself: add it in Settings → Security → Direct TLS' };
  if (!xrayVersion) return { active: false, reason: 'Xray-core version unknown (not installed or not running)' };
  if (cmpVersion(xrayVersion, profile.minXray) < 0)
    return { active: false, reason: `needs Xray-core ≥ v${profile.minXray} (installed v${xrayVersion})`, upgrade: 'Settings → Xray core: update to the latest release (the panel downloads and verifies it)' };
  return { active: true };
}
