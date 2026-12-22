#!/usr/bin/env bash
#
# attribution-guard-test.sh: the fixtures scripts/attribution-guard.sh has to
# get right, and the ones it has to leave alone.
#
# Plain bash on purpose: bats would be a dependency for one script, and this
# runs in CI on a runner that has nothing installed but jq and gh.
#
# Each case feeds the guard a recorded `gh api …/commits` payload and a pull
# request body file, then asserts the exit status and one line of the output.
# The pairs that matter are the ones that look alike: a `Co-authored-by:`
# trailer naming the owner passes while one naming anybody else fails, and a
# commit about a database cursor passes while an agent footer fails.
#
#   scripts/tests/attribution-guard-test.sh
#
# Exit 0 when every case holds, 1 otherwise.
#
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 1

readonly GUARD="scripts/attribution-guard.sh"
readonly FIXTURES="scripts/tests/fixtures"

# shellcheck source=lib.sh
. scripts/tests/lib.sh

case_allow=""

# run_case NAME WANT_STATUS WANT_TEXT -- ARGS…  (WANT_TEXT empty: any output)
#
# Every case runs without the live runner context. Inside a workflow the
# runner's GITHUB_EVENT_PATH and GITHUB_REPOSITORY would otherwise reach the
# guard, and an `edited` event turns on the title and body re-read against a
# fixture pull request number that does not exist. A case that tests the
# re-read passes -R, --pr and --refresh-text itself.
#
# Every case reads the fixture allow file (owner@example.com) unless it passes
# --allow-file: the repository's own .github/attribution-allow.txt names its
# real owner, differs from one repository to the next, and never reaches a case.
run_case() {
  local name="$1" want_status="$2" want_text="$3" output status
  shift 3
  output="$(env -u GITHUB_EVENT_PATH -u GITHUB_EVENT_NAME -u GITHUB_REPOSITORY \
    -u GITHUB_BASE_REF -u GH_TOKEN -u GITHUB_TOKEN \
    GITHUB_ACTIONS=false ATTRIBUTION_ALLOW="${case_allow}" \
    ATTRIBUTION_ALLOW_FILE="${FIXTURES}/allow-owner.txt" timeout 10 "${GUARD}" "$@" 2>&1)"
  status=$?
  case_allow=""
  last_output="${output}"

  if [ "${status}" -ne "${want_status}" ]; then
    fail "${name}: exit ${status}, expected ${want_status}" "${output}"
    return
  fi
  if [ -n "${want_text}" ]; then
    case "${output}" in
      *"${want_text}"*) ;;
      *)
        fail "${name}: output does not mention \"${want_text}\"" "${output}"
        return
        ;;
    esac
  fi
  ok "${name}"
}

# --- identity -----------------------------------------------------------------

run_case "clean commits and a clean body pass" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-clean.json" \
  --body-file "${FIXTURES}/body-clean.md"

run_case "an author nobody vouched for fails" 1 "author <somebody@example.com>" \
  --commits-file "${FIXTURES}/commits-foreign-author.json" --commits-only

run_case "an agent as committer fails" 1 "committer <cursoragent@cursor.com>" \
  --commits-file "${FIXTURES}/commits-foreign-committer.json" --commits-only

run_case "a GitHub web merge passes" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-web-merge.json" \
  --body-file "${FIXTURES}/body-clean.md"

run_case "dependabot and github-actions pass" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-bot-author.json" \
  --body-file "${FIXTURES}/body-clean.md"

# The name beside the address is its own check: the address here is the
# owner's and is on the list, and the commit still fails.
run_case "a tool as the author name fails" 1 "author name \"Cursor Agent\" reads as a tool" \
  --commits-file "${FIXTURES}/commits-tool-name.json" --commits-only

run_case "a tool as the committer name fails" 1 "committer name \"Claude\" reads as a tool" \
  --commits-file "${FIXTURES}/commits-tool-name.json" --commits-only

run_case "a human whose name collides fails by default" 1 "author name \"Jean-Claude Dubois\" reads as a tool" \
  --commits-file "${FIXTURES}/commits-human-name.json" --commits-only

case_allow="jc.dubois@example.com,name:Jean-Claude Dubois"
run_case "a name: entry exempts that human" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-human-name.json" \
  --body-file "${FIXTURES}/body-clean.md"

# --- the allow file is missing, empty, or unreadable ---------------------------

