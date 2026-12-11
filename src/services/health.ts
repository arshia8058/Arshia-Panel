/**
 * Health verdict built from measured values only.
 *
 * Each check carries the raw number or timestamp it was decided from, so the page can show the measurement next to the
 * status. The thresholds are policy, not measurements: they are listed here in one place and reported as `warn`/`bad`.
 */
export type CheckStatus = 'ok' | 'warn' | 'bad' | 'off';

export interface HealthCheck {
  id: 'memory' | 'disk' | 'xray' | 'mtproto' | 'errors' | 'backup';
  status: CheckStatus;
  /** Measured value: percent (memory, disk used), count (errors), timestamp (backup last run) or null. */
  value: number | null;
}

export interface HealthInput {
  memory: { used: number; total: number } | null;
  disk: { used: number; total: number } | null;
  xray: { enabled: boolean; state: string };
  mtproto: { enabled: boolean; running: boolean };
  errorsLastHour: number;
  backup: { enabled: boolean; lastRunAt: number | null; everyHours: number; lastError: string | null };
  now: number;
}

const HOUR = 3_600_000;

/** Memory: warn ≥ 85 % used, bad ≥ 95 %. Disk used: warn ≥ 90 %, bad ≥ 95 %. */
export function buildHealth(i: HealthInput): { status: Exclude<CheckStatus, 'off'>; checks: HealthCheck[] } {
  const checks: HealthCheck[] = [];
  const memPct = i.memory && i.memory.total > 0 ? (i.memory.used / i.memory.total) * 100 : null;
  checks.push({
    id: 'memory',
    status: memPct == null ? 'off' : memPct >= 95 ? 'bad' : memPct >= 85 ? 'warn' : 'ok',
    value: memPct == null ? null : Math.round(memPct * 10) / 10
  });

  const diskPct = i.disk && i.disk.total > 0 ? (i.disk.used / i.disk.total) * 100 : null;
  checks.push({
    id: 'disk',
    status: diskPct == null ? 'off' : diskPct >= 95 ? 'bad' : diskPct >= 90 ? 'warn' : 'ok',
    value: diskPct == null ? null : Math.round(diskPct * 10) / 10
  });

  checks.push({ id: 'xray', status: !i.xray.enabled ? 'off' : i.xray.state === 'running' ? 'ok' : 'bad', value: null });
  checks.push({ id: 'mtproto', status: !i.mtproto.enabled ? 'off' : i.mtproto.running ? 'ok' : 'bad', value: null });

  checks.push({
    id: 'errors',
    status: i.errorsLastHour >= 20 ? 'bad' : i.errorsLastHour >= 5 ? 'warn' : 'ok',
    value: i.errorsLastHour
  });

  const interval = Math.max(1, i.backup.everyHours) * HOUR;
  const overdue = i.backup.lastRunAt != null && i.now - i.backup.lastRunAt > 2 * interval;
  checks.push({
    id: 'backup',
    status: !i.backup.enabled ? 'off' : i.backup.lastError || overdue ? 'bad' : i.backup.lastRunAt == null ? 'warn' : 'ok',
    value: i.backup.lastRunAt
  });

  const order: Record<CheckStatus, number> = { off: -1, ok: 0, warn: 1, bad: 2 };
  const worst = checks.reduce<CheckStatus>((acc, c) => (order[c.status] > order[acc] ? c.status : acc), 'ok');
  return { status: worst === 'off' ? 'ok' : worst, checks };
}
