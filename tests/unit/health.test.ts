import { describe, expect, it } from 'vitest';
import { buildHealth, type HealthInput } from '../../src/services/health.js';

const base: HealthInput = {
  memory: { used: 300, total: 1000 },
  disk: { used: 300, total: 1000 },
  xray: { enabled: true, state: 'running' },
  mtproto: { enabled: true, running: true },
  errorsLastHour: 0,
  backup: { enabled: true, lastRunAt: 1000, everyHours: 24, lastError: null },
  now: 1000 + 3_600_000
};

const byId = (r: ReturnType<typeof buildHealth>, id: string) => r.checks.find((c) => c.id === id)!;

describe('health verdict', () => {
  it('reports ok when every measured value is inside the thresholds', () => {
    const r = buildHealth(base);
    expect(r.status).toBe('ok');
    expect(r.checks.map((c) => c.id)).toEqual(['memory', 'disk', 'xray', 'mtproto', 'errors', 'backup']);
    expect(byId(r, 'memory')).toMatchObject({ status: 'ok', value: 30 });
  });

  it('uses the documented memory and disk thresholds', () => {
    expect(byId(buildHealth({ ...base, memory: { used: 900, total: 1000 } }), 'memory').status).toBe('warn');
    expect(byId(buildHealth({ ...base, memory: { used: 960, total: 1000 } }), 'memory').status).toBe('bad');
    expect(byId(buildHealth({ ...base, disk: { used: 920, total: 1000 } }), 'disk').status).toBe('warn');
    expect(byId(buildHealth({ ...base, disk: { used: 960, total: 1000 } }), 'disk').status).toBe('bad');
  });

  it('marks a stopped service bad only when that protocol is enabled', () => {
    expect(byId(buildHealth({ ...base, xray: { enabled: true, state: 'stopped' } }), 'xray').status).toBe('bad');
    expect(byId(buildHealth({ ...base, xray: { enabled: false, state: 'stopped' } }), 'xray').status).toBe('off');
    expect(byId(buildHealth({ ...base, mtproto: { enabled: false, running: false } }), 'mtproto').status).toBe('off');
    expect(buildHealth({ ...base, xray: { enabled: false, state: 'stopped' } }).status).toBe('ok');
  });

  it('counts real errors and an overdue or failing backup', () => {
    expect(byId(buildHealth({ ...base, errorsLastHour: 6 }), 'errors')).toMatchObject({ status: 'warn', value: 6 });
    expect(byId(buildHealth({ ...base, errorsLastHour: 25 }), 'errors').status).toBe('bad');
    expect(byId(buildHealth({ ...base, backup: { ...base.backup, lastRunAt: null } }), 'backup').status).toBe('warn');
    expect(byId(buildHealth({ ...base, backup: { ...base.backup, lastRunAt: base.now - 49 * 3_600_000 } }), 'backup').status).toBe('bad');
    expect(byId(buildHealth({ ...base, backup: { ...base.backup, lastError: 'disk full' } }), 'backup').status).toBe('bad');
    expect(buildHealth({ ...base, backup: { ...base.backup, enabled: false } }).status).toBe('ok');
  });

  it('reports the worst check as the overall status', () => {
    expect(buildHealth({ ...base, memory: { used: 900, total: 1000 }, errorsLastHour: 25 }).status).toBe('bad');
    expect(buildHealth({ ...base, memory: { used: 900, total: 1000 } }).status).toBe('warn');
  });

  it('says off, not ok, when a value cannot be measured', () => {
    const r = buildHealth({ ...base, memory: null, disk: null });
    expect(byId(r, 'memory')).toMatchObject({ status: 'off', value: null });
    expect(byId(r, 'disk')).toMatchObject({ status: 'off', value: null });
  });
});
