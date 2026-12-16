#!/bin/sh
# Build the single binary dist/abx from the last commit (HEAD), atomically:
# export HEAD to a scratch folder, compile there to a temporary file, then
# rename it over the old one, so running daemons, shims and `abx web` keep
# their old binary until they restart (no "text file busy").
#
# A commit is a deployment: uncommitted edits never reach dist/abx (what
# ~/.local/bin/abx runs) unless asked for with --working-tree.
#
#   scripts/build-dist.sh                  build HEAD now
#   scripts/build-dist.sh <base>           build HEAD only if what goes into the
#                                          binary changed between <base> and HEAD
#                                          (git hooks)
#   scripts/build-dist.sh --working-tree   build the files as they are on disk,
#                                          uncommitted edits included (trying out
#                                          work in progress; the next commit that
#                                          changes the sources puts HEAD back)
#
# ABX_BUILD_OUT writes the binary somewhere else than dist/abx (checks).
# Prints one line. Exit status is the build's; the git hooks ignore it.
set -u
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel) || exit 1
cd "$root" || exit 1

# what the binary is made of: the sources, the embedded user guide, dependencies
inputs="src docs/user-guide.md package.json bun.lock tsconfig.json"

mode=head
case "${1:-}" in
  --working-tree) mode=worktree ;;
  "") ;;
  *)
    if git rev-parse -q --verify "$1^{commit}" >/dev/null && git diff --quiet "$1" HEAD -- $inputs; then
      echo "abx: dist/abx is up to date (no source change)"
      exit 0
    fi ;;
esac

bun=$(command -v bun || echo "$HOME/.bun/bin/bun")
[ -x "$bun" ] || { echo "abx: bun not found, dist/abx not rebuilt" >&2; exit 1; }

out_file=${ABX_BUILD_OUT:-$root/dist/abx}
mkdir -p "$(dirname "$out_file")"
tmp="$out_file.new.$$"
src="$root"
scratch=""
cleanup() { rm -f "$tmp"; [ -n "$scratch" ] && rm -rf "$scratch"; }
trap cleanup EXIT

fail() {
  echo "abx: build FAILED, dist/abx unchanged:" >&2
  echo "$1" | tail -20 >&2
  exit 1
}

if [ "$mode" = head ]; then
  rev=$(git rev-parse --short HEAD) || exit 1
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/abx-build.XXXXXX") || exit 1
  git archive HEAD | tar -x -C "$scratch" || fail "git archive HEAD failed"
  out=$(cd "$scratch" && "$bun" install --frozen-lockfile 2>&1) || fail "$out"
  src="$scratch"
  what="HEAD $rev"
else
  rev=$(git rev-parse --short HEAD)
  if git diff --quiet HEAD -- $inputs && [ -z "$(git ls-files --others --exclude-standard -- $inputs)" ]; then
    what="working tree (= $rev)"
  else
    what="working tree ($rev + uncommitted edits)"
  fi
fi

out=$(cd "$src" && "$bun" build --compile src/cli.ts --outfile "$tmp" 2>&1) || fail "$out"
mv -f "$tmp" "$out_file"
echo "abx: rebuilt ${ABX_BUILD_OUT:-dist/abx} from $what (running processes keep their build until they restart)"
