import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';

describe('service stability (temp data dir)', () => {
  let first: Awaited<ReturnType<typeof makeApp>>;
  let second: Awaited<ReturnType<typeof makeApp>> | null = null;

  beforeAll(async () => {
    first = await makeApp();
  }, 30000);

  afterAll(async () => {
    try { await second?.close(); } catch { /* ignore */ }
    try { await first?.close(); } catch { /* ignore */ }
  }, 30000);

  it('returns health from a running instance', async () => {
    const res = await first.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.instance).toBe('string');
    // anonymous answers no longer name the release (hardening): the version is served to authenticated callers only
    expect(body.version).toBeUndefined();
  }, 30000);

  it('returns 404 for an unknown route', async () => {
    const res = await first.app.inject({ method: 'GET', url: '/definitely-missing' });
    expect(res.statusCode).toBe(404);
  }, 30000);

  it('handles concurrent health requests', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      first.app.inject({ method: 'GET', url: '/health' })
    ));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
  }, 30000);

  it('restarts cleanly on the same data dir', async () => {
    const dataDir = first.dataDir;
    await first.close();
    first = null as any;
    second = await makeApp(dataDir);
    const res = await second.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
  }, 60000);
});
