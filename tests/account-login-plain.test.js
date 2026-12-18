// `claudectl account login NAME | --expired`, the default path: the CLI's
// page in a plain Google Chrome incognito window (no DevTools: claude.ai's
// Cloudflare check passes there), the sign-in and the Authorize click the
// human's. The world is tests/login-world.js: `google-chrome` is a stub that
// records its argv, `account chrome` one that must never be called.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {main} from '../claude-code/account-cli.js';
import {incognitoOpener, incognitoScript, openAccountLogin} from '../claude-code/account-login.js';
import {AUTH_URL, setup} from './login-world.js';

// The opener runs detached: its record may land just after the CLI is done.
async function opened(t) {
  const file = `${t.io.env.REPORT}.incognito`;
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 20));
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : null;
}

// A DevTools step anywhere on the default path fails the test that hits it.
const noDevtools = {port: () => assert.fail('DevTools port read'), endpoint: () => assert.fail('DevTools endpoint'),
  connect: () => assert.fail('DevTools connect')};

test('default login: an incognito plain Chrome opens the page; NAME is saved, nothing else touched', async () => {
  // signed out of claude.ai in NAME's Chrome and no native host: the default
  // path needs neither
  const t = setup({signedIn: false, host: false});
  t.io.devtools = noDevtools;
  const before = t.snapshot();
  const pro = fs.readFileSync(path.join(t.s.dir, 'PRO.json'), 'utf8');
  const urls = [];
  const r = await t.login({}, {onUrl: (p, url) => urls.push([p.name, url])});
  assert.deepEqual(r, {name: 'PERSO', email: 'perso@example.com', tokenState: 'valid'});
  assert.deepEqual(await opened(t), ['--incognito', AUTH_URL], 'plain Chrome, incognito, the URL alone');
  assert.ok(!fs.existsSync(`${t.io.env.REPORT}.chrome`), 'never `account chrome` (its DevTools port)');
  assert.deepEqual(urls, [['PERSO', AUTH_URL]], 'the URL handed over for a human to open');
  const saved = t.s.readProfile('PERSO');
  assert.equal(saved.credentials.claudeAiOauth.refreshToken, 'rt-new-perso');
  assert.deepEqual(saved.credentials.mcpOAuth, {x: 1}, 'the rest of the stored blob is kept');
  assert.deepEqual(t.read('perso').args, ['auth', 'login', '--claudeai', '--email', 'perso@example.com']);
  assert.deepEqual(t.snapshot(), before, 'live credentials and ~/.claude.json byte-identical');
  assert.equal(fs.readFileSync(path.join(t.s.dir, 'PRO.json'), 'utf8'), pro);
  assert.deepEqual(t.left(), [], 'config dir removed');
});

test('default login: another email signed in is refused, NAME byte-identical, the dir removed', async () => {
  const t = setup();
  const file = path.join(t.s.dir, 'PERSO.json');
  const before = fs.readFileSync(file, 'utf8');
  const live = t.snapshot();
  await assert.rejects(t.login({MODE: 'other'}), new RegExp('^Error: PERSO: signed in as someone@example.com, ' +
    'not perso@example.com - nothing saved; close every incognito window \\(they share one claude.ai session\\), then retry$'));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(t.snapshot(), live);
  assert.deepEqual(t.left(), []);
});

