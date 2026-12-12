import { SysResources } from './sysres.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tcpProbe } from '../utils/net.js';

export interface HostCapabilities {
  checkedAt: number;
  node: string;
  platform: string;
  uid: number | null;
  root: boolean;
  container: string | null;
  memTotal: number;
  cpus: number;
  diskFreeBytes: number | null;
  dataDirWritable: boolean;
  execInDataDir: boolean;
  tunDevice: boolean;
  capNetAdmin: boolean;
  outboundHttps: boolean;
  telegramDc: boolean;
  allocatedPort: string | null;
  notes: string[];
}

function capEff(): bigint {
  try {
    const m = /CapEff:\s*([0-9a-f]+)/i.exec(fs.readFileSync('/proc/self/status', 'utf8'));
    return m ? BigInt('0x' + m[1]) : 0n;
  } catch {
    return 0n;
  }
}

/**
 * Inspects what this host really allows. Nothing here is assumed: each value is measured at runtime.
 * (Inbound UDP reachability cannot be measured from inside the container and is reported as unknown.)
 */
export async function detectCapabilities(dataDir: string): Promise<HostCapabilities> {
  const notes: string[] = [];
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  let execOk = false;
  try {
    const f = path.join(dataDir, `.exec-probe-${process.pid}.sh`);
    fs.writeFileSync(f, '#!/bin/sh\necho exec-ok\n', { mode: 0o700 });
    execOk = spawnSync(f, { encoding: 'utf8', timeout: 5000 }).stdout?.trim() === 'exec-ok';
    fs.rmSync(f, { force: true });
  } catch {
    execOk = false;
  }
  let writable = false;
  try {
    fs.accessSync(dataDir, fs.constants.W_OK);
    writable = true;
  } catch {
    /* no */
  }
  let tun = false;
  try {
    const fd = fs.openSync('/dev/net/tun', 'r+');
    fs.closeSync(fd);
    tun = true;
  } catch {
    tun = false;
  }
  let disk: number | null = null;
  try {
    const s = (fs as any).statfsSync?.(dataDir);
    if (s) disk = Number(s.bavail) * Number(s.bsize);
  } catch {
    /* unsupported */
  }
  const container = process.env.P_SERVER_UUID || fs.existsSync('/home/container') ? 'pterodactyl-style' : fs.existsSync('/.dockerenv') ? 'docker' : null;
  const [https, tg] = await Promise.all([tcpProbe('github.com', 443, 6000), tcpProbe('149.154.167.51', 443, 6000)]);
  const capNetAdmin = (capEff() & (1n << 12n)) !== 0n;
  if (!tun) notes.push('No usable /dev/net/tun: TUN-based VPN servers (OpenVPN, kernel/wireguard-go WireGuard) cannot run here.');
  if (!capNetAdmin) notes.push('No CAP_NET_ADMIN: cannot create network interfaces or routes.');
  if (!execOk) notes.push('Executing binaries from the data folder is not allowed: Xray cannot run.');
  notes.push('Inbound UDP reachability of the allocated port cannot be measured from inside the host.');
  return {
    checkedAt: Date.now(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    uid,
    root: uid === 0,
    container,
    // container limits (cgroup) when they are below the host's
    memTotal: new SysResources(process.env.ARSHIA_SYS_ROOT || '/').memory().total,
    cpus: new SysResources(process.env.ARSHIA_SYS_ROOT || '/').cpu().effective,
    diskFreeBytes: disk,
    dataDirWritable: writable,
    execInDataDir: execOk,
    tunDevice: tun,
    capNetAdmin,
    outboundHttps: https.ok,
    telegramDc: tg.ok,
    allocatedPort: process.env.SERVER_PORT || process.env.PORT || null,
    notes
  };
}
