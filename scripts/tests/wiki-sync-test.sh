#!/usr/bin/env bash
#
# wiki-sync-test.sh: what scripts/wiki-sync.sh publishes, against a local
# bare repository standing in for <repo>.wiki.git (no network, no token).
#
# Plain bash, on the shared harness scripts/tests/lib.sh. Each case builds a
# source repository with committed wiki pages, runs the sync into a fresh
# bare "wiki" remote, and reads back what landed there. The cases that matter:
# a run outside GitHub Actions is refused before it touches anything (the wiki
# is published by the wiki workflow only, never from a laptop), a gitignored
# file under wiki/ is never published (the sync once copied the working tree,
# so a stray export or a draft reached the GitHub wiki), and a run with an
# untracked or uncommitted change under wiki/ is refused.
#
# The last cases read .github/workflows/wiki.yml itself: a default-branch run
# that does not publish has to say so, since a skipped job prints nothing.
#
# Git runs without the global and system config, so no push guard, alias or
# hook of the machine running the suite is involved.
#
#   scripts/tests/wiki-sync-test.sh
#
# Exit 0 when every case holds, 1 otherwise.
#
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 1

readonly SCRIPT="scripts/wiki-sync.sh"
readonly WORKFLOW=".github/workflows/wiki.yml"

# shellcheck source=lib.sh
. scripts/tests/lib.sh

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
unset GITHUB_SHA
readonly ID=(-c user.name=Tester -c user.email=tester@example.com -c init.defaultBranch=master)

# setup DIR: DIR/src, a repository with two committed wiki pages and a
# gitignored export beside them, and DIR/wiki.git, its wiki remote holding one
# page saved through the UI.
setup() {
  local seed="$1/seed"
  mkdir -p "$1/src/scripts" "$1/src/wiki"
  cp "${SCRIPT}" "$1/src/scripts/"
  printf '%s\n' '# Home' >"$1/src/wiki/Home.md"
  printf '%s\n' '# Guide' >"$1/src/wiki/Guide.md"
  printf '%s\n' '*.csv' >"$1/src/.gitignore"
  git "${ID[@]}" -C "$1/src" init -q
  git "${ID[@]}" -C "$1/src" add -A
  git "${ID[@]}" -C "$1/src" commit -q -m "docs: the wiki"
  printf '%s\n' 'name,amount' >"$1/src/wiki/export.csv"
  git "${ID[@]}" init -q --bare "$1/wiki.git"
  git "${ID[@]}" init -q "${seed}"
  printf '%s\n' 'made in the UI' >"${seed}/Home.md"
  git "${ID[@]}" -C "${seed}" add -A
  git "${ID[@]}" -C "${seed}" commit -q -m "Initial Home page"
  git "${ID[@]}" -C "${seed}" push -q "$1/wiki.git" HEAD:master
}

# sync DIR [GITHUB_ACTIONS value]: run the sync in DIR/src as the wiki
# workflow does (GITHUB_ACTIONS=true), or with the value given, or with the
# variable unset when that value is the word `unset`; sets status and
# last_output.
sync() {
  local ga="${2-true}"
  if [ "${ga}" = unset ]; then
    last_output="$(cd "$1/src" && env -u GITHUB_ACTIONS WIKI_URL="$1/wiki.git" ./scripts/wiki-sync.sh 2>&1)"
  else
    last_output="$(cd "$1/src" && GITHUB_ACTIONS="${ga}" WIKI_URL="$1/wiki.git" ./scripts/wiki-sync.sh 2>&1)"
  fi
  status=$?
}

# published DIR: the files on the wiki remote's branch, one per line.
published() {
  git -C "$1/wiki.git" ls-tree --name-only -r master
}

n=0
for ga in unset "" false 1 TRUE; do
  n=$((n + 1))
  dir="${scratch}/local-${n}"
  setup "${dir}"
  sync "${dir}" "${ga}"
  label="outside CI (GITHUB_ACTIONS '${ga}') the sync refuses, names the wiki workflow, publishes nothing"
  if [ "${status}" -eq 1 ] && grep -qF "published only by the wiki workflow" <<<"${last_output}" \
    && grep -qF "workflow_dispatch" <<<"${last_output}" \
    && [ "$(git -C "${dir}/wiki.git" show master:Home.md)" = "made in the UI" ]; then
    ok "${label}"
  else
    fail "${label} (exit ${status})" "${last_output}"
  fi
