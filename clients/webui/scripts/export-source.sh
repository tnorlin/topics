#!/usr/bin/env bash
# Exports the complete source of a webui release for publication in the
# public topics repository (vibe-topics #200), and checks it.
#
#   scripts/export-source.sh <git-ref> <empty-dir>   export <git-ref>, then scan
#   scripts/export-source.sh --scan <dir>            only scan <dir>
#
# The export is `git archive` of the ref: tracked files only, with the
# .gitattributes export-ignore paths left out, so no history, build output,
# node_modules or local tooling. The scan fails on anything that must not
# be published: internal hostnames, private addresses, keys, tokens, env,
# npm and key files, and binary files, which it can't look into.
set -euo pipefail

die() { echo "export-source: $*" >&2; exit 1; }

scan() {
  local dir=$1 bad=0
  # Internal hostnames, private addresses and credentials. Matches are
  # printed with their file. Spelled so this file, which is published too,
  # doesn't match itself.
  local hosts='kuber''naut|svc\.cluster\.local|\.svc:[0-9]'
  local ipv4='(^|[^0-9.])(10\.[0-9]{1,3}|192\.168|172\.(1[6-9]|2[0-9]|3[01]))\.[0-9]{1,3}\.[0-9]{1,3}([^0-9.]|$)'
  local creds='-----BEGIN [A-Z ]*PRIVATE[ ]KEY|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{36}|_auth''Token'
  if grep -rnIE -i "$hosts|$ipv4|$creds" "$dir"; then
    echo "export-source: the lines above must not be published" >&2
    bad=1
  fi
  # grep -I skips binary files, so the scan can't see into them: refuse
  # them, except those allowed here by path. Each allowed one must be
  # rebuilt from published source and checked byte for byte elsewhere.
  # - src/dm/wasm/dm_bridge_bg.wasm: the DM bridge, built from wasm/ by
  #   scripts/build-wasm.sh, whose --check CI and publish-source run.
  local allowed='src/dm/wasm/dm_bridge_bg.wasm'
  local binary
  binary=$(comm -23 <(find "$dir" -type f -size +0 | sort) <(grep -rlI '' "$dir" | sort) |
    while IFS= read -r f; do
      case " $allowed " in *" ${f#"$dir"/} "*) ;; *) echo "$f" ;; esac
    done)
  if [ -n "$binary" ]; then
    echo "$binary" >&2
    echo "export-source: the binary files above can't be scanned" >&2
    bad=1
  fi
  local files
  files=$(find "$dir" -type f \( -name '.env' -o -name '.env.*' -o -name '.npmrc' -o -name '*.pem' -o -name '*.key' -o -name '*.p12' -o -name 'id_rsa*' -o -name 'id_ed25519*' \) -print)
  if [ -n "$files" ]; then
    echo "$files" >&2
    echo "export-source: the files above must not be published" >&2
    bad=1
  fi
  for f in LICENSE package.json package-lock.json; do
    [ -f "$dir/$f" ] || { echo "export-source: $f is missing" >&2; bad=1; }
  done
  [ "$bad" -eq 0 ] || exit 1
}

if [ "${1:-}" = "--scan" ]; then
  [ $# -eq 2 ] || die "usage: $0 --scan <dir>"
  scan "$2"
  exit 0
fi

[ $# -eq 2 ] || die "usage: $0 <git-ref> <empty-dir>"
ref=$1 dir=$2
mkdir -p "$dir"
[ -z "$(ls -A "$dir")" ] || die "$dir is not empty"
git archive --format=tar "$ref" | tar -x -C "$dir"
scan "$dir"
echo "export-source: $(find "$dir" -type f | wc -l | tr -d ' ') files from $(git rev-parse --short "$ref^{commit}")"
