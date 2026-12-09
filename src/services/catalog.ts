import type { ConfigEntry } from '../adapters/types.js';

/**
 * Independent selection dimensions of a user's configs (Advanced user creation):
 *   protocol   — vless / vmess / trojan / shadowsocks / mtproto
 *   scheme     — the domain scheme of the link address: http (direct IP:port, no TLS) or https (TLS name)
 *   security   — none / tls / reality   (NOT the Shadowsocks cipher)
 *   transport  — raw / ws / httpupgrade / grpc / xhttp
 *
 * They are independent: every section has its own "All", and only the combinations that the running
 * server can really serve are generated. An empty list means "all" (that is what pre-1.4 users have).
 */
export const SELECTABLE_PROTOCOLS = ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto'] as const;
export const SCHEME_VALUES = ['http', 'https'] as const;
export const SECURITY_VALUES = ['none', 'tls', 'reality'] as const;
export const TRANSPORT_VALUES = ['raw', 'ws', 'httpupgrade', 'grpc', 'xhttp'] as const;

export type Scheme = (typeof SCHEME_VALUES)[number];
export type Security = (typeof SECURITY_VALUES)[number];
export type Transport = (typeof TRANSPORT_VALUES)[number];

export interface ConfigSelection {
  protocols: string[];
  schemes: Scheme[];
  securities: Security[];
  transports: Transport[];
}

export const ALL_SELECTION: ConfigSelection = {
  protocols: [...SELECTABLE_PROTOCOLS],
  schemes: [...SCHEME_VALUES],
  securities: [...SECURITY_VALUES],
  transports: [...TRANSPORT_VALUES]
};

/** The four stored lists of a user (empty list = all, so existing rows keep every config). */
export interface SelectionFields {
  allowedProtocols: string[];
  allowedSchemes?: string[];
  allowedSecurities?: string[];
  allowedTransports?: string[];
}

export function selectionOf(u: SelectionFields): ConfigSelection {
  return {
    protocols: u.allowedProtocols.length ? u.allowedProtocols : [...SELECTABLE_PROTOCOLS],
    schemes: (u.allowedSchemes?.length ? u.allowedSchemes : SCHEME_VALUES) as Scheme[],
    securities: (u.allowedSecurities?.length ? u.allowedSecurities : SECURITY_VALUES) as Security[],
    transports: (u.allowedTransports?.length ? u.allowedTransports : TRANSPORT_VALUES) as Transport[]
  };
}

/** Normalizes a client-sent selection: unknown values are dropped, duplicates removed, order fixed. */
export function normalizeSelection(raw: Partial<Record<keyof ConfigSelection, string[]>>): ConfigSelection {
  const pick = <T extends string>(list: string[] | undefined, allowed: readonly T[]): T[] =>
    [...new Set((list ?? []).filter((v): v is T => (allowed as readonly string[]).includes(v)))];
  return {
    protocols: pick(raw.protocols, SELECTABLE_PROTOCOLS),
    schemes: pick(raw.schemes, SCHEME_VALUES),
    securities: pick(raw.securities, SECURITY_VALUES),
    transports: pick(raw.transports, TRANSPORT_VALUES)
  };
}

export interface EntryProfile {
  protocol: string;
  scheme: Scheme;
  security: Security;
  transport: Transport;
}

/** What a generated config really is (read from its link parameters and its endpoint, never from its name). */
export function entryProfile(e: ConfigEntry): EntryProfile {
  const p = e.params as { security?: string; tls?: boolean; transport?: string };
  const security: Security = p?.security === 'reality' ? 'reality' : p?.tls ? 'tls' : 'none';
  const rawTransport = e.protocol === 'mtproto' ? 'raw' : p?.transport || e.transport;
  const transport: Transport = (TRANSPORT_VALUES as readonly string[]).includes(rawTransport) ? (rawTransport as Transport) : 'raw';
  return { protocol: e.protocol, scheme: e.endpoint.tls ? 'https' : 'http', security, transport };
}

/** Does this generated config satisfy every selected dimension? */
export function matchesSelection(e: ConfigEntry, sel: ConfigSelection): boolean {
  const pr = entryProfile(e);
  return sel.protocols.includes(pr.protocol) && sel.schemes.includes(pr.scheme) && sel.securities.includes(pr.security) && sel.transports.includes(pr.transport);
}

/** Why a combination cannot be produced (shown in the preview instead of silently dropping it). */
export function incompatibilityReason(protocol: string, scheme: Scheme, security: Security, transport: Transport): string {
  const parts: string[] = [];
  if (security === 'reality' && scheme === 'https') parts.push('REALITY روی آدرس مستقیم (http) سرو می‌شود، نه پشت نام HTTPS / REALITY runs on the direct address (http), not behind the HTTPS name');
  if (transport === 'grpc' && scheme === 'https') parts.push('gRPC فقط روی آدرس مستقیم سرو می‌شود (لبهٔ HTTPS با HTTP/1.1 کار می‌کند) / gRPC is served on the direct address only (the HTTPS edge speaks HTTP/1.1)');
  if (security === 'reality' && protocol !== 'vless') parts.push('ورودی REALITY فقط برای VLESS ساخته شده است / REALITY inbounds exist for VLESS only');
  if (protocol === 'shadowsocks' && (security === 'reality' || transport === 'grpc')) parts.push('Shadowsocks فقط به‌صورت SS-over-WebSocket اجرا می‌شود / Shadowsocks runs as SS-over-WebSocket only');
  if (protocol === 'mtproto' && (scheme === 'https' || transport !== 'raw' || security !== 'none')) parts.push('MTProto یک پروکسی TCP مستقیم (tg://) است؛ لایهٔ TLS/REALITY/Transport ندارد / MTProto is a direct TCP proxy (tg://) — no TLS/REALITY/transport layer');
  if (protocol === 'vmess' && transport === 'xhttp' && security === 'reality') parts.push('VMess ورودی REALITY ندارد / VMess has no REALITY inbound');
  return parts.join(' · ');
}
