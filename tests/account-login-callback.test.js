// The symptom this pins (seen 2026-12-21): the browser came back to the CLI's
// localhost callback after the listener was gone - the driver had given up
// and stopped `claude auth login` - so the sign-in the human finished by hand
// was lost, and a dead port was all that was left. The fake CLI here listens
// on a real loopback port the way the real one does and signs in only when
// the callback GET arrives; the test sends that GET late (after the page
// opened, after the driver gave up) and it must still land, NAME saved.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn as nodeSpawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {URL} from 'node:url';

import {STATE, setup} from './login-world.js';

// The listening `claude auth login`: binds 127.0.0.1:0, hands $BROWSER the
// authorize URL whose redirect_uri is that port (and keeps it in REPORT.url),
// then waits. A callback carrying OUR state and a code writes the login and
// exits 0, like the real one.
const LISTENING_CLI = `
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const {execFileSync} = require('node:child_process');
const dir = process.env.CLAUDE_CONFIG_DIR;
const args = process.argv.slice(2);
const tag = args[args.indexOf('--email') + 1].split('@')[0];
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname !== '/callback' || u.searchParams.get('state') !== process.env.STATE || !u.searchParams.get('code')) {
    res.writeHead(400);
    res.end();
    return;
  }
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({claudeAiOauth: {
    accessToken: 'at-new-' + tag, refreshToken: 'rt-new-' + tag,
    expiresAt: Date.now() + 8 * 3600e3, subscriptionType: 'max'}}), {mode: 0o600});
  fs.writeFileSync(path.join(dir, '.claude.json'),
    JSON.stringify({oauthAccount: {accountUuid: 'u-' + tag, emailAddress: tag + '@example.com'}}));
  res.writeHead(200);
  res.end('signed in', () => process.exit(0));
});
server.listen(0, '127.0.0.1', () => {
  const cb = 'http://localhost:' + server.address().port + '/callback';
  const url = 'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=' + encodeURIComponent(cb) +
    '&state=' + process.env.STATE;
  fs.writeFileSync(process.env.REPORT + '.url', url);
  execFileSync(process.env.BROWSER, [url]);
});
`;

/** How late the human's callback comes back: past every step the driver
 *  takes with FAST timeouts, so a listener stopped by any of them is gone. */
const LATE_MS = 1500;
const FAST = {port: 300, load: 300, button: 300, redirect: 300, poll: 5};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The world with the listening CLI in place of the default fake. */
function listeningWorld() {
  const t = setup();
  const cli = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cu-listen-')), 'claude.cjs');
  fs.writeFileSync(cli, LISTENING_CLI);
  t.io.env = {...t.io.env, STATE};
  t.io.spawn = (cmd, args, opts) => nodeSpawn(process.execPath, [cli, ...args], opts);
  return t;
}

/** The human's browser coming back: once the CLI has handed out its URL,
 *  wait `afterMs`, then GET its redirect_uri the way Chrome does after
 *  Authorize. Resolves {status, at} or {error, at} (a dead port). */
async function comeBack(t, afterMs) {
  const kept = `${t.io.env.REPORT}.url`;
  while (!fs.existsSync(kept)) await sleep(20);
  await sleep(afterMs);
  const redirect = new URL(new URL(fs.readFileSync(kept, 'utf8')).searchParams.get('redirect_uri'));
  redirect.hostname = '127.0.0.1'; // where the CLI listens, whatever localhost resolves to first
  redirect.search = `?code=c-late&state=${STATE}`;
  const at = Date.now();
  try {
    const r = await fetch(redirect, {signal: AbortSignal.timeout(5000)});
    return {status: r.status, at};
  } catch (e) {
    return {error: e.cause?.code ?? e.message, at};
  }
}

/** A DevTools page the driver cannot finish on: `page` is what every probe
 *  reads; a click (mouseReleased) runs onClick on it. No socket, no Chrome. */
function stuckPage(page, onClick = () => {}) {
  const pg = {href: `https://claude.ai/oauth/authorize?code=true&state=${STATE}`, title: 'Claude', cf: false,
    focus: true, challenge: null, notes: '', text: 'Claude Code would like to connect',
    button: {disabled: false, busy: false, x: 400, y: 600, visible: true}, ...page};
  const session = {
    async send(method, params = {}) {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') onClick(pg);
      return {};
    },
    async evaluate(expr) {
      return expr.includes('scrollIntoView') ? Boolean(pg.button) : JSON.parse(JSON.stringify(pg));
    },
    close() {},
  };
  return {
    port: () => 9333,
    targets: async () => [{url: `https://claude.com/cai/oauth/authorize?state=${STATE}`, webSocketDebuggerUrl: 'ws://p'}],
    connect: async () => session,
  };
}

test('default login: a callback that comes back late still finds the CLI listening; NAME is saved', async () => {
  const t = listeningWorld();
  const [login, back] = await Promise.allSettled([t.login({}, {waitS: 20}), comeBack(t, LATE_MS)]);
  assert.deepEqual(back.value, {status: 200, at: back.value.at}, 'the port still answers');
  assert.equal(login.status, 'fulfilled', login.reason?.message);
  assert.equal(login.value.tokenState, 'valid');
  assert.equal(t.s.readProfile('PERSO').credentials.claudeAiOauth.refreshToken, 'rt-new-perso');
  assert.deepEqual(t.left(), []);
});

for (const [what, page, onClick] of [
  ['Authorize stays disabled', {button: {disabled: true, busy: false, x: 400, y: 600, visible: true}},
    undefined],
  ['the click has no redirect', {}, () => {}],
]) {
  test(`--devtools login: ${what}, the driver gives up, the human finishes by hand - the late callback lands, NAME is saved`,
    async () => {
      const t = listeningWorld();
      t.io.devtools = stuckPage(page, onClick);
      t.io.authorizeTimeouts = FAST;
      const said = [];
      const [login, back] = await Promise.allSettled([
        t.loginDevtools({}, {waitS: 20, onManual: (p, why) => said.push({why, at: Date.now()})}),
        comeBack(t, LATE_MS)]);
      assert.deepEqual(back.value, {status: 200, at: back.value.at}, 'the port still answers after the driver gave up');
      assert.equal(login.status, 'fulfilled', login.reason?.message);
      assert.equal(said.length, 1, 'the step the driver could not make is said once');
      assert.match(said[0].why, /by hand in that window/);
      assert.ok(said[0].at < back.value.at, 'said before the human came back');
      assert.equal(login.value.tokenState, 'valid');
      assert.equal(t.s.readProfile('PERSO').credentials.claudeAiOauth.refreshToken, 'rt-new-perso');
      assert.deepEqual(t.left(), []);
    });
}
