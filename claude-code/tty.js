// The one question asked at the terminal a command runs in, read straight
// from /dev/tty (routine-cli.js `update --execute`, account-cli.js
// `login --expired` between two incognito sign-ins).
import {Buffer} from 'node:buffer';
import fs from 'node:fs';

/**
 * What the person types at the terminal this process runs in, or null when
 * there is none to ask: stdin is not a terminal, or /dev/tty cannot be
 * opened. Read straight from /dev/tty, so nothing piped in can answer.
 */
export function typedOnTerminal(question) {
  if (!process.stdin.isTTY) return null;
  let fd;
  try {
    fd = fs.openSync('/dev/tty', 'r+');
  } catch {
    return null;
  }
  try {
    fs.writeSync(fd, question);
    const chunks = [];
    const buf = Buffer.alloc(1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      if (buf.subarray(0, n).includes(0x0a)) break;
    }
    // decoded once: a multibyte character split across reads stays whole
    return Buffer.concat(chunks).toString('utf8').split('\n')[0].replace(/\r$/, '');
  } finally {
    fs.closeSync(fd);
  }
}
