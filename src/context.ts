import path from 'node:path';
import type { AppConfig } from './config.js';
import { openDatabase } from './db/database.js';
import type { DB } from './db/database.js';
import { SecretBox, loadMasterKey } from './security/crypto.js';
import { SettingsService } from './services/settings.js';
import { LogService } from './services/logging.js';
import { SlidingWindowLimiter, LoginGuard } from './security/ratelimit.js';
import { AuthService } from './services/auth.js';
import { ensureWritableDataDir } from './datadir.js';
import { PublicUrlService } from './services/publicurl.js';
import { UpdateService } from './update/service.js';
import { ActivityService, NotificationService } from './services/activity.js';
import { PanelCore } from './services/core.js';
import { TelegramBot } from './modules/telegram/bot.js';
import { SnapshotService, applyPendingRestore } from './services/backup.js';
import { TunnelService } from './services/tunnel.js';
import { httpGet } from './utils/net.js';

export interface AppContext {
  config: AppConfig;
  db: DB;
  box: SecretBox;
  settings: SettingsService;
  logs: LogService;
  auth: AuthService;
  activity: ActivityService;
  notifications: NotificationService;
  core: PanelCore;
  bot: TelegramBot;
  snapshots: SnapshotService;
  tunnel: TunnelService;
  ipLimiter: SlidingWindowLimiter;
  subLimiter: SlidingWindowLimiter;
  loginGuard: LoginGuard;
  publicUrl: PublicUrlService;
  updates: UpdateService;
  listenPort?: number;
  startedAt: number;
  keySource: 'env' | 'file' | 'generated';
  dbFile: string;
  restoredFrom: string | null;
  close(): Promise<void>;
}

export async function createContext(config: AppConfig): Promise<AppContext> {
  ensureWritableDataDir(config.dataDir);
  const dbFile = path.join(config.dataDir, 'arshia-panel.db');
  const restoredFrom = applyPendingRestore(config.dataDir, dbFile);
  const db = await openDatabase(dbFile, { driver: config.dbDriver });
  const mk = loadMasterKey(config.dataDir, config.secretKey);
  const box = new SecretBox(mk.key);
  const settings = new SettingsService(db);
  const logs = new LogService(db, config.quiet);
  const auth = new AuthService(db, settings, config);
  const activity = new ActivityService(db);
  const notifications = new NotificationService(db);
  const publicUrl = new PublicUrlService(config.basePath, {
    load: () => settings.getState('publicOrigin'),
    save: (o) => settings.setState('publicOrigin', o)
  });
  const core = new PanelCore(db, box, settings, logs, activity, notifications, publicUrl, { dataDir: config.dataDir, basePath: config.basePath });
  const bot = new TelegramBot(db, box, logs, activity, core);
  notifications.onNotify((n) => void bot.broadcast(n.kind, `[${n.level.toUpperCase()}] ${n.title}${n.body ? '\n' + n.body : ''}`));
  const tunnel = new TunnelService({
    dataDir: config.dataDir,
    originPort: () => core.internalPort,
    protocol: () => settings.network.tunnelProtocol,
    verify: async (url) => {
      const r = await httpGet(`${url}${config.basePath}/healthz?probe=tunnel`, { timeout: 8000 });
      try {
        return JSON.parse(r.body.toString('utf8')).instance === core.instanceId;
      } catch {
        return false;
      }
    },
    log: (l, m) => logs.event(l, 'tunnel', m),
    onUrl: () => void core.checkServers().catch(() => undefined)
  });
  core.tunnel = tunnel;
  const snapshots = new SnapshotService(db, config.dataDir, dbFile);
  const updates = new UpdateService({ version: config.version, appDir: config.appDir, dataDir: config.dataDir, dbFile, enabled: config.selfUpdate, db, box, logs, settings } as any);
  const ctx: AppContext = {
    config, db, box, settings, logs, auth, activity, notifications, core, bot, snapshots, tunnel,
    ipLimiter: new SlidingWindowLimiter(60_000),
    subLimiter: new SlidingWindowLimiter(60_000),
    loginGuard: new LoginGuard(5, 60_000, 60 * 60_000),
    publicUrl, updates,
    startedAt: Date.now(),
    keySource: mk.source,
    dbFile,
    restoredFrom,
    async close() {
      updates.stop();
      bot.stop();
      await tunnel.stop();
      await core.stop();
      logs.stop();
      db.close();
    }
  };
  if (mk.source === 'generated') logs.event('info', 'security', `Generated new master encryption key at ${path.join(config.dataDir, 'secret.key')} — back this file up.`);
  if (restoredFrom) logs.event('warn', 'backup', `Database restored from snapshot ${restoredFrom}`);
  await auth.bootstrap(logs);
  logs.start();
  return ctx;
}
