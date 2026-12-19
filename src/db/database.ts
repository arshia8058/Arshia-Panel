import fs from 'node:fs';
import path from 'node:path';
import { openRawDatabase, type DB, type OpenOptions, lockHolderAlive } from './driver.js';

export type { DB } from './driver.js';

const MIGRATIONS: Array<string | ((db: DB) => void)> = [
  // 1: initial schema (SQLite; types and constraints kept portable to PostgreSQL — see docs/ARCHITECTURE.md)
  `
  CREATE TABLE admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    totp_secret_enc TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    password_changed_at INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX idx_sessions_expires ON sessions(expires_at);
  CREATE TABLE login_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    admin_id INTEGER,
    username TEXT NOT NULL,
    ip TEXT,
    user_agent TEXT,
    success INTEGER NOT NULL,
    reason TEXT
  );
  CREATE INDEX idx_login_history_ts ON login_history(ts);
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    cred_enc TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expire_at INTEGER,
    duration_days INTEGER NOT NULL DEFAULT 0,
    start_on_first_use INTEGER NOT NULL DEFAULT 0,
    activated_at INTEGER,
    quota_bytes INTEGER NOT NULL DEFAULT 0,
    used_up INTEGER NOT NULL DEFAULT 0,
    used_down INTEGER NOT NULL DEFAULT 0,
    lifetime_used INTEGER NOT NULL DEFAULT 0,
    reset_period TEXT NOT NULL DEFAULT 'none',
    last_reset_at INTEGER,
    allowed_protocols TEXT NOT NULL DEFAULT '[]',
    device_limit INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    last_activity_at INTEGER,
    sub_token_hash TEXT NOT NULL UNIQUE,
    sub_token_enc TEXT NOT NULL
  );
  CREATE TABLE subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    last_access_at INTEGER,
    last_user_agent TEXT,
    access_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_subscriptions_user ON subscriptions(user_id);
  CREATE TABLE servers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'custom',
    address TEXT NOT NULL,
    port INTEGER NOT NULL,
    tls INTEGER NOT NULL DEFAULT 0,
    sni TEXT NOT NULL DEFAULT '',
    host_header TEXT NOT NULL DEFAULT '',
    fingerprint TEXT NOT NULL DEFAULT 'chrome',
    enabled INTEGER NOT NULL DEFAULT 1,
    protocols TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'unknown',
    last_check_at INTEGER,
    last_error TEXT,
    latency_ms INTEGER,
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE protocols (
    name TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'not_tested',
    last_check_at INTEGER,
    last_test_at INTEGER,
    last_test_ok INTEGER,
    last_error TEXT,
    settings TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE inbounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tag TEXT NOT NULL UNIQUE,
    protocol TEXT NOT NULL,
    transport TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 1,
    settings TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE clients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    inbound_id INTEGER NOT NULL REFERENCES inbounds(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    synced_at INTEGER NOT NULL,
    UNIQUE(user_id, inbound_id)
  );
  CREATE TABLE configurations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    inbound_id INTEGER NOT NULL REFERENCES inbounds(id) ON DELETE CASCADE,
    server_id INTEGER REFERENCES servers(id) ON DELETE SET NULL,
    overrides TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_configurations_user ON configurations(user_id);
  CREATE TABLE traffic_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bucket INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    protocol TEXT NOT NULL,
    up INTEGER NOT NULL DEFAULT 0,
    down INTEGER NOT NULL DEFAULT 0,
    UNIQUE(bucket, user_id, protocol)
  );
  CREATE INDEX idx_traffic_bucket ON traffic_logs(bucket);
  CREATE INDEX idx_traffic_user ON traffic_logs(user_id, bucket);
  CREATE TABLE activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    actor_type TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    details TEXT,
    ip TEXT
  );
  CREATE INDEX idx_activity_ts ON activity_logs(ts);
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    category TEXT NOT NULL,
    message TEXT NOT NULL,
    meta TEXT
  );
  CREATE INDEX idx_events_ts ON events(ts);
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    read_at INTEGER,
    dedupe_key TEXT
  );
  CREATE INDEX idx_notifications_ts ON notifications(ts);
  CREATE TABLE telegram_integrations (
    id INTEGER PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    bot_token_enc TEXT,
    bot_username TEXT,
    admin_chat_ids TEXT NOT NULL DEFAULT '[]',
    alerts TEXT NOT NULL DEFAULT '{}',
    last_update_id INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    last_ok_at INTEGER
  );
  CREATE TABLE system_health (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    cpu_pct REAL,
    rss_bytes INTEGER,
    mem_total INTEGER,
    mem_free INTEGER,
    load1 REAL,
    xray_up INTEGER,
    mtproto_up INTEGER,
    conns INTEGER
  );
  CREATE INDEX idx_system_health_ts ON system_health(ts);
  CREATE TABLE backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    file TEXT NOT NULL,
    size INTEGER NOT NULL,
    kind TEXT NOT NULL,
    note TEXT
  );
  `,
  // 2 (v1.0.1): the Cloudflare quick tunnel was removed — everything runs on the public IP:port.
  // Custom configurations that pointed at the old "Cloudflare Tunnel" server keep working: they are
  // re-pointed to the built-in Direct server (server_id NULL = Direct); then the tunnel server rows go.
  // (Old tunnelEnabled/tunnelProtocol keys in stored settings are ignored and dropped on the next save.)
  `
  UPDATE configurations SET server_id = NULL WHERE server_id IN (SELECT id FROM servers WHERE kind = 'tunnel');
  DELETE FROM servers WHERE kind = 'tunnel';
  `,
  `
  CREATE TABLE IF NOT EXISTS benchmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    server_id INTEGER NOT NULL,
    server_name TEXT NOT NULL,
    inbound_tag TEXT NOT NULL,
    protocol TEXT NOT NULL,
    variant TEXT NOT NULL,
    target TEXT NOT NULL,
    ok INTEGER NOT NULL,
    ping_ms REAL, jitter_ms REAL, ttfb_ms REAL, handshake_ms REAL, down_mbps REAL, up_mbps REAL,
    loss_pct REAL NOT NULL, probes INTEGER NOT NULL, bytes INTEGER NOT NULL,
    score INTEGER, error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_benchmarks_key ON benchmarks(server_id, inbound_tag, variant, ts);
  `,
  // v1.5.0 Connection Profiles: per-profile admin override (src/profiles/registry.ts ids). Additive and idempotent:
  // an empty table = every registry default applies, so an upgraded install offers exactly the configs it did before.
  // Older builds ignore the table, so rolling back loses nothing.
  `
  CREATE TABLE IF NOT EXISTS profile_settings (
    profile_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // 5 (v1.6.0): independent config selection per user (protocol / domain scheme / security / transport),
  // the number of configs the selection really generates, the creating admin, and per-admin config quotas.
  // Empty selection lists ('[]') mean "all", so existing users keep every config they have today.
  // SQLite has no ADD COLUMN IF NOT EXISTS; a function keeps a re-run (rollback tests) from failing.
  (db) => {
    const cols = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    const add = (table: string, name: string, decl: string) => {
      if (!cols(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
    };
    add('users', 'allowed_schemes', "TEXT NOT NULL DEFAULT '[]'");
    add('users', 'allowed_securities', "TEXT NOT NULL DEFAULT '[]'");
    add('users', 'allowed_transports', "TEXT NOT NULL DEFAULT '[]'");
    add('users', 'config_count', 'INTEGER NOT NULL DEFAULT 0');
    add('users', 'created_by', 'INTEGER');
    add('admins', 'config_limit', 'INTEGER NOT NULL DEFAULT -1');
    db.exec('CREATE INDEX IF NOT EXISTS idx_users_created_by ON users(created_by)');
  },
  // 6 (v1.10.0): per-user simultaneous-connection limit and a durable connection history.
  // A connection here is one real transport session; the source IP is only an attribute, never the identity.
  // Existing users keep "no limit" (conn_limit_enabled = 0) so an upgrade never cuts anyone off.
  (db) => {
    const cols = new Set((db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name));
    if (!cols.has('conn_limit_enabled')) db.exec('ALTER TABLE users ADD COLUMN conn_limit_enabled INTEGER NOT NULL DEFAULT 0');
    db.exec(`
      CREATE TABLE IF NOT EXISTS connection_sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER,
        username TEXT NOT NULL DEFAULT '',
        protocol TEXT NOT NULL DEFAULT '',
        inbound_tag TEXT NOT NULL DEFAULT '',
        source_ip TEXT,
        country TEXT,
        isp TEXT,
        org TEXT,
        asn TEXT,
        started_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        ended_at INTEGER,
        close_reason TEXT,
        bytes_in INTEGER NOT NULL DEFAULT 0,
        bytes_out INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_conn_sessions_open ON connection_sessions(ended_at, last_seen_at);
      CREATE INDEX IF NOT EXISTS idx_conn_sessions_user ON connection_sessions(user_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_conn_sessions_started ON connection_sessions(started_at);
      CREATE TABLE IF NOT EXISTS connection_rejections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        source_ip TEXT,
        protocol TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conn_rejections_ts ON connection_rejections(ts);
    `);
  },
  // 7 (v1.12.0): Operator / Reseller quota.
  // An operator has a byte credit; each user it creates reserves its quota. Free = total - reserved. The
  // reservation is released once when the user expires (quota_released = 1), so a later tick never frees it
  // again. Existing users keep created_by = NULL and so belong to the owner. The ledger and the
  // announcements are append-only tables; per-user end messages are empty = use the owner default.
  (db) => {
    const cols = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!cols('admins').has('quota_bytes')) db.exec('ALTER TABLE admins ADD COLUMN quota_bytes INTEGER NOT NULL DEFAULT 0');
    const u = cols('users');
    // per-user bandwidth caps in Mbps, 0 = unlimited (enforced by the cores that support it: Sudoku)
    if (!u.has('download_mbps')) db.exec('ALTER TABLE users ADD COLUMN download_mbps INTEGER NOT NULL DEFAULT 0');
    if (!u.has('upload_mbps')) db.exec('ALTER TABLE users ADD COLUMN upload_mbps INTEGER NOT NULL DEFAULT 0');
    if (!u.has('quota_released')) db.exec('ALTER TABLE users ADD COLUMN quota_released INTEGER NOT NULL DEFAULT 0');
    if (!u.has('quota_msg_title')) db.exec("ALTER TABLE users ADD COLUMN quota_msg_title TEXT NOT NULL DEFAULT ''");
    if (!u.has('quota_msg_body')) db.exec("ALTER TABLE users ADD COLUMN quota_msg_body TEXT NOT NULL DEFAULT ''");
    if (!u.has('expiry_msg_title')) db.exec("ALTER TABLE users ADD COLUMN expiry_msg_title TEXT NOT NULL DEFAULT ''");
    if (!u.has('expiry_msg_body')) db.exec("ALTER TABLE users ADD COLUMN expiry_msg_body TEXT NOT NULL DEFAULT ''");
    // a user the owner created is an owner user (the owner has no credit limit); earlier versions saved its id here
    db.exec('UPDATE users SET created_by = NULL WHERE created_by IN (SELECT id FROM admins WHERE role = \'owner\')');
    db.exec(`
      CREATE TABLE IF NOT EXISTS operator_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        admin_id INTEGER NOT NULL,
        actor_id INTEGER,
        actor TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        bytes_before INTEGER NOT NULL DEFAULT 0,
        bytes_after INTEGER NOT NULL DEFAULT 0,
        detail TEXT NOT NULL DEFAULT '',
        result TEXT NOT NULL DEFAULT 'ok'
      );
      CREATE INDEX IF NOT EXISTS idx_operator_ledger_admin ON operator_ledger(admin_id, id);
      CREATE TABLE IF NOT EXISTS announcements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        protocols TEXT NOT NULL DEFAULT '[]',
        user_ids TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_by INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  },
  // 8: indexes for the 30-second scheduler and the credit checks. No column or data changes.
  (db) => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_users_credit ON users(created_by, quota_released);
      CREATE INDEX IF NOT EXISTS idx_users_expire ON users(expire_at);
      CREATE INDEX IF NOT EXISTS idx_users_reset ON users(reset_period);
    `);
  },
  // 9 (v1.13.0): per-operator Telegram bots. Each operator may connect its own bot (optional). Token stored encrypted.
  // Webhook secret identifies the bot in the public URL; secret_token validates Telegram's delivery.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS operator_telegram_bots (
        admin_id INTEGER PRIMARY KEY REFERENCES admins(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0,
        bot_token_enc TEXT,
        bot_username TEXT,
        webhook_secret TEXT,
        secret_token TEXT,
        admin_chat_ids TEXT NOT NULL DEFAULT '[]',
        alerts TEXT NOT NULL DEFAULT '{}',
        last_update_id INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_ok_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operator_telegram_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
        telegram_user_id INTEGER NOT NULL,
        panel_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        link_code TEXT,
        code_expires_at INTEGER,
        used_at INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE(admin_id, telegram_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_op_tg_links_admin ON operator_telegram_links(admin_id);
      CREATE INDEX IF NOT EXISTS idx_op_tg_links_code ON operator_telegram_links(link_code);
    `);
  },
  // 10 (v1.13.1): migration tracking table + backup checksum column. Tracks every applied migration
  // (version, name, applied_at, status) so a failed or partial migration is detectable, and records a
  // checksum for full database snapshots so a corrupt backup is never restored silently.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'applied',
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS backups_checksum_placeholder (id INTEGER PRIMARY KEY);
    `);
    // drop the placeholder (kept only so the migration is non-empty on older sql.js paths); harmless if absent
    try { db.exec('DROP TABLE IF EXISTS backups_checksum_placeholder'); } catch { /* ignore */ }
    try { db.exec('ALTER TABLE backups ADD COLUMN checksum TEXT'); } catch { /* column already exists */ }
    // backfill versions that predate this tracking table
    const current = db.pragma('user_version', { simple: true }) as number;
    const ins = db.prepare('INSERT OR IGNORE INTO schema_migrations(version, name, applied_at, status) VALUES (?, ?, ?, ?)');
    for (let v = 1; v <= current; v++) {
      ins.run(v, (MIGRATION_NAMES[v - 1] ?? `migration ${v}`), Date.now(), 'applied');
    }
  },
  // migration 11: durable notification queue
  (db: DB) => {
    const cols = (db.prepare("PRAGMA table_info(notifications)").all() as any[]).map((c) => c.name);
    const add = (name: string, ddl: string) => { if (!cols.includes(name)) { try { db.exec(`ALTER TABLE notifications ADD COLUMN ${name} ${ddl}`); cols.push(name); } catch { /* ignore */ } } };
    add('status', "TEXT NOT NULL DEFAULT 'pending'");
    add('attempts', 'INTEGER NOT NULL DEFAULT 0');
    add('next_attempt_at', 'INTEGER NOT NULL DEFAULT 0');
    add('sent_at', 'INTEGER');
    add('last_error', 'TEXT');
    add('event_key', 'TEXT');
    add('processing_started_at', 'INTEGER');
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_notifications_status_next ON notifications(status, next_attempt_at)'); } catch { /* ignore */ }
    try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_event_key ON notifications(event_key) WHERE event_key IS NOT NULL'); } catch { /* ignore */ }
    try { db.prepare("UPDATE notifications SET status = 'pending', next_attempt_at = 0, processing_started_at = NULL WHERE status = 'sending'").run(); } catch { /* ignore */ }
  },
  // migration 12: drop the external-panel schema (the dual-panel feature was removed)
  (db: DB) => {
    // Only ever drops the tables this feature created; every other table is untouched. A database that
    // never ran the experimental build simply has nothing to drop.
    for (const t of ['external_config_snapshots', 'user_panel_mappings', 'external_users', 'external_sync_logs', 'external_sync_jobs', 'external_panel_health', 'external_panel_credentials', 'subscription_aggregation_logs', 'external_panels']) {
      try { db.exec(`DROP TABLE IF EXISTS ${t}`); } catch { /* ignore */ }
    }
    // users.service_source belonged to the same feature; existing accounts keep working (it defaulted to 'main').
    const cols = (db.prepare('PRAGMA table_info(users)').all() as any[]).map((c) => c.name);
    if (cols.includes('service_source')) {
      try { db.exec('ALTER TABLE users DROP COLUMN service_source'); } catch { /* SQLite without DROP COLUMN: leave it, it is inert */ }
    }
  },
  // 13 (v1.16.3): repair a released migration. v1.14.0 added `download_mbps`/`upload_mbps` to the *body* of
  // migration 7 (v1.12.0) instead of appending a step, so a database stamped 7..12 by v1.12.x/v1.13.x had
  // already "run" step 7 and never received those columns. From v1.14.0 on, every user INSERT therefore failed
  // with `table users has no column named download_mbps` — an HTTP 500, no user created — while reads and the
  // configs of existing users kept working. That is the failure an admin sees after updating from v1.13.x.
  // This step re-asserts every column the earlier steps add, idempotently, so such a database is repaired on
  // the next boot instead of staying broken forever.
  (db: DB) => {
    const cols = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    const ensure = (table: string, added: Set<string>, name: string, decl: string) => {
      if (added.has(name)) return;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
      added.add(name);
    };
    const u = cols('users');
    ensure('users', u, 'allowed_schemes', "TEXT NOT NULL DEFAULT '[]'");
    ensure('users', u, 'allowed_securities', "TEXT NOT NULL DEFAULT '[]'");
    ensure('users', u, 'allowed_transports', "TEXT NOT NULL DEFAULT '[]'");
    ensure('users', u, 'config_count', 'INTEGER NOT NULL DEFAULT 0');
    ensure('users', u, 'created_by', 'INTEGER');
    ensure('users', u, 'conn_limit_enabled', 'INTEGER NOT NULL DEFAULT 0');
    ensure('users', u, 'download_mbps', 'INTEGER NOT NULL DEFAULT 0');
    ensure('users', u, 'upload_mbps', 'INTEGER NOT NULL DEFAULT 0');
    ensure('users', u, 'quota_released', 'INTEGER NOT NULL DEFAULT 0');
    ensure('users', u, 'quota_msg_title', "TEXT NOT NULL DEFAULT ''");
    ensure('users', u, 'quota_msg_body', "TEXT NOT NULL DEFAULT ''");
    ensure('users', u, 'expiry_msg_title', "TEXT NOT NULL DEFAULT ''");
    ensure('users', u, 'expiry_msg_body', "TEXT NOT NULL DEFAULT ''");
    const a = cols('admins');
    ensure('admins', a, 'config_limit', 'INTEGER NOT NULL DEFAULT -1');
    ensure('admins', a, 'quota_bytes', 'INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE INDEX IF NOT EXISTS idx_users_created_by ON users(created_by)');
  },
  // 14 (v1.18.0): CDN management. An account holds an encrypted provider token; a domain is one
  // provider zone imported into the panel (its NS/SSL state is a cache of the last live check);
  // an origin is a panel-side description of what the zone fronts, used to build the A/AAAA record.
  // DNS records themselves are never mirrored here — the provider is the single source of truth.
  `CREATE TABLE IF NOT EXISTS cdn_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL,
    token_enc TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_checked_at INTEGER,
    last_status TEXT NOT NULL DEFAULT 'unknown',
    last_error TEXT
  );
  CREATE TABLE IF NOT EXISTS cdn_domains (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES cdn_accounts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    provider_zone_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'unknown',
    enabled INTEGER NOT NULL DEFAULT 1,
    ssl_mode TEXT,
    ssl_status TEXT NOT NULL DEFAULT 'unknown',
    ns_expected TEXT NOT NULL DEFAULT '[]',
    ns_actual TEXT NOT NULL DEFAULT '[]',
    ns_propagation TEXT NOT NULL DEFAULT 'unknown',
    ns_checked_at INTEGER,
    proxy_mode TEXT NOT NULL DEFAULT 'proxied',
    origin_ip TEXT,
    origin_port INTEGER,
    origin_proto TEXT NOT NULL DEFAULT 'https',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(account_id, provider_zone_id)
  );
  CREATE INDEX IF NOT EXISTS idx_cdn_domains_account ON cdn_domains(account_id);
  CREATE TABLE IF NOT EXISTS cdn_origins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain_id INTEGER NOT NULL REFERENCES cdn_domains(id) ON DELETE CASCADE,
    host TEXT NOT NULL,
    ip TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 443,
    proto TEXT NOT NULL DEFAULT 'https',
    proxy INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_cdn_origins_domain ON cdn_origins(domain_id);
  `,
  // 15 (v1.18.2): immutable usage archive. Deleting a user must never erase its traffic history, and the
  // bytes it consumed stay charged to its operator's credit. Additive only; existing rows are untouched.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS usage_archive (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        created_by INTEGER,
        quota_bytes INTEGER NOT NULL DEFAULT 0,
        used_bytes INTEGER NOT NULL DEFAULT 0,
        lifetime_used INTEGER NOT NULL DEFAULT 0,
        quota_released INTEGER NOT NULL DEFAULT 0,
        deleted_at INTEGER NOT NULL,
        deleted_by INTEGER,
        deleted_by_name TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_usage_archive_creator ON usage_archive(created_by);
      CREATE INDEX IF NOT EXISTS idx_traffic_logs_user ON traffic_logs(user_id, bucket);
    `);
    // repair earlier operator deletions: a user whose creator no longer exists belongs to the owner again
    db.exec('UPDATE users SET created_by = NULL WHERE created_by IS NOT NULL AND created_by NOT IN (SELECT id FROM admins)');
  },
  // 16 (v1.18.3): a restored users backup must not archive the same deleted user twice; the archive row of a
  // deletion is keyed by the user and the deletion time, so a repeated restore is idempotent.
  (db) => {
    try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_archive_dedupe ON usage_archive(user_id, deleted_at)'); } catch { /* keep the old rows; import still checks before insert */ }
  },
  // 17 (v1.19.0): multi-node registry. A node is another Arshia-Panel this instance can drive through its
  // real admin API; a node can carry several locations, a user can be assigned to several nodes, and every
  // remote account this panel created is tracked so a retry updates it instead of creating a duplicate.
  // Additive only: no existing table or row is touched.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        username TEXT NOT NULL,
        password_enc TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'arshia-panel',
        enabled INTEGER NOT NULL DEFAULT 1,
        note TEXT NOT NULL DEFAULT '',
        version TEXT,
        status TEXT NOT NULL DEFAULT 'unknown',
        last_error TEXT,
        last_checked_at INTEGER,
        last_ok_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        created_by INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_url ON nodes(url);

      CREATE TABLE IF NOT EXISTS node_locations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        code TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_node_locations_unique ON node_locations(node_id, code);

      CREATE TABLE IF NOT EXISTS user_nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        location_id INTEGER,
        remote_user_id INTEGER,
        remote_username TEXT,
        secret_enc TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        last_synced_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_user_nodes_unique ON user_nodes(user_id, node_id);
      CREATE INDEX IF NOT EXISTS idx_user_nodes_node ON user_nodes(node_id);

      CREATE TABLE IF NOT EXISTS node_ops (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER,
        user_id INTEGER,
        action TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0,
        detail TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        ip TEXT,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_node_ops_node ON node_ops(node_id, at);
    `);
  },
  // 18 (v1.19.1): a node is identified by what the remote says about itself, and a failure keeps its kind
  // (auth / network / api / timeout) instead of one flattened message. Additive; existing rows are untouched.
  (db) => {
    const cols = (db.prepare('PRAGMA table_info(nodes)').all() as any[]).map((c) => c.name);
    const add = (name: string, ddl: string) => {
      if (cols.includes(name)) return;
      try { db.exec(`ALTER TABLE nodes ADD COLUMN ${name} ${ddl}`); cols.push(name); } catch { /* ignore */ }
    };
    add('instance_name', 'TEXT');
    add('last_error_kind', 'TEXT');
  },
  // 19 (v1.19.2): a node's country is the *destination's* real country, not a label typed by the operator.
  // The columns keep what discovery found: the resolved address, the country code/name, the lookup state
  // ('ok' | 'unknown' | 'pending') and the origin the remote reports about itself. A user also gains
  // `config_source`, so a user can be served by nodes only, by this panel only, or by both — before this the
  // local selection was always included, so a node-only user could never exist. Additive; defaults keep
  // every existing row behaving exactly as before ('both' + no assignments == local configs).
  (db) => {
    const nodeCols = (db.prepare('PRAGMA table_info(nodes)').all() as any[]).map((c) => c.name);
    const addNode = (name: string, ddl: string) => {
      if (nodeCols.includes(name)) return;
      try { db.exec(`ALTER TABLE nodes ADD COLUMN ${name} ${ddl}`); nodeCols.push(name); } catch { /* ignore */ }
    };
    addNode('ip', 'TEXT');
    addNode('country_code', 'TEXT');
    addNode('country_name', 'TEXT');
    addNode('geo_state', "TEXT NOT NULL DEFAULT 'pending'");
    addNode('geo_at', 'INTEGER');
    addNode('public_url', 'TEXT');
    addNode('location_source', "TEXT NOT NULL DEFAULT 'auto'");
    const userCols = (db.prepare('PRAGMA table_info(users)').all() as any[]).map((c) => c.name);
    if (!userCols.includes('config_source')) {
      try { db.exec("ALTER TABLE users ADD COLUMN config_source TEXT NOT NULL DEFAULT 'both'"); } catch { /* ignore */ }
    }
  },
  // 20 (v1.21.0): which transports a server may carry. Empty = every transport (the behaviour before this column).
  // An admin can pin the direct IP server to raw/grpc/reality and the HTTPS name to ws/httpupgrade/xhttp, so one
  // blocked address cannot take the whole panel down; per-transport routing in Settings → Network sits on top.
  // Additive: the column default keeps every existing server producing exactly the same configs as before.
  (db) => {
    const cols = (db.prepare('PRAGMA table_info(servers)').all() as any[]).map((c) => c.name);
    if (!cols.includes('transports')) {
      try { db.exec("ALTER TABLE servers ADD COLUMN transports TEXT NOT NULL DEFAULT '[]'"); } catch { /* ignore */ }
    }
  }
];

export async function openDatabase(file: string, opts: OpenOptions = {}): Promise<DB> {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = await openRawDatabase(file, opts);
  try {
    migrate(db);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

export const MIGRATION_NAMES: string[] = [
  'initial schema',
  'remove cloudflare tunnel, re-point configs to Direct',
  'settings cleanup',
  'v1.5.0 connection profiles',
  'v1.6.0 per-user config selection and admin quotas',
  'v1.10.0 connection limits and history',
  'v1.12.0 operator/reseller quota',
  'v1.12.0 scheduler and credit indexes',
  'v1.13.0 per-operator telegram bots',
  'v1.13.1 migration tracking and backup checksum',
  'v1.13.2 durable notification queue',
  'v1.14.0 drop external panel schema',
  'v1.16.3 repair columns a released migration added into an earlier step',
  'v1.18.0 cdn accounts, domains and origins',
  'v1.18.2 usage archive and owner repair',
  'v1.18.3 archive dedupe for repeated restore',
  'v1.19.0 multi-node registry',
  'v1.19.1 node identity from the remote',
  'v1.19.2 node geolocation and per-user config source',
  'v1.21.0 per-server transport scope for address routing'
];

function acquireMigrationLock(dbFile: string): () => void {
  if (!dbFile || dbFile === ':memory:') return () => {};
  const lockFile = `${dbFile}.migration.lock`;
  const start = Date.now();
  while (Date.now() - start < 10_000) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { fs.rmSync(lockFile, { force: true }); } catch { /* ignore */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let holderAlive = false;
      try {
        const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
        holderAlive = lockHolderAlive(pid);
        if (!holderAlive) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch { /* ignore */ }
      // brief synchronous wait; migrations run at boot before serving traffic
      const until = Date.now() + 25;
      while (Date.now() < until) { /* spin */ }
    }
  }
  throw new Error('migration lock timeout: another process may be migrating the database');
}

export function migrate(db: DB): void {
  const release = acquireMigrationLock(db.file);
  try {
    const current = db.pragma('user_version', { simple: true }) as number;
    for (let i = current; i < MIGRATIONS.length; i++) {
      db.transaction(() => {
        const m = MIGRATIONS[i];
        if (typeof m === 'string') db.exec(m);
        else (m as (db: DB) => void)(db);
        // record the migration when the tracking table exists (created by migration 10)
        try {
          const t = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
          if (t) {
            db.prepare('INSERT OR IGNORE INTO schema_migrations(version, name, applied_at, status) VALUES (?, ?, ?, ?)')
              .run(i + 1, (MIGRATION_NAMES[i] ?? `migration ${i + 1}`), Date.now(), 'applied');
          }
        } catch { /* tracking is best-effort; never block a migration */ }
        db.pragma(`user_version = ${i + 1}`);
      })();
    }
  } catch (e) {
    // best-effort record of the failure (only when the tracking table already exists)
    try {
      const t = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
      if (t) {
        const v = (db.pragma('user_version', { simple: true }) as number) + 1;
        db.prepare('INSERT OR REPLACE INTO schema_migrations(version, name, applied_at, status, error) VALUES (?, ?, ?, ?, ?)')
          .run(v, (MIGRATION_NAMES[v - 1] ?? `migration ${v}`), Date.now(), 'failed', String((e as Error).message).slice(0, 500));
      }
    } catch { /* ignore */ }
    throw e;
  } finally {
    release();
  }
}

export function schemaVersion(): number {
  return MIGRATIONS.length;
}
