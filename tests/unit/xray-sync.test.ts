import { describe, expect, it, vi } from 'vitest';
import { XrayAdapter, type XrayDeps } from '../../src/adapters/xray/service.js';

/**
 * Regression: a second sync() inside the 300 ms debounce window (or a stop()) must not leave the previous
 * caller waiting on a promise whose timer was cancelled. That hang froze PanelCore.syncAdapters forever.
 */
function makeAdapter(): XrayAdapter {
  const deps: XrayDeps = {
    dataDir: '/tmp/arshia-xray-sync-test',
    listInbounds: () => [],
    probe: () => ({ uuid: '00000000-0000-4000-8000-000000000000', password: 'p' }),
    egressLink: () => '',
    log: () => undefined,
    testResults: () => ({}),
    remark: () => 'r',
    reality: () => null,
    basePath: ''
  };
  const a = new XrayAdapter(deps);
  (a as unknown as { binary: { path: string; version: string; source: string } }).binary = { path: '/bin/true', version: 'test', source: 'env' };
  return a;
}

describe('XrayAdapter.sync debounce', () => {
  it('resolves every caller when a second sync arrives inside the window and applies the latest list', async () => {
    const a = makeAdapter();
    const apply = vi.spyOn(a, 'apply').mockResolvedValue(undefined);
    const p1 = a.sync([{ id: 1, username: 'a', creds: { uuid: 'u', password: 'p', mtSecret: '00'.repeat(16) }, allowedProtocols: ['vless'], canConnect: true }]);
    const p2 = a.sync([]);
    await expect(Promise.all([p1, p2])).resolves.toBeDefined();
    expect(apply).toHaveBeenCalledTimes(1);
    // the queued sync runs once more after the first apply finishes
    await new Promise((r) => setTimeout(r, 450));
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('stop() releases a caller waiting on a debounced sync instead of hanging it', async () => {
    const a = makeAdapter();
    const apply = vi.spyOn(a, 'apply').mockResolvedValue(undefined);
    const p = a.sync([]);
    await a.stop();
    await expect(p).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
  });
});
