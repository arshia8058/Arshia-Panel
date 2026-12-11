import { monitorEventLoopDelay } from 'node:perf_hooks';
import fs from 'node:fs';

const out = process.env.DIAG_METRICS_FILE;
if (!out) process.exit(0);

const h = monitorEventLoopDelay({ resolution: 20 });
h.enable();
let prevCpu = process.cpuUsage();
let prevT = Date.now();

setInterval(() => {
  const now = Date.now();
  const cpu = process.cpuUsage(prevCpu);
  const mem = process.memoryUsage();
  const line = JSON.stringify({
    t: now,
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    heapTotal: mem.heapTotal,
    external: mem.external,
    eldMeanMs: h.mean / 1e6,
    eldMaxMs: h.max / 1e6,
    eldP99Ms: h.percentile(99) / 1e6,
    cpuUserMs: cpu.user / 1000,
    cpuSysMs: cpu.system / 1000,
    intervalMs: now - prevT
  });
  fs.appendFileSync(out, line + '\n');
  h.reset();
  prevCpu = process.cpuUsage();
  prevT = now;
}, 1000).unref();
