/**
 * Common protocol-adapter contract. Every protocol family (Xray, MTProto — and, on a host that allows it,
 * future WireGuard/OpenVPN adapters) implements this interface so the panel, subscriptions and health
 * checks can treat them uniformly. See docs/ARCHITECTURE.md → "Adding a protocol adapter".
 */
export const STATUS_LABELS = ['fully_operational', 'partially_supported', 'configuration_only', 'unsupported', 'not_tested', 'service_offline'] as const;
export type StatusLabel = (typeof STATUS_LABELS)[number];

export const STATUS_TEXT: Record<StatusLabel, { en: string; fa: string }> = {
  fully_operational: { en: 'Fully Operational', fa: 'کاملاً عملیاتی' },
  partially_supported: { en: 'Partially Supported', fa: 'پشتیبانی جزئی' },
  configuration_only: { en: 'Configuration Only', fa: 'فقط پیکربندی' },
  unsupported: { en: 'Unsupported', fa: 'پشتیبانی‌نشده' },
  not_tested: { en: 'Not Tested', fa: 'آزمایش‌نشده' },
  service_offline: { en: 'Service Offline', fa: 'سرویس خاموش' }
};

export interface Capability {
  /** Can this host run the protocol's server at all? */
  supported: boolean;
  /** Human-readable reasons (exact host limitation when unsupported). */
  reasons: string[];
}

export interface Health {
  running: boolean;
  detail: string;
  checkedAt: number;
}

export interface CredentialSet {
  uuid: string;
  password: string;
  mtSecret: string;
}

/** A user as adapters see it (credentials decrypted, access already decided by the user service). */
export interface AdapterUser {
  id: number;
  username: string;
  creds: CredentialSet;
  allowedProtocols: string[];
  canConnect: boolean;
}

/** A public endpoint that clients connect to (one row of the Servers page, resolved). */
export interface Endpoint {
  serverId: number | null;
  name: string;
  address: string;
  port: number;
  tls: boolean;
  sni: string;
  hostHeader: string;
  fingerprint: string;
  /** URL path prefix in front of transport paths (BASE_PATH). */
  pathPrefix: string;
  /** An HTTPS reverse proxy (e.g. the Altare edge) sits in front: only plain-HTTP transports (WS, HTTPUpgrade,
   *  cleartext XHTTP) can pass; gRPC (needs HTTP/2 to the origin), REALITY and MTProto cannot. */
  httpOnly?: boolean;
  /** Behind the HTTPS edge: also serve cleartext XHTTP (Settings → Network → "XHTTP on HTTPS name"; off by default). */
  edgeXhttp?: boolean;
}

/** One generated client configuration. */
export interface ConfigEntry {
  protocol: string; // vless | vmess | trojan | shadowsocks | mtproto
  transport: string; // ws | httpupgrade | grpc | xhttp | raw | tcp
  /** Short label of the client variant (WS, HU, gRPC-multi, XHTTP-packet, REALITY-Vision …). */
  variant?: string;
  inboundTag: string;
  /** Connection Profile id (src/profiles/registry.ts), when the entry maps to one. */
  profileId?: string;
  remark: string;
  link: string;
  endpoint: Endpoint;
  /** Structured parameters used by the Clash / sing-box / Xray-JSON serializers. */
  params: Record<string, any>;
  /** Set when the entry came from a remote node instead of this panel: the node it belongs to. */
  source?: { nodeId: number; nodeName: string; location: string | null };
  /** Which kind of local server produced this entry (unset for node entries and hand-built ones). Reported by
   *  the addressing report so https/direct counts say which side of the routing an entry came from, even when
   *  the direct server itself terminates TLS (linkTls). */
  serverKind?: 'auto' | 'https' | 'custom';
}

export interface ProtocolAdapter {
  readonly id: string;
  readonly label: string;
  /** Protocol names this adapter serves (used for per-user protocol permissions). */
  readonly protocols: string[];
  detectCapability(): Promise<Capability>;
  health(): Health;
  status(): StatusLabel;
  /** Apply the current user set (add/remove credentials, enforce suspensions). */
  sync(users: AdapterUser[]): Promise<void>;
  /** Client configs for one user on the given endpoints. */
  buildConfigs(user: AdapterUser, endpoints: Endpoint[]): ConfigEntry[];
  start(): Promise<void>;
  stop(): Promise<void>;
}
