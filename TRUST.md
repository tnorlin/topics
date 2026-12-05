# Trust model

This page explains what the operators and infrastructure of a Topics
instance can and cannot see. It applies to **topicsapp.eu**, the public
proof-of-concept instance. The short version is also shown on the login,
registration and password-change pages of instances that set a notice.

## The edge: Cloudflare terminates TLS

topicsapp.eu is served through Cloudflare. Cloudflare ends the TLS
connection at its edge and serves the web client's JavaScript, then opens a
new TLS connection to the origin cluster. That means **Cloudflare can read
everything you send and everything the server sends back**, including:

- your password at login, registration or password change (the change form
  sends both the old and the new password);
- your session cookies and access tokens;
- the content of every page and API call that is not end-to-end encrypted.

Use a password you don't use anywhere else. When passkeys ship, sign in
with a passkey instead: a passkey signature sends no reusable secret, so
there is no password for the edge to read, and it resists phishing.

## The operator

The instance operator runs the cluster and can read the origin traffic
behind Cloudflare: the same data Cloudflare sees, plus the databases. The
operator also serves the web client's JavaScript, so they can read
end-to-end encrypted direct messages too by shipping a changed bundle —
see the DM section below. With the JavaScript unchanged, they can see DM
metadata but not DM content.

## What changes when TLS ends inside the cluster

When the instance moves TLS termination inside the cluster (no proxy in
front), **Cloudflare stops seeing any traffic at all**; the operator still
sees sessions and all non-E2EE content, because the cluster is theirs.
End-to-end encrypted DMs are protected against an edge that only *reads*
traffic in both deployments — but not against a changed web bundle, which
the operator can also serve (see below).

## End-to-end encrypted direct messages

Direct messages between connected users are encrypted on the sender's
device and decrypted on the recipient's device (the web client bundles
[libsignal](https://github.com/signalapp/libsignal)). For DMs specifically:

- **Content** is hidden from an edge that only reads traffic: the server
  stores and relays only ciphertext. It is **not** hidden from whoever can
  change the JavaScript the client runs — see the next bullet.
- **Metadata is not hidden**: who messages whom, when, how often, the
  approximate size of each message, and IP addresses are visible to the
  edge, the operator and the PDS. The edge can also pair a sender with a
  recipient by timing — a `send` followed by a held `listInbox` returning;
  the 0–2 s jitter only blurs a single message.
- **The web client trusts whoever delivers its JavaScript** — and that
  includes Cloudflare *and the operator*. A changed bundle could leak keys
  or plaintext, and a proxy could swap a recipient's public keys. So DM
  encryption holds against an edge or operator that only *reads* traffic,
  but not against one that *changes* it. Native or CLI clients would not be
  affected, because their code does not come through the edge (none exist
  yet). Comparing safety numbers out of band detects a swapped key — but
  only a key swapped by a proxy that left the JavaScript alone; a modified
  bundle could also display a fake safety number. Mitigation: every deployed
  web client release is published in `clients/webui/` of this repository and
  is byte-identical to a build of that source, so anyone can check what is
  actually being served (vibe-topics #200) — though that proves only what was
  served to the person checking; a changed bundle served only to you would
  not show up in someone else's check.

Two account-level risks are worth stating plainly:

- **Identity reset from a stolen session**: once none of your devices has
  been seen for 7 days, someone holding a stolen session can reset your DM
  identity. Your peers then see "safety number changed", and sending is
  blocked until they accept the new key — a takeover via this path fails
  loudly.
- **Device linking via QR**: if someone has stolen your session *and* sees a
  linking QR code within its 5 minutes, they can link their own device and
  get your messaging identity: they can then read and send new DMs as you,
  but not your history, which stays sealed under the recovery key. Your
  other devices flag the newly added device; peers see no safety-number
  change in this case. Only show the QR to the device you are linking.

## Reporting

To report a vulnerability, see [`SECURITY.md`](SECURITY.md). Please don't
open a public issue for it.
