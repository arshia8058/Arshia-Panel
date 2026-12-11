import { describe, expect, it } from 'vitest';
import { IpInfoService } from '../../src/services/ipinfo.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function store() {
  const m = new Map<string, string>();
  return { getState: (k: string) => m.get(k) ?? null, setState: (k: string, v: string) => void m.set(k, v) };
}

describe('IP info cache', () => {
  it('remembers a failed lookup instead of asking the providers again on every poll', async () => {
    let calls = 0;
    const svc = new IpInfoService(store(), [
      [
        'down',
        async () => {
          calls++;
          throw new Error('provider down');
        }
      ]
    ]);
    for (let i = 0; i < 5; i++) {
      expect(svc.peek('5.93.0.1').country).toBeNull();
      await sleep(5);
    }
    expect(calls).toBe(1);
  });

  it('never sends a private address to a provider', async () => {
    let calls = 0;
    const svc = new IpInfoService(store(), [
      [
        'any',
        async () => {
          calls++;
          return { country: 'de' };
        }
      ]
    ]);
    expect(svc.peek('192.168.1.10').state).toBe('unknown');
    expect(svc.peek('10.0.0.2').state).toBe('unknown');
    await sleep(5);
    expect(calls).toBe(0);
  });
});
