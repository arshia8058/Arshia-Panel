import { describe, expect, it } from 'vitest';
import { checkNameservers, type NsResolver } from '../../src/modules/cdn/ns.js';

/**
 * NS comparison is pure logic over resolver answers, so it is tested with injected resolvers —
 * no network, and every branch (match / partial / mismatch / unknown) is reachable.
 */
const resolver = (label: string, answer: string[] | Error): NsResolver => ({
  label,
  async resolve() {
    if (answer instanceof Error) throw answer;
    return answer;
  }
});

const expected = ['ns1.example.net', 'ns2.example.net'];

describe('nameserver check', () => {
  it('reports a match when every resolver agrees with the provider', async () => {
    const out = await checkNameservers('example.com', {
      expected,
      resolvers: [resolver('system', expected), resolver('1.1.1.1', [...expected].reverse()), resolver('8.8.8.8', expected)]
    });
    expect(out.propagation).toBe('match');
    expect(out.matchesExpected).toBe(true);
    expect(out.actual).toEqual(expected);
  });

  it('normalises case and the trailing dot before comparing', async () => {
    const out = await checkNameservers('example.com', {
      expected: ['NS1.Example.NET.', 'ns2.example.net'],
      resolvers: [resolver('system', ['ns2.example.net', 'ns1.example.net'])]
    });
    expect(out.propagation).toBe('match');
  });

  it('reports partial when only some viewpoints have moved', async () => {
    const out = await checkNameservers('example.com', {
      expected,
      resolvers: [resolver('system', expected), resolver('1.1.1.1', ['old.registrar.net']), resolver('8.8.8.8', ['old.registrar.net'])]
    });
    expect(out.propagation).toBe('partial');
  });

  it('reports mismatch when the domain still points at the old nameservers', async () => {
    const out = await checkNameservers('example.com', {
      expected,
      resolvers: [resolver('system', ['old1.registrar.net', 'old2.registrar.net']), resolver('1.1.1.1', ['old1.registrar.net'])]
    });
    expect(out.propagation).toBe('mismatch');
    expect(out.matchesExpected).toBe(false);
    expect(out.actual).toEqual(['old1.registrar.net', 'old2.registrar.net']);
  });

  it('reports unknown (never throws) when no resolver can answer', async () => {
    const out = await checkNameservers('nope.invalid', {
      expected,
      resolvers: [resolver('system', Object.assign(new Error('nx'), { code: 'ENOTFOUND' })), resolver('1.1.1.1', Object.assign(new Error('blocked'), { code: 'ETIMEOUT' }))]
    });
    expect(out.propagation).toBe('unknown');
    expect(out.matchesExpected).toBe(false);
    expect(out.perResolver.map((r) => r.error)).toEqual(['ENOTFOUND', 'ETIMEOUT']);
  });

  it('reports unknown when the provider did not tell us the expected nameservers', async () => {
    const out = await checkNameservers('example.com', { expected: [], resolvers: [resolver('system', ['whatever.net'])] });
    expect(out.propagation).toBe('unknown');
    expect(out.matchesExpected).toBe(false);
  });

  it('keeps the system resolver first so `actual` is the panel host view', async () => {
    const out = await checkNameservers('example.com', {
      expected,
      resolvers: [resolver('8.8.8.8', expected), resolver('system', ['other.net'])]
    });
    expect(out.actual).toEqual(['other.net']);
    expect(out.perResolver[0].label).toBe('system');
  });
});
