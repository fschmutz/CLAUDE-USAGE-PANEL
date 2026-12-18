// How a Node entry point ends: its output first, then the process.
//
// A write to a pipe is asynchronous once the kernel's buffer (64 KB) is full,
// and process.exit() drops what is still queued: the reader got a truncated
// JSON with exit code 0. Setting process.exitCode instead would hang the
// command on any handle left open (a readline, a keep-alive socket, a timer),
// so the streams are drained and the exit stays explicit. No deadline on the
// drain: a slow reader gets every byte, as from any other Unix command.

/** Resolves once everything written to `stream` so far was handed to the
 *  system, with the error that stopped it, or null. */
function drained(stream) {
  return new Promise((resolve) => {
    if (stream.errored || stream.destroyed) resolve(stream.errored ?? null);
    else stream.write('', (e) => resolve(e ?? null));
  });
}

/** A reader that left early (`| head -1`) is not a failure of the command. */
const lost = (e) => e !== null && e.code !== 'EPIPE';

const held = new WeakSet();

/** A stream error with no listener is a stack trace; drained() reports it.
 *  One-shot commands get it through runToExit. A long-lived entry point (the
 *  MCP server) calls it first thing: its reader can leave long before it
 *  ends. Idempotent: one listener per stream, however often it is called. */
export function holdErrors() {
  for (const stream of [process.stdout, process.stderr]) {
    if (held.has(stream)) continue;
    held.add(stream);
    stream.on('error', () => {});
  }
}

/** End the process with `code` after stdout and stderr are written out; a
 *  write that failed (disk full) never ends in 0. */
export async function exitDrained(code) {
  holdErrors();
  const errors = await Promise.all([drained(process.stdout), drained(process.stderr)]);
  process.exit(errors.some(lost) ? code || 1 : code);
}

/**
 * Run `main` (resolves to the exit code) and end the process with it;
 * `onError(e)` turns a rejection into a code. A stream error is never thrown:
 * when the reader is gone the command still finishes its work, unread, rather
 * than dying halfway through a switch or a close.
 */
export async function runToExit(main, onError) {
  holdErrors();
  await exitDrained(await main().catch(onError));
}
