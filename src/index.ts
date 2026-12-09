/**
 * Entry point. Decides, before any server code is loaded, whether this process is
 *  - the rollback CLI (`node index.js --rollback`),
 *  - the update supervisor (release bundle default; see update/supervisor.ts), or
 *  - the server itself (dev, tests, Passenger, ARSHIA_SUPERVISOR=0, or the supervised child).
 * The server module is imported lazily so the supervisor stays small.
 */
import { runRollbackCli, runSupervisor, shouldSupervise } from './update/supervisor.js';

// Everything this process creates (database, WAL, secret key, downloaded binaries, backups,
// logs) lives in the data folder and belongs to the account running the panel. Owner-only
// umask means a second, unprivileged account on the same box can never read them.
process.umask(0o077);

if (process.argv.includes('--reset-password')) {
  import('./cli.js').then((m) => m.resetPasswordCli(process.argv)).then((c) => process.exit(c));
} else if (process.argv.includes('--rollback')) {
  process.exitCode = runRollbackCli(process.argv);
} else if (shouldSupervise()) {
  runSupervisor();
} else {
  import('./main.js')
    .then((m) => m.startServer())
    .catch((err) => {
      console.error('[Arshia-Panel] failed to load the server:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
