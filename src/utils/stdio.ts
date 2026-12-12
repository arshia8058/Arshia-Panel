/**
 * Console output must never take the server down or feed a loop.
 *
 * When the terminal/pipe that reads our stdout/stderr goes away (closed SSH session, host log collector restarted,
 * `| head`), every write fails with EPIPE. Node reports that as an 'error' event on the stream; with no listener it
 * becomes an uncaught exception, whose handler logs an event, which writes to the console, which fails again… and the
 * events table fills the disk. `guardStdio()` installs listeners that swallow those errors and mark the stream dead,
 * after which `safeLog()` stops writing to it.
 */
type Std = NodeJS.WriteStream & { __arshiaGuard?: boolean };

const broken = { stdout: false, stderr: false };

function isPipeError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END' || code === 'ECONNRESET' || code === 'EBADF';
}

function guard(name: 'stdout' | 'stderr', stream: Std | undefined) {
  if (!stream || stream.__arshiaGuard) return;
  stream.__arshiaGuard = true;
  // any error on our own output stream (EPIPE or otherwise) means it is unusable; never rethrow it
  stream.on('error', () => {
    broken[name] = true;
  });
}

/** Install once per process (server and supervisor). Idempotent. */
export function guardStdio() {
  guard('stdout', process.stdout as Std);
  guard('stderr', process.stderr as Std);
}

/** True for errors caused by a closed stdout/stderr pipe (they must not be logged — logging them writes to it again). */
export function isStdioError(err: unknown): boolean {
  if (!isPipeError(err)) return false;
  const e = err as NodeJS.ErrnoException & { syscall?: string };
  // EPIPE from a socket write carries syscall 'write' too, so only call it stdio when stdio is known broken or no fd info
  return broken.stdout || broken.stderr || e.syscall === 'write';
}

export function stdioBroken(which: 'stdout' | 'stderr') {
  return broken[which];
}

/** Write one line to stdout/stderr; never throws, silently stops once the stream is dead. */
export function safeLog(which: 'stdout' | 'stderr', line: string) {
  if (broken[which]) return;
  const stream = which === 'stdout' ? process.stdout : process.stderr;
  if (!stream || stream.destroyed || (stream as any).writableEnded) {
    broken[which] = true;
    return;
  }
  try {
    stream.write(line.endsWith('\n') ? line : line + '\n');
  } catch (err) {
    if (isPipeError(err)) broken[which] = true;
  }
}

/** Test hook. */
export function _resetStdioState() {
  broken.stdout = false;
  broken.stderr = false;
}
