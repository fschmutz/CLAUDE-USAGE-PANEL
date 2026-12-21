// `claudectl account login NAME | --expired`: a fresh Claude Code sign-in for
// a saved account whose login died (the refresh token is gone or refused),
// without touching the live login. `claude auth login --email <NAME's email>`
// runs in an empty throwaway config dir (account-exec.js `loginDir`), and its
// browser step (BROWSER) opens the page in a plain Google Chrome incognito
// window: `google-chrome --incognito URL` on Linux (in a session of its own,
// so a Ctrl-C here never reaches it), `open -na "Google Chrome" --args
// --incognito URL` on macOS. No DevTools port, no profile of ours. The human
// signs in there (the emailed link, or the 6-digit code claude.ai shows when
// the link opened in another window) and clicks Authorize; the CLI's
// localhost callback ends the login. Why not DevTools: claude.ai's Cloudflare
// check ("Performing security verification") never clears in a DevTools-driven
// Chrome (seen 2026-12-18, twice, 600 s each), and passes in a plain one. That
// older path stays behind `--devtools` (account-login-devtools.js, loaded only
// then: the default path never imports the DevTools stack), a mode of the
// same skeleton (`runLogin`).
//
// The rules, each pinned by tests/account-login*.test.js:
// - The live login is refused: Claude Code holds it, and the next sync-back
//   of the live (still dead) credentials would overwrite the fresh profile.
// - `--email` only fills the page in. The login that comes back must carry
//   NAME's saved email (ignoring case) and resolve to NAME among the saved
//   profiles (account id, else email, within its org: activeAccountName), or
//   nothing is saved. Incognito windows share one claude.ai session, so a
//   window left signed in as someone else is the usual cause: said.
// - The child's environment is exec's (childEnv): CLAUDE_CONFIG_DIR is the
//   throwaway dir and the variables that would put another login in front of
//   it are dropped. BROWSER is a script of that dir that keeps the URL in a
//   0600 file, then opens it; the URL goes to `onUrl` for when no window
//   opens (the CLI prints it, never in a --json row or an error).
// - The child's output is never echoed. It has a deadline (--wait, default
//   600 s) and is killed past it; nothing else stops it (a mode gets only
//   {exited, answer}), so a callback that comes back late, from any browser,
//   still finds its listener (tests/account-login-callback.test.js). The
//   error of a CLI we stopped (--wait, a signal) says a page still open can
//   no longer finish.
// - A signal (Ctrl-C, a closed terminal) stops the child and is reported as
//   `interrupted`, so a batch (--expired) stops there.
// - The new login replaces only what it brings: the rest of NAME's stored
//   credentials blob (its mcpOAuth) is kept.
// - The dir is removed afterwards (with its macOS Keychain item and the
//   native-host manifests restored, like an exec dir), on every path.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn as nodeSpawn} from 'node:child_process';

import {activeAccountName, tokenState} from '../claude-usage-panel@fschmutz.github.io/lib/pure/accounts.js';
import {needsAttention} from '../claude-usage-panel@fschmutz.github.io/lib/pure/notices.js';
import {shellQuote} from '../claude-usage-panel@fschmutz.github.io/lib/pure/sessions.js';

import {childEnv, openAccountExec} from './account-exec.js';
import {openStore} from './accounts.js';
import {keepUrlLine} from './login-url.js';
import {claudeBinary, onPath, toolEnv} from './tools.js';

export const DEFAULT_WAIT_S = 600;
const NO_PAGE = 'the CLI opened no page through BROWSER - follow its own browser step';
// Said once we stopped the CLI: its listener is gone with it.
const PAGE_GONE = 'a sign-in page still open can no longer finish - run the command again';
const CLEANUP_MS = 15_000;
const devtoolsModule = () => import('./account-login-devtools.js');

/** The absolute directories of the tool PATH: a relative entry (`.`, `bin`)
 *  would resolve against whatever directory this runs in. */
const absoluteDirs = (io) => toolEnv(io).PATH.split(':').filter((d) => path.isAbsolute(d));

/** The first of names found in the absolute tool dirs, as an absolute path. */
function findTool(io, names) {
  for (const n of names) {
    const dir = absoluteDirs(io).find((d) => onPath(path.join(d, n)));
    if (dir) return path.join(dir, n);
  }
  return null;
}

/** The default path's opener: a plain Google Chrome, incognito, as an
 *  absolute argv (the child's PATH is not ours), behind `setsid` where there
 *  is one. null when no Chrome is found: the URL is then the human's to open,
 *  and the wait goes on. */
export function incognitoOpener(io = {}) {
  if ((io.platform ?? process.platform) === 'darwin') {
    const apps = [io.chromeApp ?? '/Applications/Google Chrome.app',
      path.join(io.homedir ?? os.homedir(), 'Applications', 'Google Chrome.app')];
    return apps.some((a) => fs.existsSync(a)) ? ['/usr/bin/open', '-na', 'Google Chrome', '--args', '--incognito'] : null;
  }
  const chrome = io.chromeBin ?? findTool(io, ['google-chrome-stable', 'google-chrome']);
  if (!chrome) return null;
  const setsid = findTool(io, ['setsid']);
  return [...(setsid ? [setsid] : []), chrome, '--incognito'];
}

