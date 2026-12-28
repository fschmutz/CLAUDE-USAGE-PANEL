// Where a session's transcript is. Claude Code files it under the directory
// the session was FIRST started in (projects/<that dir, dashed>/<id>.jsonl)
// and keeps writing there when it is resumed from another one, while its live
// registry - and so a snapshot - carries the directory its CURRENT process was
// launched in. The path built from that directory is therefore only the first
// guess: a session that moved (its git worktree removed, say, and resumed from
// elsewhere) is found by its id across the project folders.
//
// tabs.js asks it to reopen a session, pause.js to date its last activity.

import fs from 'node:fs';
import path from 'node:path';

import {isSessionId} from '../claude-usage-panel@fschmutz.github.io/lib/pure/sessions.js';
import {projectsDir, transcriptPath} from './paths.js';

/** mtime of a file, epoch ms, or null when there is none. */
function mtimeOf(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

/**
 * The transcript of one session, {file, mtimeMs}, or null when there is none.
 * The one filed under `cwd` (optional) wins, even over a newer copy elsewhere:
 * it is the one `claude --resume <id>` opens there. Without it every project
 * folder is tried, and of several copies (a renamed project leaves one behind)
 * the newest written wins.
 */
export function findTranscript(io, sessionId, cwd = null) {
  if (!isSessionId(sessionId)) return null;
  const projects = projectsDir(io);
  if (cwd) {
    const file = transcriptPath(projects, cwd, sessionId);
    const mtimeMs = mtimeOf(file);
    if (mtimeMs !== null) return {file, mtimeMs};
  }
  let dirs;
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return null;
  }
  let newest = null;
  for (const d of dirs) {
    const file = path.join(projects, d, `${sessionId}.jsonl`);
    const mtimeMs = mtimeOf(file);
    if (mtimeMs !== null && (newest === null || mtimeMs > newest.mtimeMs)) newest = {file, mtimeMs};
  }
  return newest;
}
