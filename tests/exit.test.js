// claude-code/exit.js: a command's output reaches a slow pipe reader whole
// before the process ends. Node's pipe writes are asynchronous past the
// kernel's 64 KB buffer, so process.exit() right after a write cut
// `claudectl session store --json` at 65536 bytes with exit code 0.
// Every case spawns the real entry point against a throwaway HOME.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {MAIL_TEXT_MAX, openMail} from '../claude-code/mail.js';
import {tabsDir} from '../claude-code/paths.js';
import {sandboxHome} from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLAUDECTL = path.join(ROOT, 'claude-code', 'claudectl.js');
const PAUSE_HOOK = path.join(ROOT, 'claude-code', 'pause-hook.js');
const EXIT = pathToFileURL(path.join(ROOT, 'claude-code', 'exit.js')).href;
const MCP = path.join(ROOT, 'mcp', 'server.js');
const SID = 'aaaa1111-0000-4000-8000-000000000001';
const SNAPSHOTS = 60;
const ROWS = 100;
const PIPE_BUFFER = 64 * 1024;

function home(t) {
    const {home: dir} = sandboxHome(t, {prefix: 'cup-exit-'});
    const env = {
        PATH: process.env.PATH, HOME: dir,
        XDG_STATE_HOME: path.join(dir, 'state'), XDG_RUNTIME_DIR: path.join(dir, 'run'),
    };
    return {dir, env};
}

function seedSnapshots({dir, env}) {
    const store = tabsDir({home: dir, env});
    assert.ok(store.startsWith(dir), 'never the real snapshots');
    fs.mkdirSync(store, {recursive: true});
    for (let i = 0; i < SNAPSHOTS; i++) {
        const label = `snap-${String(i).padStart(3, '0')}`;
        fs.writeFileSync(path.join(store, `${label}.json`), JSON.stringify({
            version: 1, label, savedAt: Date.UTC(2026, 11, 1) + i,
            sessions: Array.from({length: ROWS}, (_, n) => ({
                sessionId: `${i}-${n}`, name: `session-${n}`, cwd: `/repos/${'x'.repeat(120)}/${n}`,
            })),
        }));
    }
}

/** `node script args | reader` through a real shell pipe (a spawn() stdio is a socket,
 *  and node drops what nobody read from it once the child is gone). `reader` is
 *  shell; `fd` is the stream piped to it, the other one is kept whole. Paths go
 *  in the environment, never on the shell's command line. `feeder`, when set, is
 *  shell writing the script's stdin (`$INPUT` holds `input`), so stdin can stay
 *  open past the reader; `$GONE` and `$SEEN` are scratch paths for it. */
