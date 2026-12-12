import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../../dist/server/db/database.js';
import { loadMasterKey, SecretBox } from '../../dist/server/security/crypto.js';
import { UserService } from '../../dist/server/modules/users/service.js';

const DATA_DIR = process.env.DATA_DIR;
const N = Number(process.env.N || 1000);
const DRIVER = process.env.DB_DRIVER || 'node';
if (!DATA_DIR) { console.error('DATA_DIR required'); process.exit(1); }

const dbFile = path.join(DATA_DIR, 'arshia-panel.db');
fs.mkdirSync(DATA_DIR, { recursive: true });
const { key } = loadMasterKey(DATA_DIR);
const box = new SecretBox(key);
const db = await openDatabase(dbFile, { driver: DRIVER });
const users = new UserService(db, box);

const t0 = Date.now();
let inserted = 0;
const BATCH = 500;
for (let i = 0; i < N; i++) {
  users.create({
    username: `loaduser${i}`,
    quotaBytes: 10 * 1024 ** 3,
    expireAt: Date.now() + 30 * 86400000,
    durationDays: 30,
    startOnFirstUse: false,
    allowedProtocols: ['vless', 'vmess'],
    allowedSchemes: [],
    allowedSecurities: [],
    allowedTransports: [],
    deviceLimit: 0,
    connLimitEnabled: false,
    note: '',
    resetPeriod: 'none'
  });
  inserted++;
  if (inserted % BATCH === 0) console.log(`inserted ${inserted}/${N}`);
}
db.flush?.();
db.close();
console.log(`seeded ${inserted} users in ${Date.now() - t0}ms`);
