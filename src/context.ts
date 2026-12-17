import fs from 'node:fs';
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
import { OperatorBotManager } from './modules/telegram/operator-bots.js';
import { SnapshotService, applyPendingRestore } from './services/backup.js';
import { BackupScheduleService } from './services/backup-schedule.js';
import { OperatorService } from './services/operators.js';
import { AnnouncementService } from './services/announcements.js';
import { CdnService } from './services/cdn.js';
import { NodeService } from './services/nodes/service.js';
import { SystemInfo } from './services/systeminfo.js';
import { PortsService } from './services/ports.js';
import { IpIntelService } from './services/ipintel.js';
import { tcpProbe } from './utils/net.js';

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
  sysinfo: SystemInfo;
  ports: PortsService;
  bot: TelegramBot;
  operatorBots: OperatorBotManager;
  snapshots: SnapshotService;
  backupSchedule: BackupScheduleService;
  operators: OperatorService;
  announcements: AnnouncementService;
  cdn: CdnService;
  nodes: NodeService;
  ipIntel: IpIntelService;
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
  const logs = new LogService(db, config.quiet, 1000, { retentionDays: () => settings.general.eventRetentionDays });
  const auth = new AuthService(db, settings, config);
  const activity = new ActivityService(db);
  const notifications = new NotificationService(db);
  const publicUrl = new PublicUrlService(config.basePath, {
    load: () => settings.getState('publicOrigin'),
    save: (o) => settings.setState('publicOrigin', o)
  });
  const core = new PanelCore(db, box, settings, logs, activity, notifications, publicUrl, { dataDir: config.dataDir, basePath: config.basePath });
  // container-aware resources (cgroup v1/v2) and the real socket table of this network namespace
  const sysinfo = new SystemInfo(process.env.ARSHIA_SYS_ROOT || '/');
  const ports = new PortsService(process.env.ARSHIA_SYS_ROOT || '/', {
    checkerUrl: process.env.ARSHIA_PORT_CHECK_URL || undefined,
    // a hairpin dial is only a hint: short timeout, and the scan has an overall budget on top of it
    selfDial: async (host, port) => (await tcpProbe(host, port, 500)).ok
  });
  const operators = new OperatorService(db, { getState: (k) => settings.getState(k), setState: (k, v) => settings.setState(k, v) });
  const bot = new TelegramBot(db, box, logs, activity, core);
  const operatorBots = new OperatorBotManager(db, box, logs, activity, core, operators, publicUrl as any);
  notifications.onNotify((n) => bot.broadcast(n.kind, `[${n.level.toUpperCase()}] ${n.title}${n.body ? '\n' + n.body : ''}`));
  notifications.start();
  const snapshots = new SnapshotService(db, config.dataDir, dbFile);
  const backupSchedule = new BackupScheduleService({
    snapshots,
    store: { getState: (k) => settings.getState(k), setState: (k, v) => settings.setState(k, v) },
    log: (level, msg) => logs.event(level, 'backup', msg),
    notify: (level, title, body) => void notifications.add(level, 'backup', title, body, 'backup-schedule-failed', 6 * 3600_000)
  });
  const announcements = new AnnouncementService(db);
  const updates = new UpdateService({ version: config.version, appDir: config.appDir, dataDir: config.dataDir, dbFile, enabled: config.selfUpdate, db, box, logs, settings } as any);
  const ctx: AppContext = {
    config, db, box, settings, logs, auth, activity, notifications, core, bot, operatorBots, snapshots, backupSchedule, operators, announcements, sysinfo, ports,
    cdn: new CdnService({ db, box }),
    nodes: new NodeService({ db, box, logs, geo: core.geo }),
    ipIntel: new IpIntelService({ store: { getState: (k) => settings.getState(k), setState: (k, v) => settings.setState(k, v) }, box }),
    ipLimiter: new SlidingWindowLimiter(60_000),
    subLimiter: new SlidingWindowLimiter(60_000),
    loginGuard: new LoginGuard(5, 60_000, 60 * 60_000),
    publicUrl, updates,
    startedAt: Date.now(),
    keySource: mk.source,
    dbFile,
    restoredFrom,
    async close() {
      backupSchedule.stop();
      updates.stop();
      bot.stop();
      await operatorBots.stopAll();
      await core.stop();
      logs.stop();
      db.close();
    }
  };
  // The core is built before the node service, but subscriptions must be able to read node configs.
  core.attachNodes(ctx.nodes);
  // v1.0.1: the Cloudflare quick tunnel was removed; drop a cloudflared binary left by v1.0.0 (best effort).
  try {
    fs.rmSync(path.join(config.dataDir, 'bin', 'cloudflared'), { force: true });
  } catch {
    /* ignore */
  }
  if (mk.source === 'generated') logs.event('info', 'security', `Generated new master encryption key at ${path.join(config.dataDir, 'secret.key')} — back this file up.`);
  if (restoredFrom) logs.event('warn', 'backup', `Database restored from snapshot ${restoredFrom}`);
  await auth.bootstrap(logs);
  await operatorBots.startAll();
  logs.start();
  return ctx;
}
