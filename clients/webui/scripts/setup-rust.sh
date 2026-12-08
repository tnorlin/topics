#!/usr/bin/env bash
# Installs what scripts/build-wasm.sh needs, where it's missing: rustup
# (a pinned version, checked against a committed SHA-256), the toolchain and target that
# wasm/rust-toolchain.toml pins, wasm-bindgen-cli at the version
# build-wasm.sh pins, and protoc 21.12 (libprotoc 3.21.12). For CI; locally,
# the same steps by hand work too.
#
# protoc's releases publish no checksums: PROTOC_SHA256 is the official
# protoc-21.12-linux-x86_64.zip as downloaded on 2026-11-28 (vibe-topics
# #155). It's installed only where no protoc 3.21.12 is on the PATH; the
# Debian and Ubuntu 24.04 package (protobuf-compiler) is that version too.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
[ -n "${GITHUB_PATH:-}" ] && echo "${CARGO_HOME:-$HOME/.cargo}/bin" >> "$GITHUB_PATH"

# rustup itself is pinned: version and SHA-256 are committed here, not
# read from the server that serves the binary (#75 R1 S3). The hash
# matched the archive's own .sha256 on 2026-11-28.
RUSTUP_VERSION=1.29.3
RUSTUP_SHA256=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55
if ! command -v rustup >/dev/null; then
  tmp=$(mktemp -d)
  curl -sSfL --retry 3 -o "$tmp/rustup-init" \
    "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/x86_64-unknown-linux-gnu/rustup-init"
  (cd "$tmp" && echo "$RUSTUP_SHA256  rustup-init" | sha256sum -c -)
  chmod +x "$tmp/rustup-init"
  "$tmp/rustup-init" -y -q --no-modify-path --profile minimal --default-toolchain none
  rm -rf "$tmp"
fi

channel=$(sed -n 's/^channel = "\(.*\)"$/\1/p' "$root/wasm/rust-toolchain.toml")
[ -n "$channel" ] || { echo "setup-rust: no channel in wasm/rust-toolchain.toml" >&2; exit 1; }
rustup toolchain install "$channel" --profile minimal --target wasm32-unknown-unknown

PROTOC_ZIP=https://github.com/protocolbuffers/protobuf/releases/download/v21.12/protoc-21.12-linux-x86_64.zip
PROTOC_SHA256=3a4c1e5f2516c639d3079b1586e703fc7bcfa2136d58bda24d1d54f949c315e8
want_protoc=$(sed -n 's/^PROTOC_VERSION=//p' "$root/scripts/build-wasm.sh")
if [ "$(protoc --version 2>/dev/null | awk '{print $2}')" != "$want_protoc" ]; then
  dir="${CARGO_HOME:-$HOME/.cargo}/protoc-21.12"
  if [ ! -x "$dir/bin/protoc" ]; then
    tmp=$(mktemp -d)
    curl -sSfL --retry 3 -o "$tmp/protoc.zip" "$PROTOC_ZIP"
    (cd "$tmp" && echo "$PROTOC_SHA256  protoc.zip" | sha256sum -c -)
    mkdir -p "$dir"
    if command -v unzip >/dev/null; then
      unzip -q "$tmp/protoc.zip" -d "$dir"
    else
      python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$tmp/protoc.zip" "$dir"
    fi
    chmod +x "$dir/bin/protoc"
    rm -rf "$tmp"
  fi
  export PROTOC="$dir/bin/protoc"
  [ -n "${GITHUB_ENV:-}" ] && echo "PROTOC=$PROTOC" >> "$GITHUB_ENV"
fi
"${PROTOC:-protoc}" --version

want=$(sed -n 's/^WASM_BINDGEN_VERSION=//p' "$root/scripts/build-wasm.sh")
got=$(wasm-bindgen --version 2>/dev/null | awk '{print $2}') || true
if [ "$got" != "$want" ]; then
  cargo +"$channel" install --locked --force wasm-bindgen-cli --version "$want"
fi
wasm-bindgen --version
