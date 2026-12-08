import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openDatabase } from '../../src/db/database.js';
import { lockHolderAlive } from '../../src/db/driver.js';

const linux = fs.existsSync('/proc/self/status');

describe('sql.js lock file after an unclean stop (container restart reuses PIDs)', () => {
  it('is stale when its PID is now this process, its parent, or one of its threads', () => {
    expect(lockHolderAlive(process.pid)).toBe(false);
    expect(lockHolderAlive(process.ppid)).toBe(false);
    if (linux) {
      const tid = fs.readdirSync('/proc/self/task').map(Number).find((t) => t !== process.pid);
      expect(tid).toBeTruthy();
      expect(lockHolderAlive(tid!)).toBe(false);
    }
  });

  it.runIf(linux)('is stale when the PID now runs something that is not Node, and live when it runs Node', async () => {
    const sleeper = spawn('sleep', ['30']);
    const nodeKid = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    try {
      await new Promise((r) => setTimeout(r, 300));
      expect(lockHolderAlive(sleeper.pid!)).toBe(false);
      expect(lockHolderAlive(nodeKid.pid!)).toBe(true);
    } finally {
      sleeper.kill('SIGKILL');
      nodeKid.kill('SIGKILL');
    }
  });

  it('opens the database over a stale lock that names one of our own threads (sql.js)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-lock-'));
    const file = path.join(dir, 'x.db');
    const tid = linux ? fs.readdirSync('/proc/self/task').map(Number).find((t) => t !== process.pid)! : process.pid;
    fs.writeFileSync(`${file}.lock`, String(tid));
    const db = await openDatabase(file, { driver: 'sqljs' });
    expect(db.driver).toBe('sqljs');
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