function piped({dir, env}, [script, ...args], {reader = 'sleep 0.4; cat', fd = 1, input = '', feeder = null} = {}) {
    const other = path.join(dir, 'other');
    const rc = path.join(dir, 'rc');
    const streams = fd === 1 ? '2>"$OTHER"' : '2>&1 >"$OTHER"';
    const feed = feeder ? `{ ${feeder}; } | ` : '';
    const r = spawnSync('/bin/sh', ['-c', `${feed}{ "$NODE" "$SCRIPT" "$@" ${streams}; echo $? >"$RC"; } | { ${reader}; }`, 'sh', ...args], {
        env: {
            ...env, NODE: process.execPath, SCRIPT: script, OTHER: other, RC: rc,
            ...(feeder ? {INPUT: input, GONE: path.join(dir, 'gone'), SEEN: path.join(dir, 'seen')} : {}),
        },
        input: feeder ? '' : input, encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(r.error, undefined, 'the pipeline ended by itself');
    return {code: Number(fs.readFileSync(rc, 'utf8')), text: r.stdout, other: fs.readFileSync(other, 'utf8')};
}

test('claudectl: JSON over the pipe buffer reaches a slow reader whole, exit 0', (t) => {
    const h = home(t);
    seedSnapshots(h);
    const r = piped(h, [CLAUDECTL, 'session', 'store', '--json']);
    assert.ok(r.text.length > 10 * PIPE_BUFFER, `output cut at ${r.text.length} bytes`);
    const all = JSON.parse(r.text);
    assert.equal(all.length, SNAPSHOTS);
    assert.equal(all.reduce((n, s) => n + s.sessions.length, 0), SNAPSHOTS * ROWS);
    assert.deepEqual([r.code, r.other], [0, '']);
});

test('claudectl: a reader that closes early gets no stack trace and no hang', (t) => {
    const h = home(t);
    seedSnapshots(h);
    for (const reader of ['head -n 1', 'sleep 0.4; head -n 1', 'exec <&-; sleep 0.4']) {
        const r = piped(h, [CLAUDECTL, 'session', 'store', '--json'], {reader});
        assert.deepEqual([r.code, r.other], [0, ''], reader);
    }
});

test('claudectl: output that could not be written is not a success', {skip: !fs.existsSync('/dev/full')}, (t) => {
    const h = home(t);
    const r = spawnSync('/bin/sh', ['-c', '"$NODE" "$SCRIPT" --help >/dev/full'],
        {env: {...h.env, NODE: process.execPath, SCRIPT: CLAUDECTL}, encoding: 'utf8', timeout: 20_000});
    assert.deepEqual([r.status, r.stderr], [1, '']);
});

test('runToExit: a handle left open does not keep the process alive', (t) => {
    const h = home(t);
    const script = path.join(h.dir, 'lingers.mjs');
    fs.writeFileSync(script, `import {runToExit} from ${JSON.stringify(EXIT)};
setInterval(() => {}, 1000);
runToExit(async () => { process.stdout.write('x'.repeat(${4 * PIPE_BUFFER})); return 3; }, () => 1);
`);
    const r = piped(h, [script]);
    assert.deepEqual([r.code, r.text.length, r.other], [3, 4 * PIPE_BUFFER, '']);
});

test('claudectl: an error over the pipe buffer reaches a slow reader whole, exit 1', (t) => {
    const h = home(t);
    // Linux caps one argument at 128 KB
    const word = 'x'.repeat(120_000);
    const r = piped(h, [CLAUDECTL, word], {fd: 2});
    assert.deepEqual([r.code, r.other], [1, '']);
    assert.ok(r.text.startsWith(`claudectl: unknown command ${word}\n`), `error cut at ${r.text.length} bytes`);
    assert.ok(r.text.endsWith('\n'));
});

test('pause-hook wait: a delivery over the pipe buffer reaches a slow reader whole, exit 2', (t) => {
    const h = home(t);
    const mail = openMail({home: h.dir, env: h.env});
    assert.ok(mail.boxOf(SID).startsWith(h.dir), 'never a real mailbox');
    const from = {sessionId: null, name: 'API', account: null};
    const texts = Array.from({length: 15}, (_, i) => `message ${i} ${'x'.repeat(MAIL_TEXT_MAX - 100)}`);
    for (const text of texts) mail.send(SID, text, from);
    const r = piped(h, [PAUSE_HOOK, 'wait'], {fd: 2, input: JSON.stringify({session_id: SID})});
    assert.deepEqual([r.code, r.other], [2, '']);
    // taken means gone from the box: what the pipe lost, nobody would resend
    assert.deepEqual(mail.pending(SID), []);
    for (const text of texts) assert.ok(r.text.includes(text), `${text.slice(0, 10)} lost, cut at ${r.text.length} bytes`);
    assert.ok(r.text.endsWith('for anything.\n'));
});

test('mcp server: replies over the pipe buffer reach a slow reader whole after stdin ends', (t) => {
    const h = home(t);
    const n = 100;
    const input = Array.from({length: n}, (_, id) => `${JSON.stringify({jsonrpc: '2.0', id: id + 1, method: 'tools/list'})}\n`).join('');
    const r = piped(h, [MCP], {input});
    assert.ok(r.text.length > 2 * PIPE_BUFFER, `output cut at ${r.text.length} bytes`);
    const ids = r.text.trimEnd().split('\n').map((l) => JSON.parse(l).id);
    assert.deepEqual(ids, Array.from({length: n}, (_, i) => i + 1));
    assert.deepEqual([r.code, r.other], [0, '']);
    const early = piped(h, [MCP], {input, reader: 'sleep 0.4; head -n 1'});
    assert.deepEqual([early.code, early.other], [0, ''], 'a client gone during the drain');
});

test('mcp server: a client gone while stdin is still open is no crash', (t) => {
    // The reader leaves before stdin ends: the EPIPE lands before exitDrained
    // runs, so the server must hold stream errors from its first line, not
    // from EOF (this raced under a loaded full suite). The feeder keeps stdin
    // open until the reader is gone, so the order is forced, not timed.
    const h = home(t);
    const input = Array.from({length: 100}, (_, id) => `${JSON.stringify({jsonrpc: '2.0', id: id + 1, method: 'tools/list'})}\n`).join('');
    // After the reader is gone, one more request: its reply goes to a closed
    // pipe before the server reads stdin again, so the EPIPE precedes EOF by
    // construction, not by timing.
    const late = JSON.stringify({jsonrpc: '2.0', id: 101, method: 'tools/list'});
    const feeder = 'printf "%s" "$INPUT"; i=0; while [ ! -e "$GONE" ] && [ $i -lt 150 ]; do sleep 0.1; i=$((i+1)); done; '
        + `[ -e "$GONE" ] && : >"$SEEN"; printf '%s\\n' '${late}'; sleep 0.3`;
    const r = piped(h, [MCP], {input, feeder, reader: 'head -n 1 >/dev/null; : >"$GONE"'});
    assert.ok(fs.existsSync(path.join(h.dir, 'seen')), 'stdin was still open when the reader left');
    assert.deepEqual([r.code, r.other], [0, '']);
});

function stdinError(t, errCode) {
    const code = `const {main} = await import(${JSON.stringify(pathToFileURL(MCP).href)});
main();
process.stdin.emit('error', Object.assign(new Error('read ${errCode}'), {code: '${errCode}'}));`;
    return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        env: home(t).env, encoding: 'utf8', timeout: 20_000, stdio: ['pipe', 'pipe', 'pipe'],
    });
}

test('mcp server: a broken stdin is an end, not an unhandled crash', (t) => {
    for (const errCode of ['EIO', 'ECONNRESET']) {
        const r = stdinError(t, errCode);
        assert.equal(r.error, undefined, 'the server ended by itself');
        assert.deepEqual([r.status, r.stderr], [0, ''], errCode);
    }
});

test('mcp server: any other stdin read fault still exits 1', (t) => {
    const r = stdinError(t, 'EBADF');
    assert.equal(r.error, undefined, 'the server ended by itself');
    assert.deepEqual([r.status, r.stderr], [1, '']);
});
