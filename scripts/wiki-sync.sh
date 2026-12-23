#!/usr/bin/env bash
#
# Mirror the wiki/ directory into this repository's GitHub wiki.
#
# wiki/ is the source of truth. This script makes the wiki repository match it
# exactly: pages deleted here are deleted there, and pages edited through the
# GitHub wiki UI are overwritten. That is the point: one source, reviewed in a
# pull request like any other change.
#
# It publishes wiki/ as committed at HEAD, never the working tree: the pages come
# from `git archive HEAD`, so an untracked or gitignored file under wiki/ (a
# stray export, a draft), which never reached the name scan, gitleaks or a
# review, cannot be published under a "sync from <sha>" that does not contain it.
# A run with uncommitted or untracked changes under wiki/ is refused, so an edit
# the archive leaves out is reported, not dropped in silence.
#
# Runs only in CI, from .github/workflows/wiki.yml: the wiki is published by
# that workflow and nothing else, never from a laptop. Outside GitHub Actions
# the script refuses to start. To publish without a push to wiki/, run the
# workflow by hand (Actions -> wiki -> Run workflow, or `gh workflow run
# wiki.yml`): that is what its workflow_dispatch trigger is for. The check
# stops an accidental local run; it is not a security boundary, the token the
# workflow puts in WIKI_URL is.
#
# One-time setup, and the thing that surprises everyone: enabling Wikis in the
# repository settings does not create the <repo>.wiki.git remote. GitHub creates
# it only when the first page is saved in the wiki UI. Until then every push here
# fails with "Repository not found", so create one throwaway page by hand: this
# sync overwrites it on the next run.
#
# Environment:
#   GITHUB_ACTIONS     must be `true` (set by the runner); anything else refuses
#   WIKI_URL           push URL of the <repo>.wiki.git remote, with its token;
#                      set by the workflow
#   GIT_AUTHOR_NAME    optional: defaults to the author of the source commit
#   GIT_AUTHOR_EMAIL   optional
#
set -euo pipefail

if [ "${GITHUB_ACTIONS:-}" != "true" ]; then
  cat >&2 <<'REFUSE'
wiki-sync: refused: the wiki is published only by the wiki workflow, never from
a local checkout. Merge the change to wiki/ on the default branch and let
.github/workflows/wiki.yml publish it, or run that workflow by hand through its
workflow_dispatch trigger (Actions -> wiki -> Run workflow, or
`gh workflow run wiki.yml`).
REFUSE
  exit 1
fi

if [ -z "${WIKI_URL:-}" ]; then
  echo "wiki-sync: WIKI_URL is not set; .github/workflows/wiki.yml sets it" >&2
  exit 1
fi

repo_root="$(git rev-parse --show-toplevel)"

if [ -z "$(git -C "${repo_root}" ls-tree --name-only HEAD -- wiki/)" ]; then
  echo "wiki-sync: wiki/ holds no committed page at HEAD; refusing to wipe the published wiki" >&2
  exit 1
fi

if [ -n "$(git -C "${repo_root}" status --porcelain --untracked-files=all -- wiki)" ]; then
  echo "wiki-sync: wiki/ has changes that are not committed; commit or drop them first:" >&2
  git -C "${repo_root}" status --short --untracked-files=all -- wiki >&2
  exit 1
fi

# Attribute the wiki commit to whoever wrote the source commit, not to the CI
# identity that happened to run the job. The published history should name the
# person who edited the page.
if [ -z "${GIT_AUTHOR_NAME:-}" ]; then
  GIT_AUTHOR_NAME="$(git -C "${repo_root}" log -1 --format='%an')"
fi
if [ -z "${GIT_AUTHOR_EMAIL:-}" ]; then
  GIT_AUTHOR_EMAIL="$(git -C "${repo_root}" log -1 --format='%ae')"
fi
export GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL
export GIT_COMMITTER_NAME="${GIT_AUTHOR_NAME}"
export GIT_COMMITTER_EMAIL="${GIT_AUTHOR_EMAIL}"

work_dir="$(mktemp -d)"
source_dir="${work_dir}/source/wiki"
cleanup() { rm -rf "${work_dir}"; }
trap cleanup EXIT

# A failed clone is not recoverable here: pushing to a wiki remote that GitHub
# has not created yet fails the same way, so say what the one-time fix is instead
# of dying on a bare "Repository not found". Git's own error is printed first,
# with any credentials in a URL masked (up to the last `@` before the host, so
# an `@` inside a token is masked too), and the annotation names a missing wiki
# only when git says so: a network or rate-limit failure is not mistaken for
# one. GitHub also answers "Repository not found" to a token that cannot see
# the repository, so that annotation names the token too.
if ! clone_err="$(git clone --quiet --depth 1 "${WIKI_URL}" "${work_dir}/wiki" 2>&1)"; then
  printf '%s\n' "${clone_err}" | sed -E 's#://[^/[:space:]]*@#://***@#g' >&2
  # Git says it two ways: "remote: Repository not found." and
  # "fatal: repository '<url>' not found"; either one is a missing wiki.
  if grep -qiE "repository( '[^']*')? not found" <<<"${clone_err}"; then
    echo "::error title=Wiki not initialised::Create one page in the Wiki tab, then re-run. GitHub does not create <repo>.wiki.git until a page exists. Or the token cannot see the repository."
  else
    echo "::error title=Wiki clone failed::Read git's error in the log above: most likely an auth, network or rate-limit failure."
  fi
  cat >&2 <<'HINT'
wiki-sync: cannot reach the wiki repository (git's error above).

When it reads "Repository not found": enabling Wikis in Settings is not
enough. GitHub creates <repo>.wiki.git only once the first page is saved
through the wiki UI, and a push cannot create it.

One-time fix:
  1. Open the repository's Wiki tab and create a page with any content.
  2. Re-run the wiki workflow. It overwrites that page from wiki/.

If the wiki already has pages, this is a permissions problem instead: the job
needs `permissions: contents: write`, and Wikis must still be enabled.
HINT
  exit 1
fi

# wiki/ as committed at HEAD: gitignored files are not in the tree, so they
# cannot be copied.
mkdir -p "${work_dir}/source"
git -C "${repo_root}" archive --format=tar HEAD wiki | tar -x -C "${work_dir}/source"

cd "${work_dir}/wiki"
branch="$(git symbolic-ref --quiet --short HEAD)"

# Replace the tracked content wholesale rather than merging: the mirror must be
# able to express a deletion, and .git is the only thing worth preserving.
find . -mindepth 1 -maxdepth 1 -not -name '.git' -exec rm -rf {} +
cp -R "${source_dir}/." .

git add --all

if git diff --cached --quiet; then
  echo "wiki-sync: the published wiki already matches wiki/; nothing to do"
  exit 0
fi

short_sha="${GITHUB_SHA:-$(git -C "${repo_root}" rev-parse --short HEAD)}"
git commit --quiet --no-verify \
  --message "docs(wiki): sync from ${short_sha:0:12}" \
  --message "Generated from wiki/ by scripts/wiki-sync.sh. Do not edit pages in the GitHub wiki UI."

git push --quiet origin "HEAD:${branch}"
echo "wiki-sync: published $(find . -name '*.md' -not -path './.git/*' | wc -l | tr -d ' ') page(s)"
