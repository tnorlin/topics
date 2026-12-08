#!/usr/bin/env bash
# Builds the DM bridge (wasm/, libsignal compiled to WebAssembly; vibe-topics
# #155) into src/dm/wasm/, reproducibly: the same source gives the same
# bytes on any machine and in any directory, so the published source
# rebuilds exactly the module the webui ships and pins (vibe-topics #200).
#
#   scripts/build-wasm.sh          build into src/dm/wasm/
#   scripts/build-wasm.sh --check  build into a temporary directory and
#                                  require it to equal src/dm/wasm/
#
# Needs rustup (wasm/rust-toolchain.toml pins the toolchain and target),
# wasm-bindgen-cli at exactly WASM_BINDGEN_VERSION:
#   cargo install --locked wasm-bindgen-cli --version 0.2.126
# and protoc at exactly PROTOC_VERSION, from $PROTOC or the PATH: libsignal
# and its post-quantum ratchet (spqr) generate their protobuf code at build
# time with it. scripts/setup-rust.sh installs all three.
#
# What makes it reproducible:
# - libsignal is a git dependency pinned by tag and by Cargo.lock (seeded
#   from libsignal v0.108.7's own lockfile), so Cargo's crate hashes don't
#   depend on where the source sits;
# - --remap-path-prefix turns the build and Cargo directories into fixed
#   names, so no local path ends up in the module;
# - wasm-bindgen drops the name and producers sections.
set -euo pipefail

WASM_BINDGEN_VERSION=0.2.126
PROTOC_VERSION=3.21.12

die() { echo "build-wasm: $*" >&2; exit 1; }

root=$(cd "$(dirname "$0")/.." && pwd)
crate="$root/wasm"
committed="$root/src/dm/wasm"
check=false
[ "${1:-}" = "--check" ] && check=true

command -v rustup >/dev/null || die "rustup is required (wasm/rust-toolchain.toml pins the toolchain)"
got=$(wasm-bindgen --version 2>/dev/null | awk '{print $2}') || true
[ "$got" = "$WASM_BINDGEN_VERSION" ] ||
  die "wasm-bindgen-cli ${got:-is missing}, want $WASM_BINDGEN_VERSION: cargo install --locked wasm-bindgen-cli --version $WASM_BINDGEN_VERSION"

protoc=${PROTOC:-$(command -v protoc || true)}
got=$("${protoc:-protoc}" --version 2>/dev/null | awk '{print $2}') || true
[ "$got" = "$PROTOC_VERSION" ] ||
  die "protoc ${got:-is missing}, want $PROTOC_VERSION (set PROTOC, or run scripts/setup-rust.sh)"
export PROTOC=$protoc

cargo_home=${CARGO_HOME:-$HOME/.cargo}
export RUSTFLAGS="--cfg getrandom_backend=\"wasm_js\" --remap-path-prefix=$crate=/build --remap-path-prefix=$cargo_home=/cargo"
(cd "$crate" && cargo build --locked --release --target wasm32-unknown-unknown)

out=$committed
if $check; then
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
fi
rm -rf "$out.tmp"
wasm-bindgen --target web --remove-name-section --remove-producers-section \
  --out-dir "$out.tmp" --out-name dm_bridge \
  "$crate/target/wasm32-unknown-unknown/release/dm_bridge.wasm"
mkdir -p "$out"
find "$out" -mindepth 1 -maxdepth 1 -name 'dm_bridge*' -exec rm -f {} +
mv "$out.tmp"/* "$out"/ && rmdir "$out.tmp"

if $check; then
  if ! diff -r "$committed" "$out" >/dev/null; then
    diff -r "$committed" "$out" | head -5 >&2
    die "src/dm/wasm/ doesn't match the source: run scripts/build-wasm.sh and commit the result"
  fi
  echo "build-wasm: src/dm/wasm/ matches the source"
else
  echo "build-wasm: built src/dm/wasm/ ($(wc -c < "$committed/dm_bridge_bg.wasm") bytes)"
fi
