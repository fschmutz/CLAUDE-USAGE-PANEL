// Reopening a session that moved: Claude Code files a transcript under the
// directory the session first started in, a snapshot holds the one it was last
// resumed from
// (claude-code/transcripts.js, tabs.js `reopen`). Throwaway HOME, fake /proc,
// nothing launched.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {projectsDir, transcriptPath} from '../claude-code/paths.js';
import {openPause} from '../claude-code/pause.js';
import {main} from '../claude-code/session-cli.js';
import {openTabs, resumePrompt} from '../claude-code/tabs.js';
import {findTranscript} from '../claude-code/transcripts.js';
import {world} from './session-world.js';

const ID = 'aaaa1111-0000-0000-0000-000000000000';
const STILL = {pid: 202, name: 'STILL', id: 'bbbb2222-0000-0000-0000-000000000000', start: 600};
const worktree = (home) => path.join(home, 'scratch', 'wt-1');
const MOVED = {pid: 101, name: 'MOVED', id: ID, start: 500, startedIn: worktree};

/** A saved snapshot of `sessions`, all of them closed since. */
function closed(t, sessions) {
    const io = world(t, sessions);
    const tabs = openTabs(io);
    const snap = tabs.save('before');
    fs.rmSync(io.procDir, {recursive: true});
    return {io, tabs, snap, row: snap.sessions[0]};
}

const filedUnder = (io, dir, id = ID) => transcriptPath(projectsDir(io), dir, id);

test('a session last resumed from another directory than it started in reopens, by its transcript', (t) => {
    const {io, tabs, snap, row} = closed(t, [MOVED, STILL]);
    fs.mkdirSync(worktree(io.home), {recursive: true}); // the start folder still exists
    const {open, skipped} = tabs.plan(snap);
    assert.deepEqual(skipped, []);
    const file = filedUnder(io, worktree(io.home));
    assert.deepEqual(open[0], {...row, goneCwd: null, transcript: file}, 'same directory, the transcript named');
    assert.deepEqual(open[1], {...snap.sessions[1], goneCwd: null, transcript: null}, 'a session that never moved keeps its id');
    const {steps} = tabs.launch(open, {terminal: 'tmux', dryRun: true});
    assert.ok(steps[0].args.at(-1).includes(`--resume '\\''${file}'\\''`), steps[0].args.at(-1));
    assert.ok(steps[1].args.at(-1).includes(`--resume '\\''${STILL.id}'\\''`), steps[1].args.at(-1));
});

test('the start folder deleted since changes nothing: the transcript outlives it', (t) => {
    const {io, tabs, snap, row} = closed(t, [MOVED]);
    assert.equal(fs.existsSync(worktree(io.home)), false);
    assert.deepEqual(tabs.plan(snap), {open: [{...row, goneCwd: null, transcript: filedUnder(io, worktree(io.home))}], skipped: []});
    assert.equal(tabs.reopenState(row), null);
});

test('a transcript really missing is still reported, whatever else the project folders hold', (t) => {
    const {io, tabs, snap} = closed(t, [{...MOVED, transcript: false}, STILL]);
    // a directory of that name is not a transcript
    fs.mkdirSync(filedUnder(io, worktree(io.home)), {recursive: true});
    const {open, skipped} = tabs.plan(snap);
    assert.deepEqual(open.map((r) => r.name), ['STILL']);
    assert.deepEqual(skipped.map((s) => [s.row.name, s.why]), [['MOVED', 'transcript missing']]);
});

test('the saved directory gone too: the nearest parent still there, never above home', (t) => {
    const {io, tabs, row} = closed(t, [MOVED]);
    const transcript = filedUnder(io, worktree(io.home));
    const repo = path.join(io.home, 'repos', 'app');
    fs.mkdirSync(repo, {recursive: true});
    fs.writeFileSync(path.join(repo, 'file'), '');
    const at = (cwd) => tabs.reopen({...row, cwd}).row;
    for (const [cwd, standIn] of [
        [path.join(repo, 'pkg', 'src'), repo], // a deleted subdirectory comes back in its repo
        [path.join(repo, 'file'), repo], // a file is no directory to open in
        [path.join(io.home, 'gone'), io.home],
        [path.join(path.dirname(io.home), 'elsewhere', 'x'), io.home], // its parent is not ours
        [`${io.home}-twin/x`, io.home],
        [`${io.home}/../../${path.basename(path.dirname(io.home))}/x`, io.home], // `..` climbs out of home
    ]) assert.deepEqual(at(cwd), {...row, cwd: standIn, goneCwd: cwd, transcript}, cwd);
});

test('a session whose own start directory is gone is resumed by its transcript', (t) => {
    // filed under the saved directory, but the tab cannot open there: from
    // the stand-in, Claude Code would not find the id
    const {io, tabs, snap, row} = closed(t, [STILL]);
    fs.rmSync(row.cwd, {recursive: true});
    assert.deepEqual(tabs.plan(snap).open, [{
        ...row, cwd: path.dirname(row.cwd), goneCwd: row.cwd, transcript: filedUnder(io, row.cwd, STILL.id),
    }]);
});

