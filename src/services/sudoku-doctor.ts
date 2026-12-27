import fs from 'node:fs';
import { render } from '../modules/subscriptions/formats.js';
import { SUDOKU_CORE_VERSION, SUDOKU_MIN_MIHOMO } from './sudoku.js';

/** One line of the Sudoku self-test. `detail` never carries key material, tokens or secrets. */
export interface DiagStep {
  id: string;
  title: string;
  state: 'PASS' | 'FAIL' | 'WARNING' | 'NOT_VERIFIED';
  detail: string;
  hint?: string;
}

export interface DiagReport {
  overall: 'ready' | 'attention' | 'broken';
  checkedAt: number;
  userId: number | null;
  username: string | null;
  steps: DiagStep[];
  clashUrl: string | null;
  yamlPreview: string | null;
}

/** The bits of PanelCore the doctor reads. Kept structural so tests can drive it without a real core. */
export interface DoctorCore {
  sudoku: {
    installed(): boolean;
    runnable?(): { ok: boolean; error: string | null };
    readonly binaryPath: string;
    readonly state: 'stopped' | 'starting' | 'running' | 'error';
    readonly lastError?: string | null;
    coreConfig(): any | null;
    port(): number;
    controllerPort(): number;
    masterPublicKey(): string | null;
    masterPrivateKey(): string | null;
    listUsers(): Array<{ id: string; alias: string; blocked?: boolean; expiresAt?: number | null }>;
    fetchUsers(): Promise<any>;
    exportUserLink(userId: string, publicHost: string): string;
    recentLog(lines?: number): string;
  };
  sudokuLinkHost(): string;
  /** The panel gateway's public port, when known: Sudoku needs a second reachable TCP port of its own. */
  publicPort?: number;
  protocolEnabled(p: string): boolean;
  configsFor(userId: number, opts?: { protocol?: string }): Promise<Array<{ protocol: string; link: string }>>;
  users: {
    get(id: number): any;
    all(): any[];
    adapterUser(id: number): any;
  };
}

/** Ports the kernel reports as LISTEN, read from /proc — passive, no socket is opened. */
function listeningPorts(): Set<number> {
  const out = new Set<number>();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let txt = '';
    try {
      txt = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of txt.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || cols[3] !== '0A') continue; // 0A = LISTEN
      const port = parseInt(cols[1].split(':').pop() || '', 16);
      if (Number.isFinite(port)) out.add(port);
    }
  }
  return out;
}

/** Hides key material and controller secrets in any YAML handed back to the UI. */
export function redactYaml(yaml: string): string {
  return yaml
    .replace(/^(\s*key:\s*).*$/gm, '$1"***"')
    .replace(/^(\s*password:\s*).*$/gm, '$1"***"');
}

const step = (id: string, title: string, state: DiagStep['state'], detail: string, hint?: string): DiagStep => ({ id, title, state, detail, hint });

/**
 * Backend self-test for Sudoku: everything that can be proven from inside the panel process.
 * It never starts a core, never dials the proxy port and never claims a real client connection —
 * that last one stays NOT_VERIFIED by design.
 */
