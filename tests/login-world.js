// The world `claudectl account login` tests run in: a throwaway HOME, state
// dir and scratch dir, a live login PRO (saved) and a dead saved PERSO.
// `claude auth login` is a real node child standing in for the CLI (it calls
// $BROWSER, then writes the login the way the real one does); `account
// chrome` and `google-chrome` are stubs that record how they were called.
// No network, no real Chrome.
import {spawn as nodeSpawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {openAccountChrome} from '../claude-code/account-chrome.js';
import {openAccountLogin} from '../claude-code/account-login.js';
import {openStore} from '../claude-code/accounts.js';
import {account, creds, world} from './accounts-world.js';

// The fake `claude auth login`: records what it saw, opens $BROWSER, then
// signs in as the --email account (MODE=other: someone else; MODE=none:
// writes nothing; MODE=sticky: the first account signed in, until REPORT.sticky
// goes), or exits EXIT, or hangs (MODE=hang). MODE=click waits for
// the fake page's Authorize click first; MODE=code reads the pasted code from
// stdin (kept in REPORT.code) first. MODE=listen is the real CLI's shape:
// it listens on 127.0.0.1:0, hands $BROWSER an authorize URL whose
// redirect_uri is that port (kept in REPORT.url), and signs in only when a
// callback carrying OUR state and a code arrives.
const CLAUDE = `
const fs = require('node:fs'), path = require('node:path'), {execFileSync} = require('node:child_process');
const dir = process.env.CLAUDE_CONFIG_DIR;
const args = process.argv.slice(2);
const email = args[args.indexOf('--email') + 1];
const tag = email.split('@')[0];
fs.writeFileSync(process.env.REPORT + '.' + tag, JSON.stringify({dir, args, env: Object.keys(process.env),
  mode: (fs.statSync(dir).mode & 0o777).toString(8), entries: fs.readdirSync(dir)}));
if (process.env.MODE === 'listen') {
  const state = new URL(process.env.AUTH_URL).searchParams.get('state');
  const server = require('node:http').createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const ok = u.pathname === '/callback' && u.searchParams.get('state') === state && u.searchParams.get('code');
    if (ok) signIn();
    res.writeHead(ok ? 200 : 400);
    res.end();
    if (ok) server.close();
  });
  server.listen(0, '127.0.0.1', () => {
    const cb = 'http://localhost:' + server.address().port + '/callback';
    const url = 'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=' + encodeURIComponent(cb) +
      '&state=' + state;
    fs.writeFileSync(process.env.REPORT + '.url', url);
    execFileSync(process.env.BROWSER, [url]);
  });
} else if (process.env.MODE !== 'nobrowser') {
  fs.copyFileSync(process.env.BROWSER, process.env.REPORT + '.browser');
  execFileSync(process.env.BROWSER, [process.env.AUTH_URL]);
}
if (process.env.MODE === 'listen') {
  // signs in from its callback
} else if (process.env.MODE === 'hang' || process.env.MODE === 'nobrowser') setTimeout(() => {}, 60000);
else if (process.env.MODE === 'click') {
  const t = setInterval(() => { if (fs.existsSync(process.env.REPORT + '.clicked')) { clearInterval(t); signIn(); } }, 20);
} else if (process.env.MODE === 'code') {
  let buf = '';
  process.stdin.on('data', (d) => { buf += d; if (buf.includes('\\n')) {
    fs.writeFileSync(process.env.REPORT + '.code', buf.trim()); process.stdin.destroy(); signIn(); } });
} else signIn();
function signIn() {
if (process.env.MODE === 'hang' || process.env.MODE === 'nobrowser') return;
else if (tag.startsWith('beta')) process.exit(2);
else if (process.env.EXIT) process.exit(Number(process.env.EXIT));
else if (process.env.MODE !== 'none') {
  let who = process.env.MODE === 'other' ? 'someone' : tag;
  if (process.env.MODE === 'sticky') {
    // incognito windows share one claude.ai session: the first sign-in sticks
    // until REPORT.sticky is removed (the windows closed)
    const sticky = process.env.REPORT + '.sticky';
    if (fs.existsSync(sticky)) who = fs.readFileSync(sticky, 'utf8');
    else fs.writeFileSync(sticky, tag);
  }
  if (process.env.MODE !== 'account-only') fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({claudeAiOauth: {
    accessToken: 'at-new-' + who, refreshToken: 'rt-new-' + who,
    expiresAt: Date.now() + 8 * 3600e3, subscriptionType: 'max'}}), {mode: 0o600});
  fs.writeFileSync(path.join(dir, '.claude.json'),
    JSON.stringify({oauthAccount: {accountUuid: 'u-' + who, emailAddress: who + '@example.com'}}));
}
}
`;
// The URL the fake CLI hands $BROWSER: what the real one sends, state included.
export const STATE = 'st-Xy_9';
export const AUTH_URL = `https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback&state=${STATE}`;
// The tail of a login error once we stopped the CLI (--wait, a signal).
const PAGE_GONE = 'a sign-in page still open can no longer finish - run the command again';
/** A stopped CLI's error, as a pattern: `head`, then the PAGE_GONE tail. */
export const gone = (head) => new RegExp(`${head}; ${PAGE_GONE}$`);
// The fake claudectl.js the browser script runs: `account chrome NAME --url=U`.
const CHROME = `
require('node:fs').writeFileSync(process.env.REPORT + '.chrome',
  JSON.stringify({argv: process.argv.slice(2), conf: process.env.CLAUDE_CONFIG_DIR ?? null}));
if (process.env.CHROME_FAIL) { console.error('claudectl: Google Chrome not found'); process.exit(1); }
`;

/** Live login PRO, saved PRO, a dead PERSO (no refresh token left). */
// NAME's Chrome cookie store with a claude.ai sessionKey (or not): only the
// name and dates are ever read, as Chrome lays them out.
export const SQLITE = process.getBuiltinModule?.('node:sqlite');
export function cookies(dir, rows) {
  fs.mkdirSync(path.join(dir, 'Default'), {recursive: true});
  const db = new SQLITE.DatabaseSync(path.join(dir, 'Default', 'Cookies'));
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, expires_utc INTEGER, has_expires INTEGER)');
  const add = db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?)');
  for (const r of rows) add.run(r.host ?? '.claude.ai', r.name ?? 'sessionKey', 'x', r.expires ?? 0, r.hasExpires ?? 0);
  db.close();
}
export const chromeTime = (ms) => (BigInt(ms) + 11_644_473_600_000n) * 1000n;

