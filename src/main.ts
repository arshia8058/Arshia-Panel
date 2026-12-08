import { loadConfig } from './config.js';
import { createContext } from './context.js';
import { buildApp } from './app.js';
import { loadNodeSqlite } from './db/driver.js';
import { loadDotEnv } from './runtime.js';
import { buildPublicUrl, detectPlatform, resolvePublicUrl, resolveStatic, type PublicUrl } from './services/publicurl.js';
import { bannerLines, listeningLines, localUrlFor, readyLines, sourceLabel } from './startup.js';
import { RESTART_EXIT_CODE } from './update/files.js';
import { READY_MESSAGE } from './update/supervisor.js';
import { Gateway } from './services/gateway.js';

const print = (lines: string[]) => console.log(lines.join('\n'));

async function main() {
  const supervised = process.env.ARSHIA_SUPERVISED === '1' && typeof process.send === 'function';
  const hadServerPort = !!process.env.SERVER_PORT?.trim();
  const fromFile = loadDotEnv();
  let droppedFilePort: string | null = null;
  if (fromFile.includes('PORT') && hadServerPort && process.env.PORT?.trim() !== process.env.SERVER_PORT?.trim()) {
    droppedFilePort = process.env.PORT ?? '';
    delete process.env.PORT;
  }
  const config = loadConfig();
  print(bannerLines(config.version));
  if (droppedFilePort !== null) console.log(`[startup] Ignored PORT=${droppedFilePort} from .env because the host set SERVER_PORT=${process.env.SERVER_PORT}.`);
  if (config.dbDriver === 'sqljs' || (config.dbDriver === 'auto' && !loadNodeSqlite())) console.log(`[db] node:sqlite is not available in Node ${process.version}; using sql.js (WASM).`);
  const ctx = await createContext(config);
  const app = await buildApp(ctx);
  const { core } = ctx;

  process.on('unhandledRejection', (reason) => ctx.logs.event('error', 'process', `Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`));
  process.on('uncaughtException', (err) => {
    ctx.logs.event('error', 'process', `Uncaught exception: ${err.message}`);
    ctx.logs.flush();
    try {
      ctx.db.flush();
    } catch {
      /* ignore */
    }
  });

  let gateway: Gateway | null = null;
  let shuttingDown = false;
  const sweep = setInterval(() => {
    ctx.ipLimiter.sweep();
    ctx.subLimiter.sweep();
    ctx.loginGuard.sweep();
    ctx.auth.pruneSessions();
  }, 60_000);
  sweep.unref();
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    ctx.logs.event('info', 'process', `Received ${signal}, shutting down gracefully…`);
    clearInterval(sweep);
    // the Xray child may get the same signal (process-group stop); never crash-restart it while shutting down
    core.xray.markStopping();
    // keep the intended exit code (75 = "restart me" for the update supervisor) even if a step hangs
    const force = setTimeout(() => process.exit(exitCode || 1), 10_000);
    force.unref();
    // open keep-alive panel connections and long-lived proxy tunnels would otherwise keep server.close() waiting forever
    await gateway?.close().catch(() => undefined);
    app.server.closeAllConnections?.();
    await app.close().catch(() => undefined);
    await ctx.close();
    process.exit(exitCode);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGHUP', () => void shutdown('SIGHUP'));
  ctx.updates.setRestartHandler(() => void shutdown('restart', supervised ? RESTART_EXIT_CODE : 0));
  if (supervised) process.on('disconnect', () => void shutdown('supervisor-exit'));

  // 1) open the port first. The public IP:port is the single-port gateway (HTTP panel/API/subscriptions,
  //    WebSocket/HTTPUpgrade transports and MTProto). Fastify's own listener is internal-only (loopback).
  let actualPort: number | null = null;
  if (config.socketPath) {
    await app.listen({ path: config.socketPath });
  } else {
    await app.listen({ port: 0, host: '127.0.0.1' });
    gateway = new Gateway({
      httpServer: app.server,
      basePath: config.basePath,
      routes: () => core.xray.routes(),
      mtproto: (sock, head) => core.mtproto.handle(sock, head),
      mtprotoEnabled: () => core.mtproto.health().running
    });
    actualPort = await gateway.listen(config.port, config.host);
    core.gateway = gateway;
    core.publicPort = actualPort;
  }
  ctx.listenPort = actualPort ?? undefined;
  if (supervised) process.send!({ type: READY_MESSAGE, version: config.version });
  print(listeningLines(config, actualPort, detectPlatform()));

  // 2) public address (env → host IP → saved → discovery) and the READY block
  let resolved: PublicUrl | null = null;
  try {
    resolved = config.socketPath
      ? resolveStatic({ port: undefined, basePath: config.basePath, savedOrigin: ctx.publicUrl.savedOrigin })
      : await resolvePublicUrl({ port: actualPort ?? undefined, basePath: config.basePath, savedOrigin: ctx.publicUrl.savedOrigin });
  } catch {
    resolved = null;
  }
  const cur = ctx.publicUrl.value;
  if (resolved && (!cur || !['discovered', 'fallback', 'saved'].includes(resolved.source))) ctx.publicUrl.set(resolved);
  // the HTTPS name (PUBLIC_DOMAIN / Settings / ALTARE_URL) is the panel's address when there is one
  const https = core.httpsName();
  const shown = https ? buildPublicUrl(`https://${https.name}`, config.basePath, https.source as any) : ctx.publicUrl.value;
  print(
    readyLines({
      config,
      publicUrl: shown,
      localUrl: actualPort ? localUrlFor(config, actualPort) : null,
      setupToken: ctx.auth.currentSetupToken(),
      setupTokenFile: ctx.auth.setupTokenFile,
      dbLabel: ctx.db.driver === 'node' ? 'node:sqlite' : 'sql.js (WASM)'
    })
  );

  // 3) protocol services (Xray download/start, MTProto, bot) — after the port is open
  await core.start();
  await ctx.bot.restart();
  const upd = ctx.updates.onBoot();
  if (upd) console.log(`[update] ${upd.message}`);
  ctx.updates.start();
  ctx.logs.event('info', 'process', `Arshia-Panel ${config.version} started — panel: ${shown?.panelUrl ?? `socket ${config.socketPath}`}${shown ? ` (${sourceLabel(shown.source)})` : ''}, port: ${actualPort ?? 'socket'} (${config.socketPath ? 'socket' : config.portSource}), Node ${process.version}`);
}

export function startServer() {
  main().catch((err) => {
    console.error('\n[Arshia-Panel] startup failed:');
    console.error(err instanceof Error ? err.message : err);
    if (err instanceof Error && err.stack && process.env.LOG_LEVEL === 'debug') console.error(err.stack);
    process.exit(1);
  });
}
