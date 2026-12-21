// The symptom this pins (seen 2026-12-21): the browser came back to the CLI's
// localhost callback after the listener was gone - the driver had given up
// and stopped `claude auth login` - so the sign-in the human finished by hand
// was lost on a dead port. The fake CLI here (MODE=listen, tests/login-world.js)
// listens on a real loopback port the way the real one does and signs in only
// when the callback GET arrives; the test sends that GET after the page
// opened and, on the --devtools path, after the driver handed the step over.
// It must still land, NAME saved, the CLI never signalled. On the old driver
// the "Authorize stays disabled" case is red on the port itself
// (ECONNREFUSED); the default path pins a rule that already held.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {URL} from 'node:url';

import {FAST, STATE, fakePage, setup} from './login-world.js';

/** How long after the trigger the human's callback comes back. */
const LATE_MS = 1000;
/** Every wait here is bounded: a login that fails early fails the test, never hangs it. */
const BOUND_MS = 15_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolves true once `ready()` holds, false once `gone` settled first;
 *  rejects past BOUND_MS. */
async function until(ready, what, gone) {
  let over = false;
  gone.finally(() => { over = true; }).catch(() => {});
  for (const end = Date.now() + BOUND_MS; !ready(); await sleep(20)) {
    if (over) return false;
    if (Date.now() > end) throw new Error(`never: ${what}`);
  }
  return true;
}

/** The human's browser coming back: once `trigger()` holds, LATE_MS later,
 *  GET the CLI's redirect_uri the way Chrome does after Authorize. Resolves
 *  {status, at} or {error, at} (a dead port). */
async function comeBack(t, login, trigger = () => true) {
  const kept = `${t.io.env.REPORT}.url`;
  if (!(await until(() => fs.existsSync(kept), 'the CLI handed out its URL', login))) {
    throw new Error('the login ended before the CLI handed out its URL');
  }
  // a login that ended before the trigger still gets its GET: a dead port is the symptom
  if (await until(trigger, 'the trigger', login)) await sleep(LATE_MS);
  const redirect = new URL(new URL(fs.readFileSync(kept, 'utf8')).searchParams.get('redirect_uri'));
  redirect.hostname = '127.0.0.1'; // where the CLI listens, whatever localhost resolves to first
  redirect.search = `?code=c-late&state=${STATE}`;
  const at = Date.now();
  try {
    return {status: (await fetch(redirect, {signal: AbortSignal.timeout(5000)})).status, at};
  } catch (e) {
    return {error: e.cause?.code ?? e.message, at};
  }
}

/** The listening world, every signal sent to the CLI recorded: a login that
 *  lands never signals it (only --wait or our own signal may). */
function listening() {
  const kills = [];
  const t = setup({env: {MODE: 'listen'}, onChild: (child) => {
    const kill = child.kill.bind(child);
    child.kill = (sig) => {
      kills.push(sig ?? 'SIGTERM');
      return kill(sig);
    };
  }});
  return {t, kills};
}

function landed({t, kills}, login, back) {
  assert.deepEqual(back.value, {status: 200, at: back.value?.at}, 'the port still answers');
  assert.equal(login.status, 'fulfilled', login.reason?.message);
  assert.equal(login.value.tokenState, 'valid');
  assert.equal(t.s.readProfile('PERSO').credentials.claudeAiOauth.refreshToken, 'rt-new-perso');
  assert.deepEqual(t.left(), []);
  assert.deepEqual(kills, [], 'the CLI was never signalled');
}

test('default login: a callback that comes back late still finds the CLI listening; NAME is saved', async () => {
  const w = listening();
  const login = w.t.login({}, {waitS: 20});
  const [result, back] = await Promise.allSettled([login, comeBack(w.t, login)]);
  landed(w, result, back);
});

const FINISHED_BY_HAND = /finish the sign-in in that window yourself; the login goes on by itself$/;
const devtoolsCases = [
  ['Authorize stays disabled', () => fakePage({onFocus: () => {}}).devtools, FINISHED_BY_HAND],
  ['the click has no redirect', () => fakePage().devtools, FINISHED_BY_HAND],
  ['the DevTools connection fails',
    () => ({...fakePage().devtools, connect: async () => { throw new Error('socket closed'); }}),
    /^the DevTools driver failed: socket closed - click Authorize in that window yourself; the login goes on by itself$/],
];
for (const [what, devtools, says] of devtoolsCases) {
  test(`--devtools login: ${what}, the step is handed over - the human's late callback lands, NAME is saved`,
    async () => {
      const w = listening();
      w.t.io.devtools = devtools();
      w.t.io.authorizeTimeouts = FAST;
      const said = [];
      const login = w.t.loginDevtools({}, {waitS: 20, onManual: (p, why) => said.push({why, at: Date.now()})});
      const [result, back] = await Promise.allSettled([login, comeBack(w.t, login, () => said.length > 0)]);
      landed(w, result, back);
      assert.equal(said.length, 1, 'the step is said once');
      assert.match(said[0].why, says);
      assert.ok(said[0].at < back.value.at, 'said before the human came back');
    });
}
