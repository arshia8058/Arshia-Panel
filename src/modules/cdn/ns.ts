import { Resolver } from 'node:dns/promises';

/** One place that answers "which nameservers does the world see for this domain?". */
export interface NsResolver {
  label: string;
  resolve(name: string): Promise<string[]>;
}

const norm = (list: string[]) =>
  [...new Set(list.map((n) => n.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean))].sort();

/** The machine's own resolver — what the panel host itself would use. */
export function systemResolver(): NsResolver {
  return {
    label: 'system',
    async resolve(name) {
      const dns = await import('node:dns/promises');
      return norm(await dns.resolveNs(name));
    }
  };
}

/** A resolver pinned to one public DNS server (1.1.1.1, 8.8.8.8, …). */
export function pinnedResolver(server: string, timeoutMs = 4000): NsResolver {
  return {
    label: server,
    async resolve(name) {
      const r = new Resolver({ timeout: timeoutMs, tries: 1 });
      r.setServers([server]);
      try {
        return norm(await r.resolveNs(name));
      } finally {
        r.cancel();
      }
    }
  };
}

export type Propagation = 'match' | 'partial' | 'mismatch' | 'unknown';

export interface NsCheckResult {
  expected: string[];
  /** What the panel host's own resolver sees. */
  actual: string[];
  perResolver: Array<{ label: string; nameservers: string[]; error: string | null }>;
  /** Every resolver returned exactly the expected set. */
  matchesExpected: boolean;
  propagation: Propagation;
  checkedAt: number;
}

export interface NsCheckOptions {
  expected: string[];
  resolvers?: NsResolver[];
  timeoutMs?: number;
}

/**
 * Resolves a zone's NS from several viewpoints and compares them with what the CDN provider requires.
 *
 * A resolver that fails (blocked UDP/53, NXDOMAIN) is recorded, never thrown: on a locked-down host
 * the panel can still report what its own resolver sees instead of showing an error page.
 */
export async function checkNameservers(zone: string, opts: NsCheckOptions): Promise<NsCheckResult> {
  const expected = norm(opts.expected);
  const resolvers = opts.resolvers ?? [systemResolver(), pinnedResolver('1.1.1.1'), pinnedResolver('8.8.8.8')];
  const perResolver: NsCheckResult['perResolver'] = [];

  await Promise.all(
    resolvers.map(async (r) => {
      try {
        // Normalise whatever the resolver returns: a resolver may answer unsorted or with a trailing dot.
        const nameservers = norm(await withTimeout(r.resolve(zone), opts.timeoutMs ?? 5000));
        perResolver.push({ label: r.label, nameservers, error: null });
      } catch (e) {
        const code = (e as { code?: string }).code ?? (e as Error).message;
        perResolver.push({ label: r.label, nameservers: [], error: String(code) });
      }
    })
  );
  perResolver.sort((a, b) => (a.label === 'system' ? -1 : b.label === 'system' ? 1 : a.label.localeCompare(b.label)));

  const actual = perResolver.find((r) => r.label === 'system')?.nameservers ?? [];
  const answered = perResolver.filter((r) => r.nameservers.length > 0);
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

  let propagation: Propagation;
  if (!expected.length) propagation = 'unknown';
  else if (!answered.length) propagation = 'unknown';
  else {
    const matching = answered.filter((r) => same(r.nameservers, expected)).length;
    propagation = matching === answered.length ? 'match' : matching > 0 ? 'partial' : 'mismatch';
  }

  return {
    expected,
    actual,
    perResolver,
    matchesExpected: expected.length > 0 && same(actual, expected),
    propagation,
    checkedAt: Date.now()
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error('dns timeout'), { code: 'ETIMEOUT' })), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}
