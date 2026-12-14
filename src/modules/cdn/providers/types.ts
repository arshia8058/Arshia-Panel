/**
 * CDN provider adapter contract.
 *
 * Every provider is a self-contained module that speaks its own HTTP API and returns these
 * neutral shapes. Nothing above this layer knows a provider's URL, auth header or JSON quirks,
 * so a new provider is one file plus one registry line.
 */

export type ProviderId = 'cloudflare' | 'arvancloud';

/** What a provider can actually do. The UI reads this to decide between a real control and a
 *  documented manual step — it is never a guess about the provider. */
export interface ProviderCapabilities {
  /** Toggle proxy/CDN on a record without deleting it. */
  proxyToggle: boolean;
  /** Report the zone's SSL mode / certificate state. */
  sslStatus: boolean;
  /** The provider tells us the nameservers a zone must use. */
  nameservers: boolean;
  /** MX/SRV records carry a priority field. */
  priority: boolean;
  /** Whether the provider's API can create each record type at all. */
  recordTypes: ReadonlyArray<RecordType>;
}

export type RecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX' | 'SRV';

export interface ProviderZone {
  /** Provider-side zone id (Cloudflare: 32-hex id; Arvan: domain name or numeric id). */
  id: string;
  /** The registrable name, e.g. example.com */
  name: string;
  /** Provider's own word for the zone state (active / pending / ...). */
  status: string;
  /** Nameservers the provider requires for this zone, lower-case, sorted. */
  nameservers: string[];
  /** SSL mode as the provider names it (off/flexible/full/strict, or Arvan's equivalent). */
  sslMode: string | null;
  /** True when the provider pauses/activates the zone as a whole. */
  paused: boolean;
}

export interface ProviderRecord {
  id: string;
  type: RecordType;
  /** Full name including the zone, e.g. www.example.com */
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  priority: number | null;
}

export interface RecordInput {
  type: RecordType;
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  priority: number | null;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    /** HTTP status from the provider, 0 for network/timeout. */
    public readonly status: number,
    /** Stable machine code the UI can branch on (`auth`, `rate_limit`, `not_found`, `network`, `provider`). */
    public readonly code: 'auth' | 'rate_limit' | 'not_found' | 'network' | 'provider' | 'timeout',
    public readonly detail?: string
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface ProviderContext {
  token: string;
  /** Injected so tests can drive the adapter without the network. Production passes global fetch. */
  fetchImpl: typeof fetch;
  timeoutMs: number;
}

export interface CdnProvider {
  readonly id: ProviderId;
  readonly label: string;
  readonly docsUrl: string;
  /** Where the admin creates the token, shown in the UI next to the field. */
  readonly tokenHint: { fa: string; en: string };
  readonly capabilities: ProviderCapabilities;

  verifyToken(ctx: ProviderContext): Promise<{ ok: true; account?: string }>;
  listZones(ctx: ProviderContext): Promise<ProviderZone[]>;
  getZone(ctx: ProviderContext, zoneId: string): Promise<ProviderZone>;
  listRecords(ctx: ProviderContext, zoneId: string): Promise<ProviderRecord[]>;
  createRecord(ctx: ProviderContext, zoneId: string, input: RecordInput): Promise<ProviderRecord>;
  updateRecord(ctx: ProviderContext, zoneId: string, recordId: string, input: RecordInput): Promise<ProviderRecord>;
  deleteRecord(ctx: ProviderContext, zoneId: string, recordId: string): Promise<void>;
  /** Flip only the proxy flag, keeping the record's content untouched. */
  setProxy(ctx: ProviderContext, zoneId: string, recordId: string, proxied: boolean): Promise<ProviderRecord>;
}
