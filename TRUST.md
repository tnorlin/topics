# Trust model

This page explains what the operators and infrastructure of a Topics
instance can and cannot see. It applies to **topicsapp.eu**, the public
proof-of-concept instance. The short version is also shown on the login and
registration pages of instances that set a notice.

## The edge: Cloudflare terminates TLS

topicsapp.eu is served through Cloudflare. Cloudflare ends the TLS
connection at its edge and serves the web client's JavaScript, then opens a
new TLS connection to the origin cluster. That means **Cloudflare can read
everything you send and everything the server sends back**, including:

- your password at login or registration;
- your session cookies and access tokens;
- the content of every page and API call that is not end-to-end encrypted.

Use a password you don't use anywhere else. When passkeys ship, sign in
with a passkey instead: a passkey signature sends no reusable secret, so
there is no password for the edge to read (and phishing-resistant).

## The operator

The instance operator runs the cluster and can read the origin traffic
behind Cloudflare: the same data Cloudflare sees, plus the databases. The
operator cannot read end-to-end encrypted direct messages (below), but can
see their metadata.

## What changes when TLS ends inside the cluster

When the instance moves TLS termination inside the cluster (no proxy in
front), the edge and the operator stop seeing plaintext traffic: only
endpoints they operate can read it. Sessions and content would still be
visible to whoever runs the cluster. End-to-end encrypted DMs are protected
in both deployments.

## End-to-end encrypted direct messages

Direct messages between connected users are encrypted on the sender's
device and decrypted on the recipient's device (the web client bundles
[libsignal](https://github.com/signalapp/libsignal)). For DMs specifically:

- **Content** is hidden from Cloudflare and from the operator: the server
  stores and relays only ciphertext.
- **Metadata is not hidden**: who messages whom, when, how often, and IP
  addresses are visible to the edge and the operator.
- **The web client trusts whoever delivers its JavaScript** — and that
  includes Cloudflare. A changed bundle could leak keys or plaintext, and a
  proxy could swap a recipient's public keys. So DM encryption holds against
  an edge that only *reads* traffic, but not against one that *changes* it.
  Native or CLI clients are not affected, because their code does not come
  through the edge. Comparing safety numbers out of band detects a swapped
  key.

## Reporting

To report a vulnerability, see [`SECURITY.md`](SECURITY.md). Please don't
open a public issue for it.
