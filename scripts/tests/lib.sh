# shellcheck shell=bash
#
# lib.sh: the harness every scripts/tests/*-test.sh shares: a scratch
# directory, the pass/fail bookkeeping, the throwaway repository a check runs
# in, and the report line. Each suite keeps only its cases.
#
# Sourced, never run (no shebang: CI only parses it). A suite sources it after
# its own `cd` to the repository root:
#
#   . scripts/tests/lib.sh
#   run_in_repo scripts/check-md-links.sh "a broken link fails" 1 README.md '[x](GONE.md)'
#   summary check-md-links-test
#
# ok NAME / fail NAME [OUTPUT]   count one case and print its line; OUTPUT is
#                                indented under a failure
# run_in_repo SCRIPT NAME WANT_STATUS [PATH CONTENT]...
#                                a fresh git repository holding a copy of
#                                every scripts/*.sh check, scripts/lib/ (what
#                                they source) and the files given, runs SCRIPT there
#                                and asserts its exit status; the output is in
#                                $last_output for a suite that checks it too
# summary SUITE                  the report line, then the status: 0 when no
#                                case failed
#
# This file is generic on purpose: other repositories copy it byte for byte.

passed=0
failed=0
last_output=""
scratch="$(mktemp -d)"
trap 'rm -rf -- "${scratch}"' EXIT

ok() {
  printf 'ok   %s\n' "$1"
  passed=$((passed + 1))
}

fail() {
  local line
  printf 'FAIL %s\n' "$1"
  if [ $# -ge 2 ]; then
    while IFS= read -r line || [ -n "${line}" ]; do
      printf '     | %s\n' "${line}"
    done <<<"$2"
  fi
  failed=$((failed + 1))
}

run_in_repo() {
  local script="$1" name="$2" want="$3" repo status
  shift 3
  repo="${scratch}/case-$((passed + failed))"
  mkdir -p "${repo}/scripts"
  cp scripts/*.sh "${repo}/scripts/"
  cp -R scripts/lib "${repo}/scripts/"
  while [ $# -ge 2 ]; do
    mkdir -p "${repo}/$(dirname "$1")"
    printf '%s\n' "$2" >"${repo}/$1"
    shift 2
  done
  git -C "${repo}" init -q
  git -C "${repo}" add -A
  last_output="$(cd "${repo}" && "./${script}" 2>&1)"
  status=$?
  if [ "${status}" -eq "${want}" ]; then
    ok "${name}"
  else
    fail "${name} (want exit ${want}, got ${status})" "${last_output}"
  fi
}

summary() {
  echo
  printf '%s: %s passed, %s failed\n' "$1" "${passed}" "${failed}"
  [ "${failed}" -eq 0 ]
}
