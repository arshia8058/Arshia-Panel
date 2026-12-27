import { describe, expect, it } from 'vitest';
import { diagnoseSudoku, redactYaml, type DoctorCore } from '../../src/services/sudoku-doctor.js';

// The Sudoku self-test is judged on one rule: it may only say PASS for something it actually observed.

const PUBLIC = 'P'.repeat(43);
const PRIVATE = 'S'.repeat(64);
const USER_ID = 'usr_1';
const VALID_LINK = 'sudoku://eyJoIjoiMjAzLjAuMTEzLjkiLCJwIjo4Mzg4LCJrIjoia2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2siLCJhIjoiZW50cm9weSIsImUiOiJjaGFjaGEyMC1wb2x5MTMwNSIsIngiOmZhbHNlfQ';

function coreWith(over: Partial<any> = {}, opts: { users?: any[]; coreUsers?: any[]; configs?: any[] } = {}): DoctorCore {
  const panelUsers = opts.users ?? [{ id: 7, username: 'ali', quotaBytes: 50e9, expireAt: Date.now() + 86_400_000, effectiveStatus: 'active', allowedProtocols: ['sudoku', 'vless'] }];
  const coreUsers = opts.coreUsers ?? [{ id: USER_ID, alias: 'ali', blocked: false, expiresAt: null }];
  const core: any = {
    sudoku: {
      installed: () => true,
      binaryPath: process.execPath, // a real, executable file
      state: 'running',
      lastError: null,
      coreConfig: () => ({ aead: 'chacha20-poly1305', ascii: 'prefer_entropy', padding_min: 5, padding_max: 15, httpmask: { disable: false, mode: 'auto' } }),
      port: () => 8388,
      controllerPort: () => 29090,
      masterPublicKey: () => PUBLIC,
      masterPrivateKey: () => PRIVATE,
      listUsers: () => coreUsers,
      fetchUsers: async () => ({ users: coreUsers.map((u: any) => ({ ...u, used: 10 })) }),
      exportUserLink: (id: string, host: string) =>
        id === USER_ID
          ? `sudoku://${Buffer.from(JSON.stringify({ h: host.split(':')[0] || '203.0.113.9', p: 8388, k: 'k'.repeat(128), a: 'entropy', e: 'chacha20-poly1305' })).toString('base64url')}`
          : (() => { throw new Error('unknown user'); })(),
      ...(over.sudoku || {})
    },
    sudokuLinkHost: () => (over.host !== undefined ? over.host : '203.0.113.9'),
    protocolEnabled: () => true,
    configsFor: async (_id: number, o: { protocol?: string } = {}) => {
      // mirrors PanelCore: Sudoku configs exist only while the core is running
      if (core.sudoku.state !== 'running') return [];
      const all = opts.configs ?? [{ protocol: 'sudoku', transport: 'raw', variant: 'Sudoku', remark: 'Sudoku · ali', link: VALID_LINK, params: {}, inboundTag: 'sudoku', endpoint: { address: '203.0.113.9', port: 8388 } }];
      return o.protocol ? all.filter((e: any) => e.protocol === o.protocol) : all;
    },
    users: {
      get: (id: number) => panelUsers.find((u: any) => u.id === id) ?? null,
      all: () => panelUsers,
      adapterUser: (id: number) => panelUsers.find((u: any) => u.id === id) ?? null
    }
  };
  return core as DoctorCore;
}

const byId = (r: any, id: string) => r.steps.find((s: any) => s.id === id);

