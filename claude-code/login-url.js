// The one line every `account login` BROWSER script starts with
// (account-login.js, account-login-devtools.js): the authorize URL kept in a
// file of the login's throwaway dir, 0600 (umask 077), written whole by a
// rename.
import {shellQuote} from '../claude-usage-panel@fschmutz.github.io/lib/pure/sessions.js';

export function keepUrlLine(urlFile) {
  const tmp = shellQuote(`${urlFile}.tmp`);
  return `#!/bin/sh\numask 077\nprintf '%s\\n' "$1" >${tmp} && mv ${tmp} ${shellQuote(urlFile)}\n`;
}
