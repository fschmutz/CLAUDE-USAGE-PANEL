// `claudectl account login NAME | --expired --devtools`: the DevTools path
// (NAME's own Chrome, Authorize clicked over a loopback port), in a
// throwaway config dir, while the live login stays byte-for-byte as it was.
// The world is tests/login-world.js; the default (incognito) path is
// tests/account-login-plain.test.js.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {openAccountChrome} from '../claude-code/account-chrome.js';
import {main} from '../claude-code/account-cli.js';
import {DROPPED_ENV} from '../claude-code/account-exec.js';
import {browserScript} from '../claude-code/account-login-devtools.js';
import {openAccountLogin} from '../claude-code/account-login.js';
import {authorizeStep, clickAuthorize, pageSays, pastedCode, where} from '../claude-code/authorize-click.js';
import {openStore} from '../claude-code/accounts.js';
import {account, creds, fakeSecurity, sha256Hex} from './accounts-world.js';
import {AUTHORIZE, AUTH_URL, FAST, SQLITE, STATE, chromeTime, cookies, fakePage, gone, setup}
  from './login-world.js';

test('login: NAME is signed in again in a throwaway dir; the live login and every other profile untouched', async () => {
  const hostile = Object.fromEntries(DROPPED_ENV.map((k) => [k, 'x']));
  const t = setup({env: hostile});
  const before = t.snapshot();
  const pro = fs.readFileSync(path.join(t.s.dir, 'PRO.json'), 'utf8');
  const r = await t.loginDevtools();
  assert.deepEqual(r, {name: 'PERSO', email: 'perso@example.com', tokenState: 'valid'});
  const saved = t.s.readProfile('PERSO');
  assert.equal(saved.credentials.claudeAiOauth.refreshToken, 'rt-new-perso');
  assert.deepEqual(saved.credentials.mcpOAuth, {x: 1}, 'the rest of the stored blob is kept');
  assert.deepEqual(saved.account, account('perso'));
  const seen = t.read('perso');
  assert.deepEqual(seen.args, ['auth', 'login', '--claudeai', '--email', 'perso@example.com']);
  assert.equal(seen.mode, '700');
  assert.deepEqual(seen.entries.filter((e) => !e.startsWith('.native')).sort(), ['browser.sh'],
    'an empty dir: no login, no owner for a sweep to sync back');
  for (const k of DROPPED_ENV) assert.ok(!seen.env.includes(k), `${k} is dropped`);
  assert.ok(seen.env.includes('BROWSER'));
  assert.deepEqual(t.snapshot(), before, 'live credentials and ~/.claude.json byte-identical');
  assert.equal(fs.readFileSync(path.join(t.s.dir, 'PRO.json'), 'utf8'), pro);
  assert.deepEqual(t.left(), [], 'config dir removed');
});

test('login: the browser step opens NAME\'s Chrome as the caller, never as the throwaway dir', async () => {
  const t = setup();
  await t.loginDevtools();
  assert.deepEqual(t.read('chrome'), {argv: ['account', 'chrome', 'PERSO', '--only', '--devtools',
    `--url=${AUTH_URL}`], conf: null}, 'the caller had no CLAUDE_CONFIG_DIR: none');
});