test('default login: the dir is removed after an exit code, no login, a timeout and an interrupt; nothing saved', async () => {
  const t = setup();
  const file = path.join(t.s.dir, 'PERSO.json');
  const before = fs.readFileSync(file, 'utf8');
  const live = t.snapshot();
  await assert.rejects(t.login({EXIT: '3'}), /^Error: PERSO: claude auth login exited 3, nothing saved$/);
  assert.deepEqual(t.left(), []);
  await assert.rejects(t.login({MODE: 'none'}), /^Error: PERSO: the sign-in left no login behind, nothing saved$/);
  assert.deepEqual(t.left(), []);
  await assert.rejects(t.login({MODE: 'hang'}, {waitS: 1}), /^Error: PERSO: no sign-in within 1s, nothing saved$/);
  assert.deepEqual(t.left(), []);
  // Ctrl-C (or a closed terminal) once the page is open
  for (const sig of ['SIGINT', 'SIGHUP']) {
    const e = await t.login({MODE: 'hang'}, {waitS: 30, onUrl: () => process.emit(sig)}).catch((x) => x);
    assert.match(e.message, /^PERSO: interrupted, nothing saved$/);
    assert.equal(e.interrupted, true, `${sig} stops a batch`);
    assert.deepEqual(t.left(), [], `removed after ${sig}`);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(t.snapshot(), live);
});

test('default login: the live login and an unknown name are refused before anything runs', async () => {
  const t = setup();
  const l = openAccountLogin(t.io);
  await assert.rejects(l.login('PRO'), /PRO is the current login/);
  await assert.rejects(l.login('NOPE'), /no saved account named NOPE/);
  assert.deepEqual(t.spawned, []);
  assert.deepEqual(t.left(), []);
});

test('default login: no Chrome found still signs in - the URL is the human\'s to open', async () => {
  const t = setup();
  const io = {...t.io, toolDirs: [fs.mkdtempSync(path.join(os.tmpdir(), 'cu-nochrome-'))]};
  assert.equal(openAccountLogin(io).plan('PERSO').opener, null);
  const urls = [];
  const r = await openAccountLogin(io).login('PERSO', {onUrl: (p, url) => urls.push(url)});
  assert.equal(r.tokenState, 'valid');
  assert.deepEqual(urls, [AUTH_URL]);
  assert.equal(await opened(t), null, 'nothing opened');
});

test('login CLI: --dry-run prints the incognito plan and spawns nothing; --devtools the other one', async () => {
  const t = setup();
  let text = '';
  const io = {...t.io, stdout: (s) => { text += s; }};
  assert.equal(await main(['login', 'PERSO', '--dry-run'], io), 0);
  assert.match(text, /^PERSO: would run claude auth login --email perso@example.com in a throwaway config dir, its page in an incognito Chrome window \(\/.*\/google-chrome --incognito URL\), no DevTools; the current login untouched\n$/);
  text = '';
  assert.equal(await main(['login', 'PERSO', '--dry-run', '--devtools'], io), 0);
  assert.match(text, /its page in PERSO's Chrome, Authorize clicked over DevTools;/);
  assert.deepEqual(t.spawned, []);
  assert.deepEqual(t.left(), []);
});

test('login CLI: the URL is printed for a human, never a token; --json rows carry no URL (stderr does)', async () => {
  const t = setup();
  let text = '';
  let errText = '';
  const io = {...t.io, stdout: (s) => { text += s; }, stderr: (s) => { errText += s; }};
  assert.equal(await main(['login', 'PERSO'], io), 0);
  assert.match(text, /^PERSO: an incognito Chrome window opens: sign in as perso@example.com/);
  assert.ok(text.includes(`PERSO: no window? open in a private window: ${AUTH_URL}\n`));
  assert.match(text, /PERSO: signed in again \(perso@example.com\), token valid\n$/);
  assert.doesNotMatch(text + errText, /at-new-|rt-new-/);
  text = '';
  errText = '';
  assert.equal(await main(['login', 'PERSO', '--json'], io), 0);
  const rows = JSON.parse(text);
  assert.deepEqual(rows, [{name: 'PERSO', email: 'perso@example.com', tokenState: 'valid', ok: true}]);
  assert.ok(errText.includes(AUTH_URL));
  assert.doesNotMatch(text + errText, /at-new-|rt-new-/);
});

test('incognitoOpener: an absolute google-chrome on Linux, `open -na` on macOS, null when none', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-opener-'));
  assert.equal(incognitoOpener({platform: 'linux', env: {}, toolDirs: [bin]}), null);
  fs.writeFileSync(path.join(bin, 'google-chrome'), '#!/bin/sh\n', {mode: 0o755});
  assert.deepEqual(incognitoOpener({platform: 'linux', env: {}, toolDirs: [bin]}),
    [path.join(bin, 'google-chrome'), '--incognito']);
  fs.writeFileSync(path.join(bin, 'google-chrome-stable'), '#!/bin/sh\n', {mode: 0o755});
  assert.equal(incognitoOpener({platform: 'linux', env: {}, toolDirs: [bin]})[0], path.join(bin, 'google-chrome-stable'));
  assert.deepEqual(incognitoOpener({platform: 'darwin', chromeBin: '/x'}),
    ['/usr/bin/open', '-na', 'Google Chrome', '--args', '--incognito']);
});

test('incognitoScript: every value quoted, the URL kept 0600, and it returns at once whatever Chrome does', () => {
  assert.equal(incognitoScript({opener: ["/a b/chr'ome", '--incognito'], urlFile: '/d/u rl'}),
    "#!/bin/sh\numask 077\nprintf '%s\\n' \"$1\" >'/d/u rl.tmp' && mv '/d/u rl.tmp' '/d/u rl'\n" +
    "S=\ncommand -v setsid >/dev/null 2>&1 && S=setsid\n" +
    "$S '/a b/chr'\\''ome' '--incognito' \"$1\" </dev/null >/dev/null 2>&1 &\nexit 0\n");
  assert.equal(incognitoScript({opener: null, urlFile: '/d/u'}),
    "#!/bin/sh\numask 077\nprintf '%s\\n' \"$1\" >'/d/u.tmp' && mv '/d/u.tmp' '/d/u'\nexit 0\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-script-'));
  const slow = path.join(dir, 'slow-chrome');
  fs.writeFileSync(slow, `#!/bin/sh\nsleep 30\n`, {mode: 0o755});
  const script = path.join(dir, 'browser.sh');
  fs.writeFileSync(script, incognitoScript({opener: [slow], urlFile: path.join(dir, 'url')}), {mode: 0o700});
  const t0 = Date.now();
  execFileSync(script, ['https://claude.com/x?state=s'], {stdio: 'ignore'});
  assert.ok(Date.now() - t0 < 5000, 'the CLI is not held by Chrome');
  assert.equal(fs.readFileSync(path.join(dir, 'url'), 'utf8'), 'https://claude.com/x?state=s\n');
  assert.equal(fs.statSync(path.join(dir, 'url')).mode & 0o777, 0o600);
  execFileSync('pkill', ['-f', slow], {stdio: 'ignore'}); // the detached sleeper, ours
});