/** The default path's BROWSER script: keep the URL, then hand it to the
 *  opener, every stream closed, in the background; it returns at once. */
export function incognitoScript({opener, urlFile}) {
  const open = opener ? `${opener.map(shellQuote).join(' ')} "$1" </dev/null >/dev/null 2>&1 &\n` : '';
  return `${keepUrlLine(urlFile)}${open}exit 0\n`;
}

/** The URL in urlFile, null when it is not there (yet). */
function keptUrl(urlFile) {
  try {
    return fs.readFileSync(urlFile, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** The authorize URL the BROWSER script kept, once it is there; read once
 *  more after the CLI is gone (one done at once still opened its page). */
async function authorizeUrl(urlFile, gone, waitMs = 30_000) {
  for (const end = Date.now() + waitMs; !gone() && Date.now() < end;
    await new Promise((r) => setTimeout(r, 200))) {
    const url = keptUrl(urlFile);
    if (url) return url;
  }
  return keptUrl(urlFile);
}

/** The default mode for `runLogin`: the human signs in and clicks. */
function incognitoMode(p) {
  return {
    retry: 'close every incognito window (they share one claude.ai session), then retry',
    script: ({urlFile}) => incognitoScript({opener: p.browser.opener, urlFile}),
    drive: async (url, run, {onUrl}) => onUrl(p, url),
    timeoutWhat: () => 'no sign-in',
  };
}

/**
 * Bind login to one environment. io: everything openAccountExec takes, plus
 * spawn, claudeBin (the `claude` CLI), and for --devtools nodeBin and
 * claudectlJs (for its browser script).
 */
export function openAccountLogin(io = {}) {
  const store = openStore(io);
  const exec = openAccountExec(io);
  const env = io.env ?? process.env;
  const spawn = (...a) => (io.spawn ?? nodeSpawn)(...a);

  /** What a login of NAME does, without doing it: {name, email, health,
   *  argv, browser: {kind: 'incognito', opener} | {kind: 'devtools'}}. */
  async function plan(name, {devtools = false} = {}) {
    const profile = store.readProfile(name);
    if (!profile) throw new Error(`no saved account named ${name}`);
    if (store.liveAccountName() === profile.name) {
      throw new Error(`${profile.name} is the current login - Claude Code holds it; run \`claude auth login\` there`);
    }
    const email = typeof profile.account?.emailAddress === 'string' ? profile.account.emailAddress : null;
    if (devtools) (await devtoolsModule()).devtoolsPlan(io, profile.name);
    return {
      name: profile.name, email, health: tokenState(profile, store.now()),
      argv: [claudeBinary(io), 'auth', 'login', '--claudeai', ...(email ? ['--email', email] : [])],
      browser: devtools ? {kind: 'devtools'} : {kind: 'incognito', opener: incognitoOpener(io)},
    };
  }

  /** Run the child to its end or the deadline: {child, exited(), done:
   *  {code} | {timedOut} | {interrupted}}. Its stdin is ours (a code page's
   *  code, --devtools). */
  function runChild(argv, childEnvironment, waitMs) {
    const child = spawn(argv[0], argv.slice(1), {stdio: ['pipe', 'ignore', 'ignore'], env: childEnvironment});
    child.stdin?.on('error', () => {}); // a CLI that exited before reading
    let exited = false;
    const done = new Promise((resolve, reject) => {
      // past the deadline: SIGTERM, SIGKILL 5 s later; settled on the exit
      // only, so the dir is never removed under a CLI still writing in it
      let timedOut = false;
      let killer = null;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        killer = setTimeout(() => child.kill('SIGKILL'), 5000);
      }, waitMs);
      let interrupted = false;
      const stop = (sig) => () => {
        interrupted = true;
        child.kill(sig);
      };
      const handlers = {SIGINT: stop('SIGINT'), SIGTERM: stop('SIGTERM'), SIGHUP: stop('SIGHUP')};
      for (const [s, h] of Object.entries(handlers)) process.on(s, h);
      const settle = (fn) => (v) => {
        exited = true;
        clearTimeout(timer);
        clearTimeout(killer);
        for (const [s, h] of Object.entries(handlers)) process.off(s, h);
        fn(v);
      };
      child.on('error', settle(reject));
      child.on('exit', settle((code) => {
        if (interrupted) resolve({interrupted: true});
        else resolve(timedOut ? {timedOut: true} : {code: code ?? 1});
      }));
    });
    return {child, done, exited: () => exited};
  }

  /**
   * Sign NAME in afresh: the incognito window by default, NAME's Chrome
   * driven over DevTools with `devtools`. Resolves to {name, email,
   * tokenState} once the new login is in NAME's profile; throws with a
   * one-line reason otherwise (nothing saved). onUrl(p, url) gets the
   * authorize URL on the default path, for a human to open by hand.
   */
  async function login(name, {devtools = false, waitS = DEFAULT_WAIT_S, onWaiting = () => {}, onManual = () => {},
    onUrl = () => {}} = {}) {
    const p = await plan(name, {devtools});
    exec.sweep();
    const mode = devtools ? (await devtoolsModule()).devtoolsMode(io, env, p) : incognitoMode(p);
    return runLogin(p, mode, {waitS, onWaiting, onManual, onUrl});
  }

  /** The one login skeleton: dir, BROWSER script, child, the mode's driver
   *  on the kept URL, the outcome, the save; the dir removed on every path.
   *  A mode: {retry, script({configDir, urlFile}), drive(url, cli, cbs),
   *  timeoutWhat(), handedOff?(), tail?(), cleanup?()}. `cli` is
   *  {exited(), answer(code)} and nothing more: no mode can stop the child,
   *  whose localhost callback is how a sign-in finished in any browser
   *  lands. handedOff() names the step the mode gave the human (nothing
   *  watches the page after it), for the timeout and exit errors. */
  async function runLogin(p, mode, {waitS, onWaiting, onManual, onUrl}) {
    const configDir = exec.loginDir();
    try {
      const browser = path.join(configDir, 'browser.sh');
      const urlFile = path.join(configDir, 'authorize.url');
      fs.writeFileSync(browser, mode.script({configDir, urlFile}), {mode: 0o700});
      onWaiting(p);
      const run = runChild(p.argv, {...childEnv(env, configDir), BROWSER: browser}, waitS * 1000);
      // all a mode may do with the child: no kill, no wait on it
      const cli = {exited: run.exited, answer: (code) => run.child.stdin?.write(`${code}\n`)};
      const driving = (async () => {
        const url = await authorizeUrl(urlFile, run.exited, io.authorizeTimeouts?.url);
        if (url) await mode.drive(url, cli, {onManual, onUrl});
        else if (!run.exited()) onManual(p, NO_PAGE);
      })().catch(() => {}); // a callback that throws (stdout closed) never takes the login down
      const r = await run.done;
      // a driver stuck on a dead page must not hold the login: 5 s grace
      await Promise.race([driving, new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
      const tail = mode.tail?.() ?? '';
      const step = mode.handedOff?.();
      const after = step ? ` (handed over at: ${step})` : '';
      if (r.interrupted) {
        throw Object.assign(new Error(`${p.name}: interrupted, nothing saved; ${PAGE_GONE}`), {interrupted: true});
      }
      if (r.timedOut) {
        throw new Error(`${p.name}: ${mode.timeoutWhat()}${after} within ${waitS}s, nothing saved${tail}; ${PAGE_GONE}`);
      }
      if (r.code !== 0) throw new Error(`${p.name}: claude auth login exited ${r.code}${after}, nothing saved${tail}`);
      return save(p, configDir, mode.retry);
    } finally {
      // the dir (the fresh credentials) goes whatever the mode's cleanup does
      try {
        await Promise.race([mode.cleanup?.(), new Promise((ok) => setTimeout(ok, CLEANUP_MS).unref?.())]);
      } catch {
        // a cleanup that failed leaves nothing of the login behind either
      } finally {
        exec.removeDir(configDir);
      }
    }
  }

  /** The new login in configDir, checked to be NAME, into NAME's profile. */
  function save(p, configDir, retry) {
    const inside = openStore({...io, env: childEnv(env, configDir)});
    const creds = inside.readLiveCredentials();
    const acct = inside.readLiveAccount();
    if (!creds || !acct) throw new Error(`${p.name}: the sign-in left no login behind, nothing saved`);
    const got = typeof acct.emailAddress === 'string' ? acct.emailAddress : null;
    if (p.email && got?.toLowerCase() !== p.email.toLowerCase()) {
      throw new Error(`${p.name}: signed in as ${got ?? 'an account with no email'}, not ${p.email} - nothing saved; ${retry}`);
    }
    if (activeAccountName(store.listProfiles(), acct) !== p.name) {
      throw new Error(`${p.name}: signed in as ${got ?? 'another account'}, not ${p.name} - nothing saved; ${retry}`);
    }
    const profile = store.readProfile(p.name);
    const saved = {...profile, account: acct, credentials: {...profile.credentials, ...creds},
      savedAt: new Date(store.now()).toISOString()};
    store.writeProfile(saved);
    return {name: p.name, email: got ?? p.email, tokenState: tokenState(saved, store.now())};
  }

  /** The saved logins only a new sign-in repairs, the live one aside. */
  async function expired() {
    const {accounts} = await store.listAccounts({usage: true});
    return accounts.filter((a) => !a.active && needsAttention(a.health)).map((a) => a.name);
  }

  return {plan, login, expired};
}
