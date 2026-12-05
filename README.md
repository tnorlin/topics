# Topics

Topics is a messaging and interaction platform built around topics. You
subscribe to topics, rank them, and read the posts from the ones you
follow. You can connect with people and send them end-to-end encrypted
direct messages.

Accounts and posts live in a personal data server (PDS) modelled on the
[AT Protocol](https://atproto.com/): each user's public posts form a
repository of signed records.

This repository is the project's public home.

## What's here

| Path | Contents | License |
|---|---|---|
| [`clients/webui/`](clients/webui/) | The complete source of each deployed release of the web client | AGPL-3.0-or-later |
| everything else | Project documentation | Apache-2.0 |

Every deployed release of the web client is published to `clients/webui/`
before it goes live, as one commit tagged `webui-v<version>`. The client
bundles [libsignal](https://github.com/signalapp/libsignal) for end-to-end
encrypted direct messages.

**Planned:**
- an architecture overview;
- a deployment guide;
- a shared Kustomize base for running your own instance.

## Licenses

- **Default:** this repository is licensed under the Apache License 2.0
  ([`LICENSE`](LICENSE)).
- **Exception:** [`clients/webui/`](clients/webui/) is licensed under the
  GNU Affero General Public License, version 3 or later
  ([`clients/webui/LICENSE`](clients/webui/LICENSE)). The web client
  bundles libsignal, which is AGPL-3.0, so the client as distributed is
  AGPL, and its complete corresponding source is published here.

The server components (the PDS, the topic service and the web frontend's
backend) are separate programs that don't include libsignal. They aren't
in this repository.

## Security

To report a vulnerability, see [`SECURITY.md`](SECURITY.md). Please don't
open a public issue for it.

For what the infrastructure of a hosted instance can and cannot see —
including what end-to-end encrypted direct messages protect — see
[`TRUST.md`](TRUST.md).
