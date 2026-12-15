#!/bin/sh
# Build the single binary dist/abx, atomically: compile to a temporary file,
# then rename it over the old one, so running daemons, shims and `abx web`
# keep their old binary until they restart (no "text file busy").
#
#   scripts/build-dist.sh            build now
#   scripts/build-dist.sh <base>     build only if what goes into the binary
#                                    changed between <base> and HEAD (git hooks)
#
# Prints one line. Exit status is the build's; the git hooks ignore it.
set -u
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel) || exit 1
cd "$root" || exit 1

# what the binary is made of: the sources, the embedded user guide, dependencies
inputs="src docs/user-guide.md package.json bun.lock tsconfig.json"

if [ $# -gt 0 ] && [ -n "$1" ]; then
  if git rev-parse -q --verify "$1^{commit}" >/dev/null && git diff --quiet "$1" HEAD -- $inputs; then
    echo "abx: dist/abx is up to date (no source change)"
    exit 0
  fi
fi

bun=$(command -v bun || echo "$HOME/.bun/bin/bun")
[ -x "$bun" ] || { echo "abx: bun not found, dist/abx not rebuilt" >&2; exit 1; }

mkdir -p dist
tmp="dist/abx.new.$$"
if out=$("$bun" build --compile src/cli.ts --outfile "$tmp" 2>&1); then
  mv -f "$tmp" dist/abx
  echo "abx: rebuilt dist/abx at $(git rev-parse --short HEAD) (restart \`abx web\` and the daemon to use it)"
else
  rm -f "$tmp"
  echo "abx: build FAILED, dist/abx unchanged:" >&2
  echo "$out" | tail -20 >&2
  exit 1
fi