test('a row that is no session, or names none, is refused before any path is built from it', (t) => {
    const {io, tabs, row} = closed(t, [MOVED]);
    fs.writeFileSync(path.join(projectsDir(io), 'evil.jsonl'), '{}\n');
    assert.match(tabs.reopenState({...row, session_id: '../evil'}), /^not a session id/);
    assert.match(tabs.reopenState({...row, session_id: undefined}), /^not a session id/);
    for (const cwd of [undefined, '']) assert.equal(tabs.reopenState({...row, cwd}), 'no directory saved');
    // a snapshot is a file: a transcript or directory note written in it is not believed
    assert.deepEqual(tabs.reopen({...row, transcript: '/x\u0003', goneCwd: '/y'}).row,
        {...row, goneCwd: null, transcript: filedUnder(io, worktree(io.home))});
    // the transcript's path is typed into the tab on macOS, like the directory
    fs.renameSync(path.dirname(filedUnder(io, worktree(io.home))), path.join(projectsDir(io), 'a\u0003b'));
    assert.equal(tabs.reopenState(row), 'control character in the transcript path');
});

test('findTranscript: the given directory first, else the newest copy', (t) => {
    const {io, row} = closed(t, [MOVED]);
    const [old, recent] = [worktree(io.home), path.join(io.home, 'renamed')].map((d) => filedUnder(io, d));
    fs.mkdirSync(path.dirname(recent), {recursive: true});
    fs.writeFileSync(recent, '{}\n');
    fs.utimesSync(old, 1000, 1000);
    fs.utimesSync(recent, 2000, 2000);
    assert.deepEqual(findTranscript(io, ID, row.cwd), {file: recent, mtimeMs: 2_000_000});
    assert.deepEqual(findTranscript(io, ID), {file: recent, mtimeMs: 2_000_000});
    assert.deepEqual(findTranscript(io, ID, worktree(io.home)), {file: old, mtimeMs: 1_000_000});
    fs.rmSync(projectsDir(io), {recursive: true});
    assert.equal(findTranscript(io, ID, row.cwd), null);
});

test('a moved session at work counts as active: its old pause is not replayed', (t) => {
    const {io, row} = closed(t, [MOVED]);
    const pause = openPause(io);
    const cp = pause.checkpointPath(ID);
    fs.mkdirSync(path.dirname(cp), {recursive: true});
    fs.writeFileSync(cp, '# checkpoint\n');
    const written = fs.statSync(cp).mtimeMs;
    io.nowMs = () => written + 7_200_000;
    const worked = new Date(written + 3_600_000);
    fs.utimesSync(filedUnder(io, worktree(io.home)), worked, worked);
    assert.equal(pause.pendingCheckpoint(ID, row.cwd), null);
});

test('a process resumed by transcript path holds that session: running, never opened twice', (t) => {
    const {io, tabs, snap, row} = closed(t, [MOVED]);
    const file = filedUnder(io, worktree(io.home));
    const dir = path.join(io.procDir, '777');
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'cmdline'), ['claude', '--name', 'MOVED', '--resume', file, ''].join('\0'));
    fs.symlinkSync(row.cwd, path.join(dir, 'cwd'));
    fs.writeFileSync(path.join(dir, 'stat'), `777 (claude) S 1 0 0 34816 ${'0 '.repeat(40)}`);
    assert.deepEqual(tabs.liveSessions().map((r) => [r.name, r.session_id]), [['MOVED', ID]]);
    assert.deepEqual(tabs.unaccounted(), [], 'autosave does not go red on it');
    assert.deepEqual(tabs.plan(snap).skipped.map((s) => s.why), ['already running']);
    // any other .jsonl is a search term for the picker: no session known
    fs.writeFileSync(path.join(dir, 'cmdline'), ['claude', '--resume', '/p/notes.jsonl', ''].join('\0'));
    assert.deepEqual(tabs.unaccounted().map((p) => p.pid), [777]);
});

test('CLI: open says which directory was gone, and the session is told', async (t) => {
    const {io, row} = closed(t, [MOVED, STILL]);
    fs.rmSync(row.cwd, {recursive: true});
    let text = '';
    const run = (...argv) => (text = '', main(argv, {...io, stdout: (s) => (text += s)}));
    assert.equal(await run('show', 'before'), 0);
    assert.match(text, /MOVED\s+aaaa1111\s+cwd gone/);
    assert.equal(await run('open', 'before', '--dry-run', '--terminal=tmux'), 0);
    assert.ok(text.includes(`${path.dirname(row.cwd)} (${row.cwd} is gone)`), text);
    assert.equal(text.match(/no longer exists/g).length, 1, 'only the session it is true of');
    assert.match(text, /2 windows in tmux session/);
    // your own first message starts work at once: the note stays in front of it
    await run('open', 'before', '--dry-run', '--terminal=tmux', '--prompt=carry on');
    assert.match(text, /no longer exists[^']*carry on/);
    assert.equal(text.match(/no longer exists/g).length, 1);
    await run('open', 'before', '--dry-run', '--terminal=tmux', '--no-prompt');
    assert.doesNotMatch(text, /no longer exists/);
});

test('the gone-directory note types no control character into the tab', () => {
    const text = resumePrompt({label: 'x', savedAt: 0, nowMs: 60_000, goneCwd: '/a\u0003b', cwd: '/home/me'});
    assert.match(text, /Your directory \/a b no longer exists: you were reopened in \/home\/me/);
    assert.doesNotMatch(resumePrompt({label: 'x', savedAt: 0, nowMs: 60_000}), /no longer exists/);
});
