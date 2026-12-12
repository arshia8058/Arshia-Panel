import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SudokuService, coreBandwidth, summarizeTraffic } from '../../src/services/sudoku.js';

// These tests never start the core binary. The controller is a small local HTTP stub that answers
// with the exact JSON the Go controller produces, so the panel's reading path is what is under test.

const user = (name: string, conns: number, up: number, down: number, upTotal: number, downTotal: number) => ({
  name, blocked: false, exceeded: false, conns, up, down, upTotal, downTotal, used: upTotal + downTotal, limit: 0
});

function makeService(state: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudoku-test-'));
  const settings = {
    getState: (k: string) => state[k] ?? null,
    setState: (k: string, v: string) => { state[k] = v; },
    get: () => ({})
  } as any;
  const box = { encrypt: (v: string) => v, decrypt: (v: string) => v } as any;
  const logs = { event: () => {} } as any;
  return { sudoku: new SudokuService(dir, settings, box, logs), dir };
}

async function startController(routes: Record<string, () => { status?: number; body: string }>) {
  const srv = http.createServer((req, res) => {
    const route = routes[(req.url || '').split('?')[0]];
    if (!route) { res.writeHead(404); res.end('{}'); return; }
    const r = route();
    res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(r.body);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as any).port as number;
  return { srv, port, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

describe('summarizeTraffic', () => {
  it('falls back to the per-user counters when the server-mode stream reports zeros', () => {
    const users = [user('a', 2, 120, 340, 5000, 9000), user('b', 0, 0, 0, 1000, 2000)];
    const r = summarizeTraffic({ up: 0, down: 0, upTotal: 0, downTotal: 0 }, users as any);
    expect(r.source).toBe('users');
    expect(r.traffic).toEqual({ up: 120, down: 340, upTotal: 6000, downTotal: 11000 });
  });

  it('uses the controller stream when it actually carries totals', () => {
    const r = summarizeTraffic({ up: 10, down: 20, upTotal: 111, downTotal: 222 }, [user('a', 1, 0, 0, 1, 1)] as any);
    expect(r.source).toBe('controller');
    expect(r.traffic).toEqual({ up: 10, down: 20, upTotal: 111, downTotal: 222 });
  });

  it('reports nothing instead of zeros when neither source has data', () => {
    expect(summarizeTraffic(null, null)).toEqual({ traffic: null, source: null });
    expect(summarizeTraffic({ up: 0, down: 0, upTotal: 0, downTotal: 0 }, [])).toEqual({ traffic: null, source: null });
  });

  it('keeps a real zero (connected but idle) when users are listed', () => {
    const r = summarizeTraffic(null, [user('idle', 1, 0, 0, 0, 0)] as any);
    expect(r.source).toBe('users');
    expect(r.traffic).toEqual({ up: 0, down: 0, upTotal: 0, downTotal: 0 });
  });
});

describe('coreBandwidth', () => {
  it('writes the pair in the core order [download, upload]', () => {
    // Panel stores [upload, download]; the Go config wants [server->client, client->server].
    expect(coreBandwidth([5, 50])).toEqual([50, 5]);
  });

  it('treats missing or negative values as unlimited', () => {
    expect(coreBandwidth([0, 0])).toEqual([0, 0]);
    expect(coreBandwidth([-1 as any, 20])).toEqual([20, 0]);
  });
});

describe('SudokuService.status against a controller stub', () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup) await cleanup();
    cleanup = null;
  });

  it('serves summed user traffic and marks the source when the stream is zero', async () => {
    const users = { count: 2, active: 1, up: 120, down: 340, users: [user('a', 1, 120, 340, 5000, 9000), user('b', 0, 0, 0, 0, 0)] };
    const ctl = await startController({
      '/version': () => ({ body: '{"version":"0.5.2"}' }),
      '/users': () => ({ body: JSON.stringify(users) }),
      '/traffic': () => ({ body: '{"up":0,"down":0,"upTotal":0,"downTotal":0}\n' }),
      '/memory': () => ({ body: '{"inuse":4096,"oslimit":0}\n' })
    });
    cleanup = ctl.close;
    const { sudoku } = makeService({ 'sudoku.controllerPort': String(ctl.port) });

    const st = await sudoku.status();
    expect(st.controllerOk).toBe(true);
    expect(st.controllerError).toBeNull();
    expect(st.trafficSource).toBe('users');
    expect(st.traffic).toEqual({ up: 120, down: 340, upTotal: 5000, downTotal: 9000 });
    expect(st.live?.active).toBe(1);
  });

  it('reports the controller failure instead of pretending the core is up', async () => {
    const ctl = await startController({
      '/version': () => ({ status: 500, body: '{"error":"boom"}' }),
      '/users': () => ({ status: 500, body: '{}' }),
      '/traffic': () => ({ status: 500, body: '{}' }),
      '/memory': () => ({ status: 500, body: '{}' })
    });
    cleanup = ctl.close;
    const { sudoku } = makeService({ 'sudoku.controllerPort': String(ctl.port) });

    const st = await sudoku.status();
    expect(st.controllerOk).toBe(false);
    expect(st.controllerError).toMatch(/controller \/users/);
    expect(st.traffic).toBeNull();
    expect(st.trafficSource).toBeNull();
  });
});