# There is no built-in owner to fall back on: with no address configured the
# guard refuses to run, so a deleted allow file is an error, never a pass.
run_case "a missing allow file and no ATTRIBUTION_ALLOW is an error" 2 "no address on the allow-list" \
  --allow-file "${FIXTURES}/no-such-allow-file.txt" \
  --commits-file "${FIXTURES}/commits-clean.json" --commits-only

case_allow="owner@example.com"
run_case "a missing allow file warns when ATTRIBUTION_ALLOW carries the run" 0 "is missing" \
  --allow-file "${FIXTURES}/no-such-allow-file.txt" \
  --commits-file "${FIXTURES}/commits-clean.json" --commits-only

case_allow="owner@example.com"
run_case "a missing allow file still fails a foreign author" 1 "author <somebody@example.com>" \
  --allow-file "${FIXTURES}/no-such-allow-file.txt" \
  --commits-file "${FIXTURES}/commits-foreign-author.json" --commits-only

run_case "a comment-only allow file is an error" 2 "no address on the allow-list" \
  --allow-file "${FIXTURES}/allow-comments-only.txt" \
  --commits-file "${FIXTURES}/commits-clean.json" --commits-only

# chmod 000 means nothing to root, so this one only runs where it can.
if [ "$(id -u)" -ne 0 ]; then
  unreadable="$(mktemp)"
  printf '%s\n' "owner@example.com" >"${unreadable}"
  chmod 000 "${unreadable}"
  run_case "an unreadable allow file is an error when it is the only source" 2 "is not readable" \
    --allow-file "${unreadable}" \
    --commits-file "${FIXTURES}/commits-clean.json" --commits-only
  rm -f "${unreadable}"
else
  echo "skip an unreadable allow file is an error (running as root)"
fi

# GitHub sends `"author": null` for an email it cannot map to an account. The
# name check must still see the name: an empty login once shifted every later
# field one slot left, and "Claude" was read as a committer login.
run_case "a tool-named author is caught when the author login is absent" 1 "author name \"Claude\"" \
  --commits-file "${FIXTURES}/commits-tool-name-no-login.json" --commits-only

# A refresh that cannot reach the API must fail, not fall back to the payload.
stub="$(mktemp -d)"
printf '#!/bin/sh\nexit 1\n' >"${stub}/gh"
chmod +x "${stub}/gh"
saved_path="${PATH}"
PATH="${stub}:${PATH}"
run_case "a failed re-read of the title and body is an error" 2 "could not re-read" \
  -R owner/repo --pr 1 --refresh-text \
  --commits-file "${FIXTURES}/commits-clean.json"
PATH="${saved_path}"
rm -rf "${stub}"

# A refresh with no pull request to re-read is the same failure: skipping it
# would check whatever title and body the payload or the files carried.
run_case "a refresh with no repository or pull request is an error" 2 "cannot re-read" \
  --refresh-text --commits-file "${FIXTURES}/commits-clean.json"

# --- the allow-list is configurable -------------------------------------------

run_case "an address off the list fails" 1 "author <deputy@example.com>" \
  --commits-file "${FIXTURES}/commits-env-allowed.json" --commits-only

case_allow="deputy@example.com"
run_case "ATTRIBUTION_ALLOW adds an address" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-env-allowed.json" \
  --body-file "${FIXTURES}/body-clean.md"

# --- commit messages ----------------------------------------------------------

run_case "a trailer naming someone else fails" 1 "Co-authored-by: <somebody@example.com>" \
  --commits-file "${FIXTURES}/commits-foreign-trailer.json" --commits-only

run_case "a trailer naming the owner passes" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-owner-trailer.json" \
  --body-file "${FIXTURES}/body-clean.md"

run_case "a trailer naming an agent fails" 1 "Co-authored-by: <cursoragent@cursor.com>" \
  --commits-file "${FIXTURES}/commits-agent-trailer.json" --commits-only

# An allow-listed address does not make a tool a co-author: the name beside it
# is checked as it is for the author and the committer, and a human whose name
# collides is exempted the same way, by a name: entry.
run_case "a trailer with an allowed address under a tool name fails" 1 "Co-authored-by name \"Claude\" reads as a tool" \
  --commits-file "${FIXTURES}/commits-tool-coauthor.json" --commits-only

run_case "a trailer naming a colliding human fails by default" 1 "Co-authored-by name \"Jean-Claude Dubois\" reads as a tool" \
  --commits-file "${FIXTURES}/commits-human-coauthor.json" --commits-only

case_allow="name:Jean-Claude Dubois"
run_case "a name: entry exempts that co-author" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-human-coauthor.json" --commits-only

