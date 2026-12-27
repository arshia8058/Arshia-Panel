import { z } from 'zod';
import type { DB } from '../db/database.js';

export const generalSettingsSchema = z.object({
  instanceName: z.string().min(1).max(60).default('Arshia-Panel'),
  sessionTtlHours: z.number().int().min(1).max(24 * 90).default(24 * 7),
  adminRateLimitPerMin: z.number().int().min(30).max(100_000).default(600),
  /** Ceiling for API requests from *all* sources together: the per-address limit cannot stop a flood spread over many hosts. */
  globalRateLimitPerMin: z.number().int().min(100).max(200_000).default(3000),
  eventRetentionDays: z.number().int().min(1).max(3650).default(30),
  trafficRetentionDays: z.number().int().min(7).max(3650).default(400),
  maxRequestBodyMb: z.number().int().min(1).max(100).default(25),
  /** Default UI language for new browsers. */
  defaultLanguage: z.enum(['fa', 'en']).default('fa'),
  /** Default simultaneous-connection limit applied to users created from now on (0 = unlimited). */
  connectionLimitDefault: z.number().int().min(0).max(1000).default(0),
  /** Whether the connection limit is on by default for new users. */
  connectionLimitDefaultEnabled: z.boolean().default(false),
  /** Look up ISP / ASN / country of connection source IPs (cached locally; never blocks a request). */
  geoLookupEnabled: z.boolean().default(true),
  /** Retention of the connection history, in days. */
  connectionHistoryDays: z.number().int().min(7).max(3650).default(90)
});

export const networkSettingsSchema = z.object({
  /** Public host used in generated links (empty = the detected public address). */
  linkHost: z.string().trim().max(253).default(''),
  /** Public port used in links (0 = the port the panel listens on / the detected public port). */
  linkPort: z.number().int().min(0).max(65535).default(0),
  linkTls: z.boolean().default(false),
  /** HTTPS name in front of the panel port (Altare: Network → Domains, kind HTTPS, e.g. panel.example.com).
   *  Panel URL, subscription URL and every WS/HTTPUpgrade config (and XHTTP when xhttpOnEdge) use https://<name>:443. Env PUBLIC_DOMAIN wins. */
  publicDomain: z.string().trim().toLowerCase().max(300).regex(/^$|^(https:\/\/)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?(\/[A-Za-z0-9._~\-/]*)?$/, 'HTTPS name, e.g. panel.example.com or panel.example.com:8443/prefix').default(''),
  /** Plain DNS name (A record) of the panel port, used instead of the raw IP for direct IP:port configs and the
   *  Telegram proxy (Altare: Network → Domains, kind A, e.g. direct.example.com). Env DIRECT_DOMAIN wins. */
  directDomain: z.string().trim().toLowerCase().max(253).regex(/^$|^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'host name only, e.g. direct.example.com').default(''),
  /** Offer XHTTP on the HTTPS name too (TLS + ALPN h2 to the edge, packet-up: the mode every CDN passes). On by default;
   *  turn it off to serve only WS, WS-0RTT, HTTPUpgrade (and SS-WS) there. Direct IP:port XHTTP is unaffected. */
  xhttpOnEdge: z.boolean().default(true),
  /** Per-transport address policy: which server the panel uses for a transport — 'both' (default, today's behaviour),
   *  'edge' (only the HTTPS name in front of the panel) or 'direct' (only the direct IP:port / DIRECT_DOMAIN).
   *  Lets WS/XHTTP/HTTPUpgrade move to the HTTPS name while raw TCP, gRPC or REALITY stay on the direct IP, without
   *  touching each server's own address. Unknown keys/values fall back to 'both' when read. */
  transportRoutes: z.record(z.string(), z.enum(['both', 'edge', 'direct'])).default({}),
  /** Optional support link sent to client apps (support-url header). */
  supportUrl: z.string().trim().max(300).regex(/^$|^(https?:\/\/|tg:\/\/)\S+$/, 'http(s):// or tg:// link').default(''),
  /** Put the server's country flag (emoji, from a runtime GeoIP lookup) in front of the server name in config names. */
  remarkFlag: z.boolean().default(true),
  /** Smart Connection: order subscription configs by the latest measured quality score (benchmarks from the panel host,
   *  not the user's network). Off by default; configs that were never measured keep their place after the measured ones. */
  smartOrder: z.boolean().default(false),
  /** Benchmark test target (speed.cloudflare.com protocol: /__down?bytes=N, /__up). Empty = https://speed.cloudflare.com. */
  benchTarget: z.string().trim().max(300).regex(/^$|^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/, 'http(s):// base URL').default(''),
  /** Remark prefix for generated config names. */
  remarkPrefix: z.string().trim().max(40).default('Arshia'),
  /** Subscription refresh hint for clients (hours). */
  subUpdateHours: z.number().int().min(1).max(168).default(12),
  /** Optional upstream for all proxied traffic (vless://, vmess://, trojan://, ss:// link). Empty = direct. */
  egressLink: z.string().trim().max(4000).default(''),
  /** TLS fragment settings for the "fragment" client output. */
  fragmentPackets: z.string().trim().max(20).default('tlshello'),
  fragmentLength: z.string().trim().max(20).default('100-200'),
  fragmentInterval: z.string().trim().max(20).default('10-20')
});

