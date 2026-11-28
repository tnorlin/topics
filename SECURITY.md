# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately, through GitHub's
[**Report a vulnerability**](https://github.com/tnorlin/topics/security/advisories/new)
form (on the repository's Security tab). Don't open a public issue,
discussion or pull request for a vulnerability.

Please include:

- what is affected: the web client source in this repository, or the
  running service;
- the steps to reproduce it, and what an attacker gains;
- any proof of concept, logs or screenshots.

We'll reply on the advisory, and we'll credit you when the fix is
published unless you'd rather stay anonymous.

## Scope

**In scope:**
- **The web client:** the source published in
  [`clients/webui/`](clients/webui/), including the end-to-end
  encrypted direct messages.
- **The service it talks to:** accounts and sessions, posts, topics,
  connections, and direct messages.

**Out of scope:**
- **Third-party software,** such as libsignal itself, React or the
  browser. Please report those to their own projects.
- **Volumetric denial of service,** and findings that need a compromised
  device or browser.

**End-to-end encrypted messages:** the server must never be able to read
them, or learn more about who talks to whom than its design admits. We
especially want to hear about anything that breaks either.