done

dir="${scratch}/unreachable"
setup "${dir}"
last_output="$(cd "${dir}/src" && GITHUB_ACTIONS=true WIKI_URL="https://x-access-token:s3cr3t-t0ken@127.0.0.1:1/o/r.wiki.git" ./scripts/wiki-sync.sh 2>&1)"
status=$?
label="an unreachable wiki prints git's error, token never shown, annotated as a failed clone, not a missing wiki"
if [ "${status}" -eq 1 ] && ! grep -qF "s3cr3t-t0ken" <<<"${last_output}" \
  && grep -qF "127.0.0.1" <<<"${last_output}" && grep -qF "title=Wiki clone failed" <<<"${last_output}" \
  && ! grep -qF "title=Wiki not initialised" <<<"${last_output}"; then
  ok "${label}"
else
  fail "${label} (exit ${status})" "${last_output}"
fi

# Git redacts credentials from its own errors, so the case above passes with or
# without the mask. A stand-in git that echoes the clone URL as given (as a
# credential helper, a proxy or an older git can) proves the mask itself.
# fake_git DIR LINE: a git in DIR/bin whose clone of an https URL fails with
# LINE alone ("fatal" prints git's own "fatal: repository '<url>' not found",
# "remote" prints GitHub's "remote: Repository not found."); either one must
# read as a missing wiki.
fake_git() {
  local real_git
  real_git="$(command -v git)"
  mkdir -p "$1/bin"
  cat >"$1/bin/git" <<FAKE
#!/usr/bin/env bash
for arg in "\$@"; do
  case "\${arg}" in
    https://*)
      if [ "\$1" = clone ]; then
        if [ "$2" = remote ]; then echo "remote: Repository not found." >&2
        else echo "fatal: repository '\${arg}' not found" >&2; fi
        exit 128
      fi ;;
  esac
done
exec "${real_git}" "\$@"
FAKE
  chmod +x "$1/bin/git"
}

dir="${scratch}/raw-url"
setup "${dir}"
fake_git "${dir}" fatal
last_output="$(cd "${dir}/src" && PATH="${dir}/bin:${PATH}" GITHUB_ACTIONS=true WIKI_URL="https://x-access-token:s3cr3t@t0ken@example.com/o/r.wiki.git" ./scripts/wiki-sync.sh 2>&1)"
status=$?
label="a missing wiki echoing the URL: credentials masked, an @ in the token too, annotated as not initialised"
if [ "${status}" -eq 1 ] && ! grep -qF "s3cr3t" <<<"${last_output}" && ! grep -qF "t0ken" <<<"${last_output}" \
  && grep -qF "https://***@example.com/o/r.wiki.git" <<<"${last_output}" \
  && grep -qF "title=Wiki not initialised" <<<"${last_output}"; then
  ok "${label}"
else
  fail "${label} (exit ${status})" "${last_output}"
fi

dir="${scratch}/remote-not-found"
setup "${dir}"
fake_git "${dir}" remote
last_output="$(cd "${dir}/src" && PATH="${dir}/bin:${PATH}" GITHUB_ACTIONS=true WIKI_URL="https://x-access-token:s3cr3t@example.com/o/r.wiki.git" ./scripts/wiki-sync.sh 2>&1)"
status=$?
label="GitHub's 'remote: Repository not found.' alone is annotated as a missing wiki"
if [ "${status}" -eq 1 ] && grep -qF "title=Wiki not initialised" <<<"${last_output}"; then
  ok "${label}"
else
  fail "${label} (exit ${status})" "${last_output}"
fi

dir="${scratch}/no-url"
setup "${dir}"
last_output="$(cd "${dir}/src" && env -u WIKI_URL GITHUB_ACTIONS=true ./scripts/wiki-sync.sh 2>&1)"
status=$?
label="in CI without WIKI_URL the sync refuses instead of guessing a remote"
if [ "${status}" -eq 1 ] && grep -qF "WIKI_URL is not set" <<<"${last_output}"; then
  ok "${label}"
else
  fail "${label} (exit ${status})" "${last_output}"
fi