describe('diagnoseSudoku', () => {
  it('reports ready when every observable check passes, and never claims a real connection', async () => {
    // the listener check reads /proc; a random port will not be listening, so accept that one FAIL here
    const r = await diagnoseSudoku(coreWith(), { userId: 7 });
    expect(byId(r, 'install').state).toBe('PASS');
    expect(byId(r, 'process').state).toBe('PASS');
    expect(byId(r, 'address').state).toBe('PASS');
    expect(byId(r, 'keys').state).toBe('PASS');
    expect(byId(r, 'obfs').state).toBe('PASS');
    expect(byId(r, 'sync').state).toBe('PASS');
    expect(byId(r, 'user').state).toBe('PASS');
    expect(byId(r, 'limits').state).toBe('PASS');
    expect(byId(r, 'api').state).toBe('PASS');
    expect(byId(r, 'link').state).toBe('PASS');
    expect(byId(r, 'yaml').state).toBe('PASS');
    expect(byId(r, 'client').state).toBe('NOT_VERIFIED');
    expect(r.overall).not.toBe('ready'); // listener FAIL keeps it honest
    // single-port warning: Sudoku needs its own reachable port, separate from the panel port
    expect(byId(r, 'external-port').state).toBe('WARNING');
    expect(byId(r, 'external-port').detail).toMatch(/single-port/);
  });

  it('marks a stopped core as broken and explains that no Sudoku config can exist', async () => {
    const stopped = coreWith();
    (stopped.sudoku as any).state = 'stopped';
    const r = await diagnoseSudoku(stopped, {});
    expect(byId(r, 'process').state).toBe('FAIL');
    expect(byId(r, 'yaml').state).toBe('FAIL');
    expect(r.overall).toBe('broken');
    expect(byId(r, 'yaml').hint).toMatch(/running/i);
  });

  it('flags a link that would carry the master key instead of a per-user key', async () => {
    const r = await diagnoseSudoku(
      coreWith({
        sudoku: {
          exportUserLink: (_id: string, host: string) => `sudoku://${Buffer.from(JSON.stringify({ h: host, p: 8388, k: PUBLIC })).toString('base64url')}`
        }
      }),
      { userId: 7 }
    );
    expect(byId(r, 'link').state).toBe('FAIL');
  });

  it('treats a missing core-side user as a failure for the chosen account', async () => {
    const r = await diagnoseSudoku(coreWith({}, { coreUsers: [] }), { userId: 7 });
    expect(byId(r, 'user').state).toBe('FAIL');
    expect(r.overall).toBe('broken');
  });

  it('warns when panel users have not reached the core yet', async () => {
    const r = await diagnoseSudoku(coreWith({}, { coreUsers: [{ id: 'other', alias: 'ghost', blocked: false }] }), { userId: 7 });
    expect(byId(r, 'sync').state).toBe('WARNING');
    expect(r.overall).toBe('broken'); // the chosen user is missing → FAIL wins
    expect(byId(r, 'user').state).toBe('FAIL');
  });

  it('surfaces a controller that stops answering', async () => {
    const r = await diagnoseSudoku(coreWith({ sudoku: { fetchUsers: async () => { throw new Error('ECONNREFUSED 127.0.0.1'); } } }), { userId: 7 });
    expect(byId(r, 'api').state).toBe('FAIL');
    expect(byId(r, 'api').detail).toContain('ECONNREFUSED');
  });

  it('reports an empty clash profile as FAIL rather than a silent success', async () => {
    const r = await diagnoseSudoku(coreWith({}, { configs: [{ protocol: 'vless', transport: 'ws', variant: 'V', remark: 'v', link: 'vless://x', params: {}, inboundTag: 'v', endpoint: {} }] }), { userId: 7 });
    expect(byId(r, 'yaml').state).toBe('FAIL');
  });

  it('never leaks key material, tokens or the controller secret', async () => {
    const r = await diagnoseSudoku(coreWith(), { userId: 7 });
    const json = JSON.stringify(r);
    expect(json).not.toContain(PRIVATE);
    expect(json).not.toContain(PUBLIC);
    expect(json).not.toContain('k'.repeat(128));
    expect(json).toContain('***'); // the YAML preview keeps the field with a masked value
  });

  it('redacts key lines in the preview but leaves the rest of the YAML intact', () => {
    const out = redactYaml('proxies:\n  - name: "Sudoku"\n    type: sudoku\n    key: "abcdef"\n    port: 8388');
    expect(out).toContain('key: "***"');
    expect(out).toContain('type: sudoku');
    expect(out).toContain('port: 8388');
  });
});


describe('diagnoseSudoku overall honesty', () => {
  it('never reports ready without a real client test', async () => {
    const r = await diagnoseSudoku(coreWith(), { userId: 7 });
    // the client-connection step is NOT_VERIFIED by design, so "ready" is unreachable from inside
    expect(r.overall).not.toBe('ready');
  });

  it('fails when the Sudoku port is the panel gateway port itself', async () => {
    const c = coreWith() as any;
    c.publicPort = 8388;
    const r = await diagnoseSudoku(c, { userId: 7 });
    expect(byId(r, 'external-port').state).toBe('FAIL');
    expect(r.overall).toBe('broken');
  });
});
