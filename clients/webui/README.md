# Topics web client: published source

This directory holds the complete corresponding source of every deployed
release of the Topics web client. It's licensed under the GNU Affero
General Public License, version 3 or later ([`LICENSE`](LICENSE)).

## Why it's here

The web client bundles [libsignal](https://github.com/signalapp/libsignal),
compiled to WebAssembly, for end-to-end encrypted direct messages.
libsignal is AGPL-3.0, so everyone who uses the client is entitled to its
source. Each release is published here **before** it is deployed, so no
version runs without its source being available.

## How releases appear

- **One snapshot per release:** each deployed release is a single commit
  that replaces this directory with that release's source tree, tagged
  `webui-v<version>`.
- **No development history:** a snapshot carries only the release's own
  source.
- **Finding your version:** the running client's **About / Source** link
  points at the tag of the version you're using.

Nothing has been published yet. The first snapshot is the first release
that bundles libsignal.

## Building a release

From a checkout of a `webui-v<version>` tag:

```
cd clients/webui
npm ci
npm run build
```

The bundle is written to `dist/`.

**The libsignal bridge** is part of the published source:
- its WebAssembly bridge (`wasm-bindgen`);
- the scripts that build it.

The client loads that module with a pinned `sha384` integrity hash, so you
can check that the source here produces the module the deployed client
runs. Build it, hash the `.wasm` file, and compare the result with the
integrity value in the deployed client's JavaScript.

## Licensing of dependencies

The client's dependencies are AGPL-compatible: libsignal (AGPL-3.0), and
React and React DOM (MIT). The client's own source is AGPL-3.0-or-later.