dir="${scratch}/clean"
setup "${dir}"
sync "${dir}"
label="a clean wiki/ is published as committed, the gitignored export left out"
if [ "${status}" -eq 0 ] && [ "$(published "${dir}" | tr '\n' ' ')" = "Guide.md Home.md " ]; then
  ok "${label}"
else
  fail "${label} (exit ${status}: $(published "${dir}" | tr '\n' ' '))" "${last_output}"
fi

dir="${scratch}/untracked"
setup "${dir}"
printf '%s\n' '# Draft' >"${dir}/src/wiki/Draft.md"
sync "${dir}"
label="an untracked page under wiki/ is refused, not published"
if [ "${status}" -eq 1 ] && grep -qF "not committed" <<<"${last_output}" && ! published "${dir}" | grep -qx Draft.md; then
  ok "${label}"
else
  fail "${label} (exit ${status})" "${last_output}"
fi

dir="${scratch}/modified"
setup "${dir}"
printf '%s\n' '# Home, edited and not committed' >"${dir}/src/wiki/Home.md"
sync "${dir}"
label="an uncommitted edit under wiki/ is refused, the wiki left as it was"
if [ "${status}" -eq 1 ] && grep -qF "not committed" <<<"${last_output}" && [ "$(git -C "${dir}/wiki.git" show master:Home.md)" = "made in the UI" ]; then
  ok "${label}"
else
  fail "${label} (exit ${status})" "${last_output}"
fi

dir="${scratch}/deleted"
setup "${dir}"
git "${ID[@]}" -C "${dir}/src" rm -q wiki/Guide.md
git "${ID[@]}" -C "${dir}/src" commit -q -m "docs: drop the guide"
sync "${dir}"
label="a page deleted in a commit is deleted from the wiki"
if [ "${status}" -eq 0 ] && [ "$(published "${dir}" | tr '\n' ' ')" = "Home.md " ]; then
  ok "${label}"
else
  fail "${label} (exit ${status}: $(published "${dir}" | tr '\n' ' '))" "${last_output}"
fi

# job ID: the lines of job ID in the wiki workflow.
job() {
  awk -v id="$1" '/^(  )?[^ #]/ { inside = ($0 == "  " id ":") } inside' "${WORKFLOW}"
}

# job_if ID: the condition of job ID.
job_if() {
  job "$1" | sed -n 's/^    if: //p'
}

# job_run ID: the script of the one `run: |` step of job ID.
job_run() {
  job "$1" | awk '/^        run: \|$/ { on = 1; next } on && NF && !/^          / { exit } on { print substr($0, 11) }'
}

# The whole condition of each job, not a part of it. `needs:` would skip the
# warning together with the job it waits on, and an `if:` on a step could mute it.
on_default="github.ref == format('refs/heads/{0}', github.event.repository.default_branch)"
warn_job="$(job warn-unpublished)"
label="on the default branch the wiki workflow either publishes or warns, on the same WIKI_SYNC test"
if [ "$(job_if publish)" = "${on_default} && vars.WIKI_SYNC == 'true'" ] \
  && [ "$(job_if warn-unpublished)" = "${on_default} && vars.WIKI_SYNC != 'true'" ] \
  && ! grep -qE '^    needs:|^      (- |  )if:' <<<"${warn_job}"; then
  ok "${label}"
else
  fail "${label}" "publish: $(job_if publish)
${warn_job}"
fi

# Run as the runner does: bash -e, the summary a file named by the variable.
dir="${scratch}/warn-unpublished"
mkdir -p "${dir}"
job_run warn-unpublished >"${dir}/run.sh"
: >"${dir}/summary.md"
last_output="$(GITHUB_STEP_SUMMARY="${dir}/summary.md" bash -e "${dir}/run.sh" 2>&1)"
status=$?
label="an unpublished wiki leaves a warning and a job-summary line, both naming WIKI_SYNC"
if [ "${status}" -eq 0 ] && grep -q '^::warning .*WIKI_SYNC' <<<"${last_output}" \
  && grep -qF "WIKI_SYNC" "${dir}/summary.md"; then
  ok "${label}"
else
  fail "${label} (exit ${status})" "${last_output}
summary: $(cat "${dir}/summary.md")"
fi

summary wiki-sync-test