test('login: a sign-in as another account is not saved, and NAME stays byte-identical', async () => {
  const t = setup();
  const file = path.join(t.s.dir, 'PERSO.json');
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(t.loginDevtools({MODE: 'other'}), /PERSO: signed in as someone@example.com, not perso@example.com - nothing saved; pick that account on the Authorize page/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(t.left(), []);
});

test('login: an exit code, no login left behind, or no Authorize in time saves nothing', async () => {
  const t = setup();
  const file = path.join(t.s.dir, 'PERSO.json');
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(t.loginDevtools({EXIT: '3'}), /PERSO: claude auth login exited 3, nothing saved/);
  await assert.rejects(t.loginDevtools({MODE: 'none'}), /PERSO: the sign-in left no login behind, nothing saved/);
  await assert.rejects(t.loginDevtools({MODE: 'hang'}, {waitS: 1}), /PERSO: no Authorize within 1s, nothing saved/);
  await assert.rejects(t.loginDevtools({CHROME_FAIL: '1'}),
    /exited 1, nothing saved \(Chrome did not open: Google Chrome not found\)/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(t.left(), [], 'the dir is removed on every path');
});

test('login: the live login, an unknown name and a browser step that cannot happen are refused up front', async () => {
  const t = setup();
  const l = openAccountLogin(t.io);
  await assert.rejects(l.login('PRO'), /PRO is the current login/);
  await assert.rejects(l.login('NOPE'), /no saved account named NOPE/);
  const u = setup({host: false});
  await assert.rejects(u.loginDevtools(), /no Claude Code native host at .*chrome-native-host/);
  await assert.rejects(openAccountLogin({...t.io, toolDirs: []}).login('PERSO', {devtools: true}), /Google Chrome not found/);
  assert.deepEqual([...t.spawned, ...u.spawned], []);
  assert.deepEqual([...t.left(), ...u.left()], []);
});

test('login: on macOS the new login is read from the dir\'s own Keychain item, which is then deleted', async () => {
  const keychain = new Map([['Claude Code-credentials', JSON.stringify(creds('pro'))]]);
  const sec = fakeSecurity(keychain);
  const deleted = [];
  const exec = (cmd, args, opts) => {
    if (cmd === '/usr/bin/security' && args[0] === 'delete-generic-password') {
      deleted.push(args[args.indexOf('-s') + 1]);
      keychain.delete(args[args.indexOf('-s') + 1]);
      return '';
    }
    return sec.exec(cmd, args, opts);
  };
  const service = (dir) => `Claude Code-credentials-${sha256Hex(dir.normalize('NFC')).slice(0, 8)}`;
  let svc = null;
  // the real CLI keeps a macOS login in the Keychain, not in the dir's file
  const onChild = (child, opts) => child.once('exit', () => {
    svc = service(opts.env.CLAUDE_CONFIG_DIR);
    keychain.set(svc, JSON.stringify(creds('mac-perso')));
  });
  const t = setup({platform: 'darwin', exec, onChild,
    chromeBin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  t.s = openStore(t.io);
  const r = await t.loginDevtools({MODE: 'account-only'});
  assert.equal(r.tokenState, 'valid');
  assert.equal(t.s.readProfile('PERSO').credentials.claudeAiOauth.refreshToken, 'rt-mac-perso');
  assert.deepEqual(deleted, [svc], 'exactly the dir\'s own item is deleted');
  assert.equal(keychain.get('Claude Code-credentials'), JSON.stringify(creds('pro')), 'live item unchanged');
});

test('login CLI: --dry-run says what would run and spawns nothing; bad usage is refused', async () => {
  const t = setup();
  let text = '';
  const io = {...t.io, stdout: (s) => { text += s; }};
  assert.equal(await main(['login', 'PERSO', '--devtools', '--dry-run'], io), 0);
  assert.match(text, /^PERSO: would run claude auth login --email perso@example.com in a throwaway config dir/);
  assert.deepEqual(t.spawned, []);
  for (const bad of [[], ['PERSO', '--expired'], ['A', 'B'], ['PERSO', '--wait=0'], ['PERSO', '--wait=x']]) {
    await assert.rejects(main(['login', ...bad], io), /usage: claudectl account login NAME\|--expired/);
  }
});

test('login CLI: --expired signs in every dead saved login, the live one aside, past a failure', async () => {
  const t = setup();
  t.s.writeProfile({version: 1, name: 'BETA', account: account('beta'),
    credentials: creds('beta', {refreshToken: undefined})});
  if (SQLITE) cookies(openAccountChrome(t.io).plan('BETA').dir, [{}]);
  t.s.writeProfile({version: 1, name: 'WORK', account: account('work'), credentials: creds('work')});
  let text = '';
  const io = {...t.io, stdout: (s) => { text += s; }};
  assert.deepEqual(await openAccountLogin(io).expired(), ['BETA', 'PERSO']);
  assert.equal(await main(['login', '--expired', '--devtools', '--json'], io), 1, 'one failure fails the run');
  const rows = JSON.parse(text);
  assert.deepEqual(rows.map((r) => [r.name, r.ok]), [['BETA', false], ['PERSO', true]]);
  assert.equal(t.s.readProfile('PERSO').credentials.claudeAiOauth.refreshToken, 'rt-new-perso');
  assert.equal(t.s.readProfile('WORK').credentials.claudeAiOauth.refreshToken, 'rt-work');
  assert.deepEqual(t.spawned.map((s) => s.args.at(-1)), ['beta@example.com', 'perso@example.com']);
});

test('browserScript: every value is quoted; the URL is the one argument', () => {
  const s = browserScript({node: '/n o/node', claudectl: "/a'b/claudectl.js", name: 'PERSO', configDir: null,
    errFile: '/d/err', urlFile: '/d/u rl'});
  assert.equal(s, "#!/bin/sh\numask 077\nprintf '%s\\n' \"$1\" >'/d/u rl.tmp' && mv '/d/u rl.tmp' '/d/u rl'\nunset CLAUDE_CONFIG_DIR\n" +
    "exec '/n o/node' '/a'\\''b/claudectl.js' account chrome 'PERSO' --only --devtools \"--url=$1\" >/dev/null 2>'/d/err'\n");
  assert.match(browserScript({node: 'n', claudectl: 'c', name: 'P', configDir: '/x y', errFile: 'e', urlFile: 'u'}),
    /\nCLAUDE_CONFIG_DIR='\/x y'; export CLAUDE_CONFIG_DIR\n/);
});

test('login: a profile signed out of claude.ai is refused before anything runs, with the sign-in step', async () => {
  const t = setup({signedIn: false});
  await assert.rejects(t.loginDevtools(), /PERSO: its Chrome is not signed in to claude.ai - sign in there first \(`claudectl account chrome PERSO --url=https:\/\/claude.ai\/login`/);
  assert.deepEqual(t.spawned, []);
  assert.deepEqual(t.left(), []);
});

test('account chrome signedIn: a live sessionKey on claude.ai only', {skip: !SQLITE && 'no node:sqlite'}, () => {
  const cases = [
    [[{}], true, 'a session cookie'],
    [[{hasExpires: 1, expires: chromeTime(Date.now() + 86_400_000)}], true, 'not expired yet'],
    [[{hasExpires: 1, expires: chromeTime(Date.now() - 1000)}], false, 'expired'],
    [[{name: 'lastActiveOrg'}], false, 'another cookie'],
    [[{host: '.example.com'}], false, 'another site'],
  ];
  for (const [rows, want, why] of cases) {
    const t = setup({signedIn: false});
    const c = openAccountChrome({...t.io, nowMs: Date.now()});
    cookies(c.plan('PERSO').dir, rows);
    assert.equal(c.signedIn('PERSO'), want, why);
  }
  const t = setup({signedIn: false});
  assert.equal(openAccountChrome(t.io).signedIn('PERSO'), false, 'a profile never launched');
});

test('account chrome --only: the URL alone, never the sign-in or Web Store tabs', () => {
  const t = setup();
  const c = openAccountChrome(t.io);
  const plain = c.plan('PERSO', {url: 'http://localhost:1/x'});
  assert.equal(plain.install.from, 'Web Store download', 'a missing extension is installed, not a tab');
  const only = c.plan('PERSO', {url: 'http://localhost:1/x', only: true});
  assert.deepEqual(only.argv.slice(-2), ['--new-window', 'http://localhost:1/x']);
});

// ---- the Authorize click (authorize-click.js) against a fake DevTools page ----
// (fakePage, FAST, AUTHORIZE: tests/login-world.js)
const drive = (f, extra = {}) => clickAuthorize({profileDir: '/p', authorizeUrl: AUTH_URL, io: {devtools: f.devtools},
  timeouts: FAST, ...extra});

test('authorizeStep: where a page stands, from one probe', () => {
  const b = (o) => ({href: AUTHORIZE, button: {disabled: false, busy: false, visible: true, ...o}});
  const cases = [
    [null, 'loading'],
    [{href: 'https://claude.com/cai/oauth/authorize?state=x'}, 'loading'],
    [{href: 'https://claude.ai/login?returnTo=%2Foauth%2Fauthorize'}, 'signed-out'],
    [{href: 'https://claude.ai/magic-link'}, 'signed-out'],
    [{href: AUTHORIZE, button: null}, 'no-button'],
    [b({visible: false}), 'no-button'],
    [b({disabled: true}), 'disabled'],
    [b({busy: true}), 'disabled'],
    [b({}), 'ready'],
    [{href: 'http://localhost:1234/callback?code=c&state=s'}, 'callback'],
    [{href: 'http://127.0.0.1:1234/callback'}, 'callback'],
    [{href: `https://platform.claude.com/oauth/code/callback?code=C1&state=${STATE}`}, 'code'],
    [{href: 'https://platform.claude.com/oauth/code/callback?code=C1&state=someone-else'}, 'loading'],
    [{href: 'chrome-error://chromewebdata/'}, 'error-page'],
  ];
  for (const [probe, want] of cases) assert.equal(authorizeStep(probe, STATE), want, JSON.stringify(probe));
});

test('authorizeStep: only claude.ai / claude.com over https is a consent or a code page, whatever its path', () => {
  const button = {disabled: false, busy: false, visible: true};
  for (const href of [`https://platform.claude.com/oauth/authorize?state=${STATE}`,
    `https://claude.ai/oauth/authorize?state=${STATE}`]) {
    assert.equal(authorizeStep({href, button}, STATE), 'ready', href);
  }
  // a page that only looks like the consent (another origin, plain http, a
  // look-alike host) is never clicked, even carrying OUR state
  for (const href of [`https://evil.example/oauth/authorize?state=${STATE}`,
    `http://claude.ai/oauth/authorize?state=${STATE}`,
    `https://claude.ai.evil.example/oauth/authorize?state=${STATE}`,
    `https://notclaude.ai/oauth/authorize?state=${STATE}`]) {
    assert.equal(authorizeStep({href, button}, STATE), 'loading', href);
  }
  // nor is a look-alike code page read for its code
  assert.equal(authorizeStep({href: `https://evil.example/oauth/code/callback?code=C1&state=${STATE}`}, STATE),
    'loading');
});

test('authorize-click: nothing it prints carries a query, a state or a code', () => {
  const codeUrl = `https://platform.claude.com/oauth/code/callback?code=SECRET1&state=${STATE}`;
  assert.equal(where(codeUrl), 'https://platform.claude.com/oauth/code/callback');
  assert.equal(where(AUTHORIZE), 'https://claude.ai/oauth/authorize');
  assert.equal(where('chrome-error://chromewebdata/'), 'a Chrome error page');
  assert.equal(pageSays({href: codeUrl, text: 'Paste this code: SECRET1#st'}), '', 'a code page says nothing');
  assert.equal(pageSays({href: AUTHORIZE, notes: 'Something went wrong', text: 'x'}), ': "Something went wrong"');
  // Chrome's net-error page prints the URL it failed on, query and all (measured, ERR_UNSAFE_PORT)
  assert.equal(pageSays({href: 'chrome-error://chromewebdata/', text: 'This site can\'t be reached The webpage at ' +
    'http://localhost:6000/callback?code=c-SECRET&state=st-SECRET might be temporarily down. ERR_UNSAFE_PORT'}),
  ': "This site can\'t be reached The webpage at http://localhost:6000/callback might be temporarily down. ERR_UNSAFE_PORT"');
  assert.equal(pageSays({href: AUTHORIZE, notes: 'See (https://claude.ai/help?x=1).'}), ': "See (https://claude.ai/help)."');
  assert.equal(pastedCode(codeUrl), `SECRET1#${STATE}`);
});

test('authorize-click: focus first (Authorize is disabled until then), one real click, then the callback', async () => {
  const f = fakePage({onClick: (p) => { p.href = 'http://localhost:1234/callback?code=c&state=s'; p.button = null; }});
  assert.deepEqual(await drive(f), {via: 'callback'});
  assert.deepEqual(f.log, ['connect ws://127.0.0.1/page', 'Page.bringToFront',
    'Input.dispatchMouseEvent:mouseMoved@400,600', 'Input.dispatchMouseEvent:mousePressed@400,600',
    'Input.dispatchMouseEvent:mouseReleased@400,600', 'close'], 'OUR page, by its state; never clicked while disabled');
});

test('authorize-click: a code page hands its code over, once', async () => {
  const codes = [];
  const f = fakePage({onClick: (p) => {
    p.href = `https://platform.claude.com/oauth/code/callback?code=C1&state=${STATE}`;
    p.text = 'Authentication Code C1#...';
  }});
  assert.deepEqual(await drive(f, {onCode: (c) => codes.push(c)}), {via: 'code'});
  assert.deepEqual(codes, [`C1#${STATE}`]);
});

test('authorize-click: every step it cannot make is handed over, named, never thrown', async () => {
  const cases = [
    [{page: {href: 'https://claude.ai/login?returnTo=x'}}, /^signed out: the page went to https:\/\/claude.ai\/login$/],
    [{page: {href: 'https://claude.com/cai/oauth/authorize'}}, /^page not loaded within 0.3s \(last at https:\/\/claude.com\/cai\/oauth\/authorize\)$/],
    [{page: {href: 'chrome-error://chromewebdata/'}}, /^page not loaded: Chrome shows an error page/],
    [{page: {button: null, text: 'Your organization does not allow Claude Code'}},
      /^button missing: no Authorize on https:\/\/claude.ai\/oauth\/authorize: "Your organization does not allow/],
    [{onFocus: () => {}}, /^Authorize stayed disabled for 0.3s \(window focused: true\)/],
    [{onClick: (p) => { p.notes = 'Something went wrong. Try again.'; }},
      /^click with no redirect after 0.3s \(still on https:\/\/claude.ai\/oauth\/authorize\): "Something went wrong/],
    [{onClick: (p) => { p.href = 'chrome-error://chromewebdata/'; }}, /^callback refused: Chrome could not reach/],
    [{onClick: (p) => { p.challenge = 'held'; p.button.busy = true; }},
      /^bot check: claude.ai's hCaptcha held the Authorize click without showing a challenge/],
  ];
  for (const [opts, want] of cases) {
    const f = fakePage(opts);
    const r = await drive(f);
    assert.match(r.step ?? '', want);
    assert.ok(r.manual.startsWith(`${r.step} - `), 'what to do follows what happened');
    assert.equal(f.log.at(-1), 'close', 'the page session is closed on every path');
  }
  const out = await drive(fakePage({page: {href: 'https://claude.ai/login?returnTo=x'}}));
  assert.match(out.manual, / - sign in there \(the emailed link, or the 6-digit code claude.ai shows\), then Authorize/);
});

test('authorize-click: no DevTools port for our page, or a bot check, is handed to the human; a CLI gone stops it', async () => {
  const noPort = 'its Chrome has no DevTools port of this run (it was already open)';
  assert.deepEqual(await drive(fakePage({port: null})),
    {manual: `${noPort} - click inside that window, then Authorize`, step: noPort});
  const noPage = 'its DevTools port shows no page for this request';
  assert.deepEqual(await drive(fakePage({targets: [{url: 'https://claude.ai/new', webSocketDebuggerUrl: 'ws://x'}]})),
    {manual: `${noPage} - click inside that window, then Authorize`, step: noPage});
  assert.deepEqual(await drive(fakePage(), {stopped: () => true}), {stopped: true});
  await assert.rejects(drive(fakePage(), {authorizeUrl: 'http://localhost:1/authorize'}), /no state/);
  const bot = fakePage({onClick: (p) => { p.challenge = 'shown'; p.button.busy = true; }});
  const r = await drive(bot);
  assert.match(r.manual, /^bot check: claude.ai answered the Authorize click with an hCaptcha challenge .* - solve it in that Chrome window/);
  assert.equal(bot.log.filter((l) => l.endsWith('mouseReleased@400,600')).length, 1, 'the challenge is never clicked');
});

// claude.ai's Cloudflare interstitial, as it sits on the authorize URL: no
// button, the check's own words. The human's step, never touched here.
const CF_PAGE = {button: null, title: 'Just a moment...',
  text: 'claude.ai Performing security verification This website uses a security service to protect against malicious bots.'};
const passCheck = (f, afterMs) => setTimeout(() => Object.assign(f.pg, {title: 'Claude', text: 'Claude Code would like to connect',
  button: {disabled: false, busy: false, x: 400, y: 600, visible: true}}), afterMs);

test('authorizeStep: a Cloudflare check is its own step, on claude.ai / claude.com only, never over a visible button', () => {
  const button = {disabled: false, busy: false, visible: true};
  const cases = [
    [{href: AUTHORIZE, button: null, title: 'Just a moment...'}, 'cloudflare'],
    [{href: AUTHORIZE, button: null, text: 'claude.ai Performing security verification This website'}, 'cloudflare'],
    [{href: AUTHORIZE, button: null, text: 'Verify you are human by completing the action below.'}, 'cloudflare'],
    [{href: AUTHORIZE, button: null, cf: true}, 'cloudflare'],
    [{href: `https://claude.com/cai/oauth/authorize?state=${STATE}`, cf: true}, 'cloudflare'],
    [{href: 'https://claude.ai/login?returnTo=x', title: 'Just a moment...'}, 'cloudflare'],
    [{href: AUTHORIZE, button, title: 'Just a moment...'}, 'ready'],
    [{href: AUTHORIZE, button: null, text: 'Your organization does not allow Claude Code'}, 'no-button'],
    [{href: `https://evil.example/oauth/authorize?state=${STATE}`, cf: true, title: 'Just a moment...'}, 'loading'],
  ];
  for (const [probe, want] of cases) assert.equal(authorizeStep(probe, STATE), want, JSON.stringify(probe));
});

test('authorize-click: a Cloudflare check before the button is the human\'s step, said once; the wait goes on, then one click', async () => {
  const f = fakePage({page: CF_PAGE, onFocus: () => {},
    onClick: (p) => { p.href = 'http://localhost:1234/callback?code=c&state=s'; p.button = null; }});
  passCheck(f, 700); // past FAST.load + FAST.button: the step deadlines wait for it
  const said = [];
  assert.deepEqual(await drive(f, {onHuman: (why) => said.push(why)}), {via: 'callback'});
  assert.deepEqual(said, ['Cloudflare check: claude.ai shows its security verification in that Chrome window ' +
    '- tick the check there, or wait for it to pass; the login goes on by itself', null], 'said once, then cleared');
  assert.deepEqual(f.log.filter((l) => l.startsWith('Input.')), ['Input.dispatchMouseEvent:mouseMoved@400,600',
    'Input.dispatchMouseEvent:mousePressed@400,600', 'Input.dispatchMouseEvent:mouseReleased@400,600'],
  'one click, on Authorize; nothing on the check is touched');
});

test('authorize-click: a Cloudflare check holds no deadline of its own: only the CLI gone ends it; each check said, each pass said', async () => {
  const f = fakePage({page: CF_PAGE, onFocus: () => {}});
  let gone = false;
  setTimeout(() => { gone = true; }, 900); // past FAST.load + FAST.button + FAST.redirect
  const said = [];
  assert.deepEqual(await drive(f, {stopped: () => gone, onHuman: (why) => said.push(why && 'check')}), {stopped: true});
  assert.ok(!f.log.some((l) => l.startsWith('Input.')), 'never clicked');
  assert.equal(f.log.at(-1), 'close');
  // a check, a probe lost to its reload, the check again, then the button
  const g = fakePage({page: CF_PAGE, onFocus: () => {},
    onClick: (p) => { p.href = 'http://localhost:1234/callback?code=c&state=s'; p.button = null; }});
  const evaluate = (await g.devtools.connect('ws://x')).evaluate;
  let lost = 0;
  const session = await g.devtools.connect('ws://x');
  session.evaluate = async (expr) => {
    if (!expr.includes('scrollIntoView') && lost++ === 3) throw new Error('Execution context was destroyed');
    return evaluate(expr);
  };
  setTimeout(() => Object.assign(g.pg, {title: 'Claude', text: 'ok', button: null}), 150);
  setTimeout(() => Object.assign(g.pg, CF_PAGE), 300);
  passCheck(g, 450);
  const seen = [];
  assert.deepEqual(await drive(g, {onHuman: (why) => seen.push(why && 'check')}), {via: 'callback'});
  assert.deepEqual(seen, ['check', null, 'check', null], 'a lost probe is still the check; a second check is said again');
});

test('authorize-click: a Cloudflare check after the click is waited through to the callback, never clicked', async () => {
  const f = fakePage({onClick: (p) => Object.assign(p, CF_PAGE)});
  setTimeout(() => Object.assign(f.pg, {href: 'http://localhost:1234/callback?code=c&state=s', title: '', text: ''}), 500);
  const said = [];
  assert.deepEqual(await drive(f, {onHuman: (why) => said.push(why && 'check')}), {via: 'callback'});
  assert.deepEqual(said, ['check', null]);
  assert.equal(f.log.filter((l) => l.endsWith('mouseReleased@400,600')).length, 1);
});

test('login: a Cloudflare check before Authorize is waited on, said once, then NAME is saved', async () => {
  const t = setup({env: {MODE: 'click'}});
  const f = fakePage({page: CF_PAGE, onFocus: () => {}, onClick: (p) => {
    fs.writeFileSync(`${t.io.env.REPORT}.clicked`, '');
    p.href = 'http://localhost:1234/callback?code=c&state=s';
  }});
  passCheck(f, 800);
  t.io.devtools = f.devtools;
  t.io.authorizeTimeouts = FAST;
  const manual = [];
  const r = await t.loginDevtools({}, {waitS: 20, onManual: (p, why) => manual.push([p.name, why])});
  assert.equal(r.tokenState, 'valid');
  assert.equal(manual.length, 1);
  assert.match(manual[0][1], /^Cloudflare check: /);
  assert.deepEqual(t.left(), []);
});

test('login: a Cloudflare check still up at --wait is named as the step, after the whole wait; nothing saved', async () => {
  const t = setup({env: {MODE: 'hang'}});
  t.io.devtools = fakePage({page: CF_PAGE, onFocus: () => {}}).devtools;
  t.io.authorizeTimeouts = FAST;
  const file = path.join(t.s.dir, 'PERSO.json');
  const before = fs.readFileSync(file, 'utf8');
  const started = Date.now();
  await assert.rejects(t.loginDevtools({}, {waitS: 2}), gone('^Error: PERSO: Cloudflare check not passed within 2s, nothing saved'));
  assert.ok(Date.now() - started >= 1900, 'the CLI was not stopped before --wait');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(t.left(), []);
});

test('login: a second Cloudflare check still up at --wait is named too; its line printed once', async () => {
  const t = setup({env: {MODE: 'hang'}});
  const f = fakePage({page: CF_PAGE, onFocus: () => {}});
  setTimeout(() => Object.assign(f.pg, {title: 'Claude', text: 'Claude Code would like to connect', button: null}), 400);
  setTimeout(() => Object.assign(f.pg, CF_PAGE), 600);
  t.io.devtools = f.devtools;
  t.io.authorizeTimeouts = {...FAST, button: 5000};
  const manual = [];
  await assert.rejects(t.loginDevtools({}, {waitS: 2, onManual: (p, why) => manual.push(why)}),
    gone('^Error: PERSO: Cloudflare check not passed within 2s, nothing saved'));
  assert.equal(manual.length, 1);
});

test('login: no click by hand - the driver clicks, the CLI\'s callback lands, NAME is saved', async () => {
  const t = setup({env: {MODE: 'click'}});
  const f = fakePage({onClick: (p) => {
    fs.writeFileSync(`${t.io.env.REPORT}.clicked`, '');
    p.href = 'http://localhost:1234/callback?code=c&state=s';
  }});
  t.io.devtools = f.devtools;
  t.io.authorizeTimeouts = FAST;
  const r = await t.loginDevtools({}, {waitS: 20});
  assert.equal(r.tokenState, 'valid');
  assert.equal(t.s.readProfile('PERSO').credentials.claudeAiOauth.refreshToken, 'rt-new-perso');
  assert.ok(f.log.includes('Input.dispatchMouseEvent:mouseReleased@400,600'));
  assert.deepEqual(t.left(), []);
});

test('login: a code page\'s code goes to the CLI\'s stdin, and into no message', async () => {
  const t = setup({env: {MODE: 'code'}});
  t.io.devtools = fakePage({onClick: (p) => {
    p.href = `https://platform.claude.com/oauth/code/callback?code=C1&state=${STATE}`;
  }}).devtools;
  t.io.authorizeTimeouts = FAST;
  let said = '';
  const r = await t.loginDevtools({}, {waitS: 20, onWaiting: (p) => { said += JSON.stringify(p); }});
  assert.equal(r.tokenState, 'valid');
  assert.equal(fs.readFileSync(`${t.io.env.REPORT}.code`, 'utf8'), `C1#${STATE}`);
  assert.ok(!said.includes('C1'));
});

test('login: a failed step is the human\'s, said once; the CLI listens until --wait, which names it; nothing saved',
  async () => {
    const t = setup({env: {MODE: 'click'}});
    t.io.devtools = fakePage({onFocus: () => {}}).devtools;
    t.io.authorizeTimeouts = FAST;
    const file = path.join(t.s.dir, 'PERSO.json');
    const before = fs.readFileSync(file, 'utf8');
    const manual = [];
    const started = Date.now();
    await assert.rejects(t.loginDevtools({}, {waitS: 2, onManual: (p, why) => manual.push(why)}),
      gone('^Error: PERSO: no Authorize \\(handed over at: Authorize stayed disabled for 0.3s \\(window focused: ' +
        'true\\): "Claude Code would like to connect"\\) within 2s, nothing saved'));
    assert.ok(Date.now() - started >= 1900, 'the CLI was not stopped before --wait');
    assert.deepEqual(manual, ['Authorize stayed disabled for 0.3s (window focused: true): "Claude Code would like to ' +
      'connect" - finish the sign-in in that window yourself; the login goes on by itself']);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.deepEqual(t.left(), []);
  });

test('login: Chrome already open without DevTools: the click is the human\'s, said once', async () => {
  const t = setup({env: {MODE: 'hang'}});
  t.io.devtools = fakePage({port: null}).devtools;
  t.io.authorizeTimeouts = FAST;
  const manual = [];
  await assert.rejects(t.loginDevtools({}, {waitS: 2, onManual: (p, why) => manual.push([p.name, why])}),
    gone('^Error: PERSO: no Authorize \\(handed over at: its Chrome has no DevTools port of this run \\(it was ' +
      'already open\\)\\) within 2s, nothing saved'));
  assert.deepEqual(manual, [['PERSO', 'its Chrome has no DevTools port of this run (it was already open) - click inside that window, then Authorize']]);
});

test('login: the Chrome it started with a DevTools port is closed after; one already running is not', async () => {
  for (const running of [false, true]) {
    const t = setup({env: {MODE: 'click'}});
    const f = fakePage({onClick: (p) => {
      fs.writeFileSync(`${t.io.env.REPORT}.clicked`, '');
      p.href = 'http://localhost:1234/callback';
    }});
    const dir = openAccountChrome(t.io).plan('PERSO').dir;
    const lock = () => fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(dir, 'SingletonLock'));
    if (running) lock();
    const closed = [];
    t.io.devtools = {...f.devtools, endpoint: async () => 'ws://127.0.0.1/browser',
      connect: async (ws) => (ws.endsWith('/browser')
        ? {send: async (m) => { closed.push(m); return {}; }, close() {}} : f.devtools.connect(ws))};
    t.io.authorizeTimeouts = FAST;
    t.io.spawn = ((orig) => (cmd, args, opts) => {
      // the BROWSER step starts Chrome: its lock and DevToolsActivePort appear
      if (!running) {
        lock();
        fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '9333\n/devtools/browser/x\n');
      }
      return orig(cmd, args, opts);
    })(t.io.spawn);
    await t.loginDevtools({}, {waitS: 20});
    assert.deepEqual(closed, running ? [] : ['Browser.close'], running ? 'not ours' : 'ours');
  }
});

test('authorize-click: the CLI\'s success page after the click is a landed callback, clicked once', async () => {
  const f = fakePage({onClick: (p) => { p.href = 'https://platform.claude.com/oauth/code/success?app=claude-code'; p.button = null; }});
  assert.deepEqual(await drive(f), {via: 'callback'});
  assert.equal(f.log.filter((l) => l.endsWith('mouseReleased@400,600')).length, 1);
  const silent = fakePage({onClick: () => {}});
  assert.match((await drive(silent)).step, /^click with no redirect/);
  assert.equal(silent.log.filter((l) => l.endsWith('mouseReleased@400,600')).length, 1, 'never a second consent');
});

test('devtoolsPort: a port file written before this run is not trusted', async () => {
  const {devtoolsPort} = await import('../claude-code/cdp.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-port-'));
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '43161\n/devtools/browser/x\n');
  assert.equal(devtoolsPort(dir), 43161);
  assert.equal(devtoolsPort(dir, Date.now() + 60_000), null, 'older than the run');
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), 'junk\n');
  assert.equal(devtoolsPort(dir), null);
  assert.equal(devtoolsPort(path.join(dir, 'none')), null);
});

test('login: a CLI that never calls BROWSER is said, not silently waited on', async () => {
  const t = setup({env: {MODE: 'nobrowser'}});
  t.io.authorizeTimeouts = {...FAST, url: 200};
  const manual = [];
  await assert.rejects(openAccountLogin(t.io).login('PERSO', {devtools: true, waitS: 2, onManual: (p, why) => manual.push(why)}),
    /no Authorize within 2s/);
  assert.deepEqual(manual, ['the CLI opened no page through BROWSER - follow its own browser step']);
});

test('login CLI --json --devtools: a step handed over is said on stderr, the row names it; stdout stays JSON', async () => {
  const t = setup({env: {MODE: 'hang'}});
  let text = '';
  let errText = '';
  const io = {...t.io, devtools: fakePage({port: null}).devtools, authorizeTimeouts: FAST,
    stdout: (s) => { text += s; }, stderr: (s) => { errText += s; }};
  assert.equal(await main(['login', 'PERSO', '--devtools', '--json', '--wait=2'], io), 1);
  const noPort = 'its Chrome has no DevTools port of this run (it was already open)';
  assert.ok(errText.includes(`PERSO: ${noPort} - click inside that window, then Authorize\n`), errText);
  const [row] = JSON.parse(text);
  assert.equal(row.ok, false);
  assert.ok(row.error.startsWith(`PERSO: no Authorize (handed over at: ${noPort}) within 2s, nothing saved`), row.error);
});