export function setup({env = {}, host = true, platform = 'linux', exec = null, onChild = null, signedIn = true,
  chromeBin = null} = {}) {
  const w = world();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-login-'));
  const report = path.join(scratch, 'report');
  const claude = path.join(scratch, 'claude.cjs');
  const chrome = path.join(scratch, 'claudectl.cjs');
  fs.writeFileSync(claude, CLAUDE);
  fs.writeFileSync(chrome, CHROME);
  // `account chrome` must find a Chrome and the live native host to plan
  const bin = path.join(scratch, 'bin');
  fs.mkdirSync(bin);
  // the plain path's opener: records its argv, opens nothing
  fs.writeFileSync(path.join(bin, 'google-chrome'), '#!/bin/sh\nprintf \'%s\\n\' "$@" >"$REPORT.incognito"\n',
    {mode: 0o755});
  if (host) {
    fs.mkdirSync(path.join(w.home, '.claude', 'chrome'));
    fs.writeFileSync(path.join(w.home, '.claude', 'chrome', 'chrome-native-host'), '#!/bin/sh\n', {mode: 0o755});
  }
  const spawned = [];
  const io = {...w.io, platform, tmpdir: path.join(scratch, 'run'), env: {...env, REPORT: report, AUTH_URL}, pid: 5151,
    claudeBin: '/fake/claude', claudectlJs: chrome, toolDirs: [bin], ...(exec ? {exec} : {}),
    ...(chromeBin ? {chromeBin} : {}),
    spawn: (cmd, args, opts) => {
      spawned.push({cmd, args});
      const child = nodeSpawn(process.execPath, [claude, ...args], opts);
      if (onChild) onChild(child, opts);
      return child;
    }};
  const s = openStore(io);
  s.saveCurrent('PRO');
  s.writeProfile({version: 1, name: 'PERSO', account: account('perso'),
    credentials: {...creds('perso', {refreshToken: undefined, expiresAt: w.io.nowMs - 1}), mcpOAuth: {x: 1}}});
  if (signedIn && SQLITE) cookies(openAccountChrome(io).plan('PERSO').dir, [{}]);
  const snapshot = () => ({
    creds: fs.readFileSync(path.join(w.home, '.claude', '.credentials.json'), 'utf8'),
    cfg: fs.readFileSync(path.join(w.home, '.claude.json'), 'utf8'),
  });
  const read = (suffix) => JSON.parse(fs.readFileSync(`${report}.${suffix}`, 'utf8'));
  return {...w, s, io, spawned, snapshot, read,
    left: () => (fs.existsSync(io.tmpdir) ? fs.readdirSync(io.tmpdir) : []),
    // the default path (incognito plain Chrome) and the --devtools one
    login: (extraEnv = {}, opts = {}) => openAccountLogin({...io, env: {...io.env, ...extraEnv}})
      .login('PERSO', opts),
    loginDevtools: (extraEnv = {}, opts = {}) => openAccountLogin({...io, env: {...io.env, ...extraEnv}})
      .login('PERSO', {devtools: true, ...opts})};
}

// A fake DevTools page for the Authorize click (authorize-click.js).
// The page is a small state machine: Page.bringToFront focuses it, `onFocus`
// and `onClick` (a mouseReleased at the button) move it on. Every CDP call is
// logged. No socket, no Chrome.
export const FAST = {port: 300, load: 300, button: 300, redirect: 300, poll: 5};
export const AUTHORIZE = `https://claude.ai/oauth/authorize?code=true&state=${STATE}`;
export function fakePage({page = {}, onFocus = (p) => { p.button.disabled = false; }, onClick = () => {},
  port = 9333, targets = null} = {}) {
  const log = [];
  const pg = {href: AUTHORIZE, focus: false, notes: '', text: 'Claude Code would like to connect',
    ...page, button: page.button === null ? null : {disabled: true, busy: false, x: 400, y: 600, visible: true,
      ...page.button}};
  const session = {
    async send(method, params = {}) {
      log.push(params.type ? `${method}:${params.type}@${params.x},${params.y}` : method);
      if (method === 'Page.bringToFront' && !pg.focus) {
        pg.focus = true;
        onFocus(pg);
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') onClick(pg);
      return {};
    },
    async evaluate(expr) {
      if (expr.includes('scrollIntoView')) return !!pg.button;
      return JSON.parse(JSON.stringify(pg));
    },
    close() { log.push('close'); },
  };
  const devtools = {
    port: () => port,
    targets: async () => targets ?? [{url: `https://claude.com/cai/oauth/authorize?state=${STATE}`,
      webSocketDebuggerUrl: 'ws://127.0.0.1/page'}, {url: 'https://claude.ai/new', webSocketDebuggerUrl: 'ws://other'}],
    connect: async (ws) => {
      log.push(`connect ${ws}`);
      return session;
    },
  };
  return {devtools, log, pg};
}