export async function diagnoseSudoku(core: DoctorCore, opts: { userId?: number | null; clashUrl?: string | null } = {}): Promise<DiagReport> {
  const steps: DiagStep[] = [];
  const s = core.sudoku;
  const cfgFile = s.coreConfig();
  const host = (core.sudokuLinkHost() || '').trim();
  const port = s.port();
  let preview: string | null = null;

  // 1 — core installed
  let exe = false;
  try {
    fs.accessSync(s.binaryPath, fs.constants.X_OK);
    exe = true;
  } catch {
    exe = false;
  }
  const runnable = s.runnable ? s.runnable() : { ok: exe, error: exe ? null : 'not executable' };
  steps.push(
    s.installed() && exe && runnable.ok
      ? step('install', 'Core installed', 'PASS', `binary present, executable and answers -keygen (${s.binaryPath})`)
      : step('install', 'Core installed', 'FAIL', s.installed() ? `binary is not runnable: ${runnable.error || 'not executable'}` : 'core is not installed', 'Install/replace the core from this page, then run the test again.')
  );

  // 2 — process health
  steps.push(
    s.state === 'running'
      ? step('process', 'Process running', 'PASS', 'the panel is supervising the core process')
      : step('process', 'Process running', 'FAIL', s.state === 'error' ? `core reported an error: ${s.lastError || 'unknown'}` : s.state === 'starting' ? 'core is still starting (controller/listener not verified yet)' : 'core is stopped', 'Start the core; a core that is not verified running produces no Sudoku config in any subscription.')
  );

  // 3 — listener on the expected port (passive /proc check)
  const ports = listeningPorts();
  const listening = ports.has(port);
  steps.push(
    !listening
      ? step('listener', 'Listener on port', 'FAIL', `nothing is listening on ${port}`, 'If the process is running but the port is closed, the core failed to bind — check its log on this page.')
      : step('listener', 'Listener on port', 'PASS', `port ${port} is in LISTEN state`)
  );

  // 3b — external reachability of Sudoku's own port. Sudoku is a raw TCP listener on its own port; it
  // cannot ride the panel's single gateway port or the HTTPS edge. On a single-port host (only the panel
  // port forwarded) the advertised port is unreachable from outside however healthy the core looks here,
  // and the panel cannot prove otherwise from inside — so this is a warning, never a PASS.
  const panelPort = Number(core.publicPort) || 0;
  if (panelPort && port === panelPort) {
    steps.push(step('external-port', 'Sudoku port reachable from outside', 'FAIL', `Sudoku port ${port} is the panel gateway port itself; the core cannot bind it`, 'Choose a different Sudoku port that the host forwards to this server.'));
  } else {
    steps.push(
      step(
        'external-port',
        'Sudoku port reachable from outside',
        'WARNING',
        `Sudoku needs its own reachable TCP port (${port})${panelPort ? `, separate from the panel port ${panelPort}` : ''}; on a single-port host only the panel port is forwarded and ${port} is unreachable from outside`,
        'If this host forwards only one port, Sudoku cannot work here — use the Xray/MTProto configs on the panel port instead. On a VPS, open the Sudoku port in the host firewall/security group.'
      )
    );
  }

  // 4 — advertised address
  const badHost = !host || host === '127.0.0.1' || host === '0.0.0.0' || host === 'localhost';
  steps.push(
    badHost
      ? step('address', 'Public address', 'FAIL', host ? `the generated links would point at ${host}` : 'no domain or public IP is configured for links', 'Set an HTTPS name or a direct public address in Settings; otherwise the per-user link cannot be reached from outside.')
      : step('address', 'Public address', 'PASS', `${host}:${port} (port ${port > 0 && port < 65536 ? 'valid' : 'invalid'})`)
  );

  // 5 — master key + AEAD on disk
  const pub = s.masterPublicKey();
  const priv = s.masterPrivateKey();
  const aead = cfgFile?.aead;
  const keyOk = !!pub && !!priv && pub.length >= 32;
  const aeadOk = aead === 'chacha20-poly1305' || aead === 'aes-128-gcm' || aead === 'none';
  steps.push(
    !keyOk
      ? step('keys', 'Master key + AEAD', 'FAIL', 'the master key pair is missing or too short', 'Restart the core once so the panel can regenerate keys, then re-issue user links.')
      : !aeadOk
        ? step('keys', 'Master key + AEAD', 'FAIL', `the config uses an AEAD the core does not accept (${aead ?? 'missing'})`)
        : step('keys', 'Master key + AEAD', 'PASS', `key pair present; aead ${aead}`)
  );

  // 6 — obfuscation settings actually written to the core config
  const asciiOk = ['prefer_ascii', 'prefer_entropy', 'up_ascii_down_entropy', 'up_entropy_down_ascii'].includes(cfgFile?.ascii);
  const padOk = Number.isInteger(cfgFile?.padding_min) && Number.isInteger(cfgFile?.padding_max) && cfgFile.padding_min >= 0 && cfgFile.padding_max <= 100 && cfgFile.padding_min <= cfgFile.padding_max;
  const maskOk = ['legacy', 'stream', 'poll', 'auto', 'ws'].includes(cfgFile?.httpmask?.mode);
  steps.push(
    !asciiOk || !padOk || !maskOk
      ? step('obfs', 'HTTPMask + table', 'FAIL', `the core config is inconsistent (ascii=${cfgFile?.ascii ?? '?'}, padding=${cfgFile?.padding_min ?? '?'}/${cfgFile?.padding_max ?? '?'}, httpmask=${cfgFile?.httpmask?.mode ?? '?'})`, 'Rewrite the config from this page (Start/Restart) so the panel regenerates it.')
      : step('obfs', 'HTTPMask + table', 'PASS', `${cfgFile.ascii}, padding ${cfgFile.padding_min}/${cfgFile.padding_max}, httpmask ${cfgFile.httpmask.mode}`)
  );

  // 7 — panel users vs core users
  const panel = core.users.all().filter((u: any) => (u.allowedProtocols || []).includes('sudoku'));
  const coreAliases = new Set(s.listUsers().map((u) => u.alias));
  const missing = panel.filter((u: any) => !coreAliases.has(u.username));
  const known = new Set(panel.map((u: any) => u.username));
  const extra = [...coreAliases].filter((a) => !known.has(a));
  steps.push(
    missing.length
      ? step('sync', 'Panel ↔ core users', 'WARNING', `${missing.length} panel user(s) of ${panel.length} are not in the core yet`, 'Open the user once (edit and save) or restart the core; the panel syncs users on write.')
      : extra.length
        ? step('sync', 'Panel ↔ core users', 'WARNING', `${extra.length} core user(s) have no panel account anymore`, 'Deleting the panel user or restarting the core removes orphans.')
        : step('sync', 'Panel ↔ core users', 'PASS', `${panel.length} panel user(s), all present in the core`)
  );

  // 8 — the test subject
  const chosen = opts.userId ? core.users.get(opts.userId) : panel[0];
  const coreUser = chosen ? s.listUsers().find((u) => u.alias === chosen.username) : undefined;
  const expired = !!(coreUser?.expiresAt && coreUser.expiresAt < Date.now());
  steps.push(
    !chosen
      ? step('user', 'Test user', 'WARNING', 'no panel user has the Sudoku protocol enabled', 'Create a user with Sudoku enabled to test the full path.')
      : !coreUser
        ? step('user', 'Test user', 'FAIL', `user ${chosen.username} is missing from the core`, 'Save the user again; the panel adds it to the core registry.')
        : coreUser.blocked || expired
          ? step('user', 'Test user', 'FAIL', `${chosen.username} is ${expired ? 'expired' : 'blocked'} in the core`, 'Unblock or extend the account before testing.')
          : step('user', 'Test user', 'PASS', `${chosen.username} exists, is not blocked and not expired`)
  );

  // 9 — limits as the user model sees them
  const quota = Number(chosen?.quotaBytes ?? 0);
  const expire = chosen?.expireAt ?? null;
  const canConnect = chosen?.effectiveStatus === 'active' || chosen?.effectiveStatus === 'on_hold';
  steps.push(
    !chosen
      ? step('limits', 'Quota + expiry', 'WARNING', 'no user to evaluate')
      : !canConnect
        ? step('limits', 'Quota + expiry', 'FAIL', `user status is ${chosen.effectiveStatus}, so the subscription returns no configs`, 'Activate the account; a suspended/expired user gets an empty subscription by design.')
        : step('limits', 'Quota + expiry', 'PASS', `${quota > 0 ? `${(quota / 1e9).toFixed(2)} GB quota` : 'unlimited volume'}, ${expire ? `expires ${new Date(expire).toISOString().slice(0, 10)}` : 'no expiry'}`)
  );

  // 10 — core API reachable
  try {
    const users = await s.fetchUsers();
    steps.push(step('api', 'Core API', 'PASS', `controller answered; ${Array.isArray(users?.users) ? users.users.length : 0} live user row(s)`));
  } catch (e) {
    steps.push(step('api', 'Core API', 'FAIL', `controller did not answer: ${(e as Error).message}`, 'Check the controller port and the core log below.'));
  }

  // 11 — per-user link can be minted
  if (!chosen || !coreUser) {
    steps.push(step('link', 'User link', 'WARNING', 'skipped: no core-side user to mint a link for'));
  } else {
    try {
      const link = s.exportUserLink(coreUser.id, host ? `${host}:${port}` : '');
      const payload = link.startsWith('sudoku://') ? JSON.parse(Buffer.from(link.slice('sudoku://'.length), 'base64url').toString('utf8')) : null;
      const ok = !!payload && typeof payload.k === 'string' && payload.k.length > 0 && payload.k !== pub;
      steps.push(
        ok
          ? step('link', 'User link', 'PASS', 'a per-user sudoku:// link was generated from the core (key differs from the master key)')
          : step('link', 'User link', 'FAIL', 'the generated link does not carry a per-user key', 'This is the old master-key bug; it must be reported, not shipped.')
      );
    } catch (e) {
      steps.push(step('link', 'User link', 'FAIL', `could not generate a link: ${(e as Error).message}`));
    }
  }

  // 12 — the real subscription path (same functions the /sub route uses)
  if (!chosen) {
    steps.push(step('yaml', 'Subscription YAML', 'WARNING', 'skipped: no user with Sudoku enabled'));
  } else {
    try {
      const entries = await core.configsFor(chosen.id, { protocol: 'sudoku' });
      const out = render('clash', entries as any, { fragment: { packets: 'tlshello', length: '100-200', interval: '10-20' } });
      const has = /(^|\n)\s*type:\s*sudoku\b/.test(out.body);
      preview = redactYaml(out.body.split('\n').slice(0, 22).join('\n'));
      steps.push(
        has
          ? step('yaml', 'Subscription YAML', 'PASS', `the clash path returns ${out.type} with a type: sudoku proxy`)
          : step('yaml', 'Subscription YAML', 'FAIL', `the clash path returns ${entries.length} config(s) and none is Sudoku`, 'Sudoku configs are only generated while the core is running and the protocol is enabled.')
      );
    } catch (e) {
      steps.push(step('yaml', 'Subscription YAML', 'FAIL', `the subscription path threw: ${(e as Error).message}`));
    }
  }

  // 12b — a listening port is not a handshake: the core's own log is the only place a failed KIP exchange shows up
  try {
    const log = String(core.sudoku.recentLog?.(200) ?? '');
    const signatures: Array<[RegExp, string, string]> = [
      [/Failed to read KIP message/i, 'FAIL', 'KIP handshake failed: the client sent a KIP version this core does not speak — Mihomo older than ' + SUDOKU_MIN_MIHOMO + ' fails exactly like this'],
      [/fell back|fallback to/i, 'WARN', 'the core fell back to fallback_address — the TCP connection succeeds but carries no proxy traffic'],
      [/handshake/i, 'WARN', 'handshake errors in the core log: check the client key and the AEAD method'],
      [/auth|key mismatch|invalid key/i, 'FAIL', 'authentication failure: the client key does not match the account key'],
      [/timeout|deadline exceeded/i, 'WARN', 'timeouts in the core log: check reachability of the public endpoint'],
      [/panic|fatal/i, 'FAIL', 'the core reported a fatal error; see the log excerpt below']
    ];
    const hit = signatures.find(([re]) => re.test(log));
    if (hit) {
      const excerpt = log.split('\n').filter((l) => hit[0].test(l)).slice(-2).join(' | ').slice(0, 240);
      steps.push(step('handshake', 'KIP handshake in the core log', hit[1] as any, hit[2], excerpt));
    } else if (log.trim()) {
      steps.push(step('handshake', 'KIP handshake in the core log', 'PASS', 'no handshake failure signature in the last 200 log lines'));
    } else {
      steps.push(step('handshake', 'KIP handshake in the core log', 'NOT_VERIFIED', 'the core has written no log yet (it has not accepted a connection)'));
    }
  } catch (e) {
    steps.push(step('handshake', 'KIP handshake in the core log', 'NOT_VERIFIED', `log unreadable: ${(e as Error).message}`));
  }

  // 13 — the client core must match the server core: Sudoku v0.5.2-1 speaks the 0.5 KIP handshake and Mihomo only
  // adopted that dependency in 1.19.31. Older builds fail with "Failed to read KIP message: EOF" and fall back to
  // 127.0.0.1:80 — a TCP connection that carries no traffic. The panel cannot read the client's core version, so
  // the requirement is stated instead of guessed.
  steps.push(
    step(
      'core-version',
      'Client core version',
      'NOT_VERIFIED',
      `Clash/Mihomo ${SUDOKU_MIN_MIHOMO} or newer is required (server core ${SUDOKU_CORE_VERSION}); older builds fail the KIP handshake with EOF and fall back to 127.0.0.1:80`,
      'If the node is missing while other nodes load, the client core is too old — update the app (or use sing-box/Xray apps for the other configs). The panel never disguises Sudoku as another protocol to work around this.'
    )
  );

  // 14 — what only the owner's device can prove
  steps.push(step('client', 'Real client connection', 'NOT_VERIFIED', 'needs a Mihomo build on your own device; the panel cannot and must not dial the proxy', 'Import the clash link below, pick the Sudoku proxy and open a page; then check traffic here.'));

  // "ready" requires a real client connection to have been proven. The client step (and the client-core
  // version step) are NOT_VERIFIED by design — the panel cannot dial its own proxy as a phone would — so
  // the best honest verdict from inside is "attention" (everything checkable passed, client unproven),
  // never "ready". A FAIL (including an unreachable listener/port) is "broken".
  const overall = steps.some((x) => x.state === 'FAIL') ? 'broken' : 'attention';
  return { overall, checkedAt: Date.now(), userId: chosen?.id ?? null, username: chosen?.username ?? null, steps, clashUrl: opts.clashUrl ?? null, yamlPreview: preview };
}