run_case "an agent footer in a commit message fails" 1 "link to an assistant product page" \
  --commits-file "${FIXTURES}/commits-agent-footer.json" --commits-only

# The footer rules overlap, the usual footer trips four of them at once, so
# these two carry nothing but the rule they are named after. Delete the rule
# and the case goes red instead of being covered by a neighbour.
run_case "a robot emoji on its own fails" 1 "robot-emoji attribution footer" \
  --commits-file "${FIXTURES}/commits-robot-emoji.json" --commits-only

run_case "\"Generated with\" plus a tool name on its own fails" 1 "\"generated with\" assistant footer" \
  --commits-file "${FIXTURES}/commits-generated-with.json" --commits-only

# One tool list feeds the name check and the footer check: a tool the name
# check knew and the footer check did not ("Devin") once passed as a footer.
run_case "\"Generated with\" naming any listed tool fails" 1 "PR body: \"generated with\" assistant footer" \
  --commits-file "${FIXTURES}/commits-clean.json" \
  --body-file "${FIXTURES}/body-generated-with-devin.md"

# The false-positive case, and the reason the patterns are footer-shaped: a
# database cursor, a fixture generated with Playwright, and a cursor.com URL
# that is not an agent run.
run_case "ordinary prose about a cursor passes" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-ordinary-prose.json" \
  --body-file "${FIXTURES}/body-clean.md"

# A commit message that names the tools mid-sentence (which is what a commit
# changing this guard looks like) is prose, not a footer.
run_case "a message that names tools mid-sentence passes" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-prose-names-a-tool.json" \
  --body-file "${FIXTURES}/body-clean.md"

# --- the pull request title and body ------------------------------------------

run_case "a clean title and body pass" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-clean.json" \
  --title-file "${FIXTURES}/title-clean.txt" \
  --body-file "${FIXTURES}/body-clean.md"

run_case "an agent in the title fails" 1 "PR title: agent attribution" \
  --commits-file "${FIXTURES}/commits-clean.json" \
  --title-file "${FIXTURES}/title-agent.txt" \
  --body-file "${FIXTURES}/body-clean.md"

run_case "the agent body markers fail" 1 "PR body: Cursor agent pull request body marker" \
  --commits-file "${FIXTURES}/commits-clean.json" \
  --body-file "${FIXTURES}/body-markers.md"

run_case "an \"Open in …\" footer fails" 1 "PR body:" \
  --commits-file "${FIXTURES}/commits-clean.json" \
  --body-file "${FIXTURES}/body-agent-footer.md"

run_case "a \"Generated with\" footer fails" 1 "PR body:" \
  --commits-file "${FIXTURES}/commits-clean.json" \
  --body-file "${FIXTURES}/body-generated-with.md"

# --- the runner's own context -------------------------------------------------

# This suite runs inside the `edited` workflow too. The runner exports its
# event and repository; they must not reach a fixture case, or every case that
# reads the title and body tries the API for a pull request that is not there.
runner_event="$(mktemp)"
printf '%s\n' '{"action":"edited","pull_request":{"number":45,"title":"x","body":""}}' >"${runner_event}"
saved_event_path="${GITHUB_EVENT_PATH-}" saved_event_set="${GITHUB_EVENT_PATH+set}"
saved_repository="${GITHUB_REPOSITORY-}" saved_repository_set="${GITHUB_REPOSITORY+set}"
export GITHUB_EVENT_PATH="${runner_event}" GITHUB_REPOSITORY="owner/repo"
run_case "an edited event in the runner's env does not reach a case" 0 "no foreign attribution" \
  --commits-file "${FIXTURES}/commits-clean.json" \
  --body-file "${FIXTURES}/body-clean.md"
if [ -n "${saved_event_set}" ]; then export GITHUB_EVENT_PATH="${saved_event_path}"; else unset GITHUB_EVENT_PATH; fi
if [ -n "${saved_repository_set}" ]; then export GITHUB_REPOSITORY="${saved_repository}"; else unset GITHUB_REPOSITORY; fi
rm -f "${runner_event}"

# --- on a pull request, the base branch's allow-list decides --------------------

