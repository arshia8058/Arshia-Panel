import path from 'node:path';
import { loadConfig } from './config.js';
import { openDatabase } from './db/database.js';
import { hashPassword, passwordProblems } from './security/password.js';
import { loadDotEnv } from './runtime.js';

/** `node index.js --reset-password <username> <new password>` — offline recovery (also clears 2FA and sessions). */
export async function resetPasswordCli(argv: string[]): Promise<number> {
  const i = argv.indexOf('--reset-password');
  const [username, password] = [argv[i + 1], argv[i + 2]];
  if (!username || !password) {
    console.error('usage: node index.js --reset-password <username> <new password>');
    return 2;
  }
  const prob = passwordProblems(password);
  if (prob) {
    console.error(prob);
    return 2;
  }
  loadDotEnv();
  const config = loadConfig({ quiet: true });
  const db = await openDatabase(path.join(config.dataDir, 'arshia-panel.db'), { driver: config.dbDriver });
  const a = db.prepare('SELECT id FROM admins WHERE username = ?').get(username) as { id: number } | undefined;
  if (!a) {
    console.error(`admin "${username}" not found`);
    db.close();
    return 1;
  }
  db.prepare('UPDATE admins SET password_hash = ?, password_changed_at = ?, totp_enabled = 0, totp_secret_enc = NULL, disabled = 0 WHERE id = ?').run(await hashPassword(password), Date.now(), a.id);
  db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(a.id);
  db.close();
  console.log(`Password for "${username}" reset; 2FA disabled and sessions revoked. Restart the panel if it is running.`);
  return 0;
}
