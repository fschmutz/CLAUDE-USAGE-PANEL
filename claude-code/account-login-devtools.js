// `claudectl account login NAME --devtools`: the browser half of the older
// login path, plugged into account-login.js's skeleton. The CLI's page opens
// in NAME's own Chrome (`claudectl account chrome NAME --only --devtools`,
// already signed in to claude.ai as NAME), and authorize-click.js drives it
// through a loopback DevTools port: focus, Authorize, the redirect to the
// CLI's localhost callback.
//
// Why a human click used to do nothing (measured 2026-11-22): claude.ai keeps
// Authorize disabled until its window has held focus for 700 ms, and a window
// a background process opens on GNOME Wayland gets no focus. Why it is no
// longer the default (seen 2026-12-18): claude.ai's Cloudflare check never
// clears in a DevTools-driven Chrome.
//
// The rules, pinned by tests/account-login.test.js:
// - BROWSER keeps the URL (0600) and hands it to `account chrome` with the
//   CALLER's CLAUDE_CONFIG_DIR, so the Chrome profile's native host keeps
//   naming the live login's, never the dir about to go.
// - The driver never stops the child: only --wait, a signal or the CLI's own
//   exit end the login. A step it cannot make (page not loaded, signed out,
//   button missing, Authorize stayed disabled, click with no redirect,
//   callback refused) is said once, named, and handed to the human, who
//   finishes the sign-in in that window while the CLI keeps listening; a
//   wait that runs out after it names the step. Seen 2026-12-21: a driver
//   that stopped the CLI on a failed step left the human's Authorize a dead
//   localhost port. The click when NAME's Chrome was already open without
//   DevTools, the hCaptcha challenge claude.ai answers a DevTools click with
//   (measured: every time, navigator.webdriver being true), and a Cloudflare
//   check on the way (said once; a wait that runs out on it is named
//   "Cloudflare check not passed") are the human's the same way - none ever
//   touched here. A code page's one-time code is written to the CLI's stdin,
//   never printed.
// - A Chrome this login started (with its DevTools port) is closed at the
//   end: the port must not outlive the login. One already running is left.
// - A profile whose Chrome holds no claude.ai session (no live `sessionKey`
//   cookie) is refused up front with the sign-in step, and `account chrome`
//   is planned before anything runs (Chrome found, the live native host
//   present), so a browser step that cannot happen fails at once.

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {shellQuote} from '../claude-usage-panel@fschmutz.github.io/lib/pure/sessions.js';

import {openAccountChrome} from './account-chrome.js';
import {clickAuthorize, closeBrowser} from './authorize-click.js';
import {browserEndpoint, devtoolsPort} from './cdp.js';
import {keepUrlLine} from './login-url.js';

const CLAUDECTL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'claudectl.js');

/** The BROWSER script: keep the URL, then `account chrome NAME --only
 *  --devtools --url=<the URL>` as the caller. */
export function browserScript({node, claudectl, name, configDir, errFile, urlFile}) {
  const conf = configDir ? `CLAUDE_CONFIG_DIR=${shellQuote(configDir)}; export CLAUDE_CONFIG_DIR`
    : 'unset CLAUDE_CONFIG_DIR';
  return `${keepUrlLine(urlFile)}${conf}\n` +
    `exec ${shellQuote(node)} ${shellQuote(claudectl)} account chrome ` +
    `${shellQuote(name)} --only --devtools "--url=$1" >/dev/null 2>${shellQuote(errFile)}\n`;
}

/** The last line `account chrome` wrote to stderr, for a failure's reason. */
function browserError(errFile) {
  try {
    return fs.readFileSync(errFile, 'utf8').trim().split('\n').pop().replace(/^claudectl: /, '');
  } catch {
    return '';
  }
}

/** Refuse up front what would only fail after the whole wait. */
export function devtoolsPlan(io, name) {
  const chrome = openAccountChrome(io);
  const where = chrome.plan(name); // throws when Chrome is missing
  if (!fs.existsSync(where.host)) {
    throw new Error(`no Claude Code native host at ${where.host}: run \`claude\` once and type /chrome, then retry`);
  }
  // Authorize needs the profile signed in to claude.ai; signed out, the
  // page bounces to /login and the wait runs out for nothing.
  if (chrome.signedIn(name) === false) {
    throw new Error(`${name}: its Chrome is not signed in to claude.ai - sign in there first ` +
      `(\`claudectl account chrome ${name} --url=https://claude.ai/login\`, the emailed link), then retry`);
  }
}

/** Close the Chrome this login started with a DevTools port: only a
 *  running profile whose DevToolsActivePort was written by this run. */
async function closeOurChrome(io, chrome, profileDir, startedAt) {
  const d = {port: devtoolsPort, endpoint: browserEndpoint, ...io.devtools};
  try {
    if (!chrome.running(profileDir)) return;
    if (fs.statSync(path.join(profileDir, 'DevToolsActivePort')).mtimeMs < startedAt - 1000) return;
    const port = d.port(profileDir, startedAt);
    if (port) await closeBrowser(await d.endpoint(port), d.connect);
  } catch {
    // nothing of ours to close
  }
}

/** A driver failure in one line: a named step as is, anything else as a
 *  failed click. */
const stepWhy = (e) => `${e.step ? '' : 'the Authorize click failed: '}${e.message}`;

/** The --devtools mode for account-login.js `runLogin`, one per login. */
export function devtoolsMode(io, env, p) {
  const chrome = openAccountChrome(io);
  const profileDir = chrome.profileDir(p.name);
  const startedAt = Date.now();
  const wasRunning = chrome.running(profileDir);
  let errFile = null;
  let stepError = null;
  let onCheck = false; // a Cloudflare check stands now
  let saidCheck = false; // its line is printed once per login
  return {
    retry: 'pick that account on the Authorize page',
    script({configDir, urlFile}) {
      errFile = path.join(configDir, 'browser.err');
      return browserScript({node: io.nodeBin ?? process.execPath, claudectl: io.claudectlJs ?? CLAUDECTL,
        name: p.name, configDir: env.CLAUDE_CONFIG_DIR || null, errFile, urlFile});
    },
    async drive(url, run, {onManual}) {
      if (run.exited()) return;
      // a callback that throws (stdout closed) is not a failed click
      const say = (why) => {
        try {
          onManual(p, why);
        } catch {
          // nothing to say it on
        }
      };
      try {
        const r = await clickAuthorize({profileDir, authorizeUrl: url, stopped: run.exited, io, since: startedAt,
          timeouts: io.authorizeTimeouts,
          onCode: (code) => run.child.stdin?.write(`${code}\n`),
          onHuman: (why) => {
            onCheck = why !== null;
            if (why && !saidCheck) {
              saidCheck = true;
              say(why);
            }
          }});
        if (r.manual) say(r.manual);
      } catch (e) {
        // The CLI keeps listening: stopping it here is what turned the
        // human's own Authorize into a dead localhost port (2026-12-21).
        stepError = e;
        if (!run.exited()) say(`${stepWhy(e)} - finish the sign-in by hand in that window; the login goes on by itself`);
      }
    },
    timeoutWhat: () => {
      if (onCheck) return 'Cloudflare check not passed';
      return stepError ? `no Authorize (${stepWhy(stepError)})` : 'no Authorize';
    },
    tail() {
      const why = errFile ? browserError(errFile) : '';
      return why ? ` (Chrome did not open: ${why})` : '';
    },
    cleanup: () => (wasRunning ? null : closeOurChrome(io, chrome, profileDir, startedAt)),
  };
}