# The runner sets GITHUB_BASE_REF on a pull request. The allow-list is then read
# from the base branch through the API, never from the checkout, which is the
# pull request's own copy: here that copy already names the deputy it needs.
# The stub answers only the raw contents request for the base branch's file,
# from $STUB_BASE_LIST, and fails when $STUB_BASE_LIST is unset.
base_stub="${scratch}/gh-base"
base_checkout="${scratch}/pr-checkout"
mkdir -p "${base_stub}" "${base_checkout}/.github"
printf 'owner@example.com\ndeputy@example.com\n' >"${base_checkout}/.github/attribution-allow.txt"
cat >"${base_stub}/gh" <<'STUB'
#!/bin/sh
case "$*" in
  *"application/vnd.github.raw+json"*"repos/owner/repo/contents/.github/attribution-allow.txt?ref=main"*)
    [ -n "${STUB_BASE_LIST+set}" ] || exit 1
    printf '%b' "${STUB_BASE_LIST}"
    ;;
  *) exit 99 ;;
esac
STUB
chmod +x "${base_stub}/gh"

# base_case NAME WANT_STATUS WANT_TEXT [ATTRIBUTION_ALLOW]: the deputy's commit,
# run from the pull request's checkout with the runner's pull request context.
base_case() {
  local name="$1" want_status="$2" want_text="$3" output status
  output="$(cd "${base_checkout}" && env -u GITHUB_EVENT_PATH -u GITHUB_EVENT_NAME \
    -u GH_TOKEN -u GITHUB_TOKEN -u ATTRIBUTION_ALLOW_FILE \
    PATH="${base_stub}:${PATH}" GITHUB_ACTIONS=false GITHUB_BASE_REF=main \
    GITHUB_REPOSITORY=owner/repo ATTRIBUTION_ALLOW="${4:-}" \
    timeout 10 "${OLDPWD}/${GUARD}" \
    --commits-file "${OLDPWD}/${FIXTURES}/commits-env-allowed.json" --commits-only 2>&1)"
  status=$?
  if [ "${status}" -ne "${want_status}" ] || [[ "${output}" != *"${want_text}"* ]]; then
    fail "${name}: exit ${status}, expected ${want_status} with \"${want_text}\"" "${output}"
  else
    ok "${name}"
  fi
}

STUB_BASE_LIST='owner@example.com\n' \
  base_case "the base branch allow-list decides, not the pull request's copy" 1 "author <deputy@example.com>"
STUB_BASE_LIST='owner@example.com\ndeputy@example.com\n' \
  base_case "an address on the base branch allow-list passes" 0 "no foreign attribution"
base_case "a failed base read is an error, never the pull request's copy" 2 "could not read .github/attribution-allow.txt from the base branch main"
base_case "a failed base read still fails when ATTRIBUTION_ALLOW carries the run" 1 "could not read .github/attribution-allow.txt" "owner@example.com"

# --- refusals -----------------------------------------------------------------

run_case "a pull request with no commits is an error" 2 "no commits" \
  --commits-file "${FIXTURES}/commits-empty.json" --commits-only

run_case "an unknown argument is an error" 2 "unknown argument" --nonsense

# An option that takes a value, given last, once looped forever (`shift 2`
# fails on one argument): the timeout turns a hang back into a failure.
for option in --pr -R --commits-file --allow-file --title-file --body-file; do
  run_case "${option} with no value is an error" 2 "${option} needs a value" \
    --commits-file "${FIXTURES}/commits-clean.json" "${option}"
done

# --- the success line says what was checked -----------------------------------

run_case "--commits-only does not claim the title and body" 0 "title and body not checked" \
  --commits-file "${FIXTURES}/commits-clean.json" --commits-only
if grep -q "and the pull request title and body carry" <<<"${last_output}"; then
  fail "--commits-only success line names the title and body" "${last_output}"
fi

# --- a pull request longer than the API's commit list -------------------------

# GitHub stops /pulls/N/commits at 250 entries. The stub answers the list with
# the clean fixture (2 commits) and the pull request with its own count.
stub="${scratch}/gh-count"
mkdir -p "${stub}"
cat >"${stub}/gh" <<STUB
#!/bin/sh
case "\$2" in
  */commits) cat "${PWD}/${FIXTURES}/commits-clean.json" ;;
  */pulls/*) echo "\${STUB_COMMITS:-2}" ;;
  *) exit 99 ;;
esac
STUB
chmod +x "${stub}/gh"
saved_path="${PATH}"
PATH="${stub}:${PATH}"
STUB_COMMITS=2 run_case "a pull request the API lists in full passes" 0 "2 commit(s)" \
  -R owner/repo --pr 7 --commits-only
STUB_COMMITS=300 run_case "a pull request longer than the API's list is an error" 2 "listed 2 of the 300 commits" \
  -R owner/repo --pr 7 --commits-only
PATH="${saved_path}"

summary attribution-guard-test