export const mtprotoSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  /** Telegram DC addresses (index = DC id). Defaults are Telegram's published production DCs. */
  dcs: z.record(z.string(), z.string()).default({
    '1': '149.154.175.50',
    '2': '149.154.167.51',
    '3': '149.154.175.100',
    '4': '149.154.167.91',
    '5': '91.108.56.100'
  }),
  /** Sponsored-channel ad tag from @MTProxybot (32 hex). Empty = no tag stored (direct to DCs, no middle proxy). */
  adTag: z.string().trim().toLowerCase().regex(/^([0-9a-f]{32})?$/, 'ad tag must be 32 hex characters (from @MTProxybot) or empty').default(''),
  /** Explicit on/off switch for the sponsored channel; off keeps the tag stored but sends traffic direct. */
  adTagEnabled: z.boolean().default(true),
  /** Channel name shown to the admin next to the tag (optional, display only; the promoted channel is set in @MTProxybot). */
  adTagChannel: z.string().trim().max(64).default(''),
  /** Last time the tag, its switch or the channel name changed (0 = never set). */
  adTagUpdatedAt: z.number().int().nonnegative().default(0),
  connectTimeoutMs: z.number().int().min(1000).max(60000).default(10000),
  /**
   * No bytes in either direction for this long closes the session. Telegram pings every 30–60 s, so
   * this only ever catches a client that vanished (signal loss, NAT rebind) — and frees its device
   * slot at once instead of waiting for TCP keepalive.
   */
  idleTimeoutMs: z.number().int().min(30_000).max(3_600_000).default(180_000)
});

export const notificationSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  ownerBotOnly: z.boolean().default(true),
  userExpiry: z.boolean().default(true),
  userQuota: z.boolean().default(true),
  userStatus: z.boolean().default(true),
  serviceDown: z.boolean().default(true),
  serviceRecovery: z.boolean().default(true),
  resources: z.boolean().default(true),
  backup: z.boolean().default(true),
  database: z.boolean().default(true),
  volumeWarnPercent: z.number().int().min(50).max(99).default(90),
  cpuWarnPercent: z.number().int().min(50).max(99).default(90),
  ramWarnPercent: z.number().int().min(50).max(99).default(90),
  diskWarnPercent: z.number().int().min(50).max(99).default(95),
  expiryWarnHours: z.number().int().min(1).max(720).default(24),
  volumeWarnPercentUser: z.number().int().min(50).max(99).default(90),
  cooldownMinutes: z.number().int().min(1).max(1440).default(60)
});

export type GeneralSettings = z.infer<typeof generalSettingsSchema>;
export type NetworkSettings = z.infer<typeof networkSettingsSchema>;
export type MtprotoSettings = z.infer<typeof mtprotoSettingsSchema>;
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;
export interface AllSettings {
  general: GeneralSettings;
  network: NetworkSettings;
  mtproto: MtprotoSettings;
  notifications: NotificationSettings;
}
const SCHEMAS = { general: generalSettingsSchema, network: networkSettingsSchema, mtproto: mtprotoSettingsSchema, notifications: notificationSettingsSchema } as const;
type Section = keyof typeof SCHEMAS;

export class SettingsService {
  private cache: AllSettings;
  private listeners: Array<(s: AllSettings, section: Section) => void> = [];

  constructor(private readonly db: DB) {
    this.cache = this.load();
    // 1.2.0: XHTTP on the HTTPS name now uses HTTP/2 + packet-up (the Amyrax-style config that is fast through
    // Cloudflare) and is on by default. 1.1.1/1.1.2 stored the old default (off) whenever Network was saved, so it is
    // turned on once; an admin who turns it off again afterwards keeps it off.
    if (this.getState('xhttp-edge-h2') !== '1') {
      if (!this.cache.network.xhttpOnEdge) this.update('network', { xhttpOnEdge: true });
      this.setState('xhttp-edge-h2', '1');
    }
  }

  private read(key: string): unknown {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return {};
    try {
      return JSON.parse(row.value);
    } catch {
      return {};
    }
  }

  private load(): AllSettings {
    const out: any = {};
    for (const [k, schema] of Object.entries(SCHEMAS)) {
      const r = (schema as z.ZodTypeAny).safeParse(this.read(k));
      out[k] = r.success ? r.data : (schema as z.ZodTypeAny).parse({});
    }
    return out as AllSettings;
  }

  get(): AllSettings {
    return this.cache;
  }
  get general(): GeneralSettings {
    return this.cache.general;
  }
  get network(): NetworkSettings {
    return this.cache.network;
  }
  get mtproto(): MtprotoSettings {
    return this.cache.mtproto;
  }

  update<S extends Section>(section: S, patch: Partial<AllSettings[S]>): AllSettings[S] {
    const next = (SCHEMAS[section] as z.ZodTypeAny).parse({ ...this.cache[section], ...patch }) as AllSettings[S];
    this.write(section, next);
    this.cache = { ...this.cache, [section]: next };
    for (const l of this.listeners) l(this.cache, section);
    return next;
  }

  reload(): void {
    this.cache = this.load();
  }

  /** Small internal key/value state stored next to the settings. */
  getState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(`state:${key}`) as { value: string } | undefined;
    return row ? row.value : null;
  }
  setState(key: string, value: string): void {
    this.write(`state:${key}`, value, true);
  }

  onChange(fn: (s: AllSettings, section: Section) => void): void {
    this.listeners.push(fn);
  }

  private write(key: string, value: unknown, raw = false) {
    this.db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, raw ? String(value) : JSON.stringify(value));
  }
}
