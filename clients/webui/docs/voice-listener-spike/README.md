# Voice listener browser spike

**Tracker**: [vibe-topics#250](https://github.com/tnorlin/vibe-topics/issues/250)

**Status**: Isolated development spike complete; not a production player or codec selection.

## Scope

This harness proves the candidate six-byte sequence/timestamp wire format,
WebSocket subprotocol selection, native WebCodecs and WASM Opus decoding,
gap/reset handling, and Web Audio rendering. It is not imported by the React
entry point and is not a Vite production build input. `voice-spike.html` is a
standalone development page served directly by Vite.

- `src/voice-spike/wire.ts`: big-endian parser, serial wrap arithmetic, and
  extended timestamp tracking.
- `src/voice-spike/decoders.ts`: native `AudioDecoder` and main-thread
  `opus-decoder` adapters with planar float PCM output.
- `src/voice-spike/harness.ts`: ordered WebSocket receive, discontinuity
  detection, decoder reset, and aggregate-only results.
- `src/voice-spike/playback.ts`: timestamp-preserving offline render and a
  real-time `AudioContext`/`AnalyserNode` proof using temporary
  `AudioBufferSourceNode` scheduling.
- `tests/voice-spike/listener.spec.ts`: eight loopback-only Playwright cases.
- `results.json`: sanitized aggregate output from the final eight-case run.

`opus-decoder` 0.7.12 (MIT) and `@playwright/test` 1.66.1 (Apache-2.0) are
development-only dependencies. The decoder package reports an 85.5 KiB
minified bundle, but that bundle is absent from the production app because the
harness is not imported. Production CSP, worker, bundle, and scheduling design
remain open.

## Run

Install the lockfile dependencies and the headless browser. A development
machine also needs Chromium's normal shared libraries.

```sh
npm ci
npx playwright install --only-shell chromium
TOPICS_VOICE_REPO=/absolute/path/to/topics-voice npm run test:voice-spike
```

`TOPICS_VOICE_REPO` is read-only to the test, which builds
`cmd/listener-spike` into a temporary directory. Each case starts an explicit
IPv4-loopback server and an explicit loopback Vite server. The test generates
a random credential inside Chromium, passes it to the child process without
putting it in Playwright call arguments, and never writes it to results.

To save sanitized aggregate results:

```sh
TOPICS_VOICE_REPO=/absolute/path/to/topics-voice \
VOICE_SPIKE_RESULTS=docs/voice-listener-spike/results.json \
  npm run test:voice-spike
```

For a manual run, start `topics-voice/cmd/listener-spike` with an explicit
backend, Opus candidate, loopback listen address, exact loopback origin, and a
random spike-only credential as described in its package README. Then run:

```sh
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Open [the isolated harness](http://127.0.0.1:5173/voice-spike.html), enter the
loopback WebSocket URL and the same random credential, and choose a decoder.
The password field is cleared when the run starts and again when it finishes.
Never reuse a production media token.

## Recorded result

Chromium headless shell 161.0.8219.4 passed both WebSocket backends
(coder/websocket and gorilla/websocket), both Opus payload sources (Pion and
Darui), and both decoder paths (native WebCodecs and WASM): eight runs total.
Each run intentionally omitted one of 25 source frames.

Every run reported:

- 24/24 wire frames decoded, one detected gap, one decoder reset, and zero
  decode errors;
- 46,080 nonzero PCM samples and clean close status 1000;
- a 24,000-frame/0.5-second offline render, preserving the omitted source
  interval instead of collapsing it;
- a real-time `AudioContext` in `running` state with nonzero analyser energy.

| Opus source | Decoder | Offline energy |
| --- | --- | ---: |
| Pion | Native | 221.917838 |
| Pion | WASM | 221.898651 |
| Darui | Native | 821.030635 |
| Darui | WASM | 821.107806 |

Energy proves only nonzero output and must not rank candidates. The headless
browser was muted; no human listening or audio-quality assessment occurred.
See [results.json](results.json) for per-run values and the companion
`topics-voice/docs/listener-wire-spike-results.md` for Go matrix and benchmark
results.

## Verification and limits

The final clean-lockfile run passed 59 Vitest files/736 tests, typecheck,
production build, and the high/critical audit gate. Lint reported only two
pre-existing warnings in `App.tsx` and `ModerationSection.tsx`. Three moderate
npm advisories were identical on the base lockfile. The production bundle did
not contain the spike protocol or `voice-spike.html`. All eight Playwright
cases passed.

The real-time render starts after the socket closes; fully concurrent
receive/decode/play is not proven. This spike does not establish production
latency or jitter buffering, network impairment behavior, variable-duration
handling, cross-browser support, AudioWorklet or Web Worker behavior, CSP
compatibility, duplicate-DID policy,
silence/concealment quality, bounded revocation, or pod capacity. Only
nominal 20 ms loopback traffic and one intentional gap were tested. Native
WebCodecs was tested only in Chromium 161; other targets need explicit tests
or the WASM fallback. The separate 20-room capacity stage was not run.
Production listener admission also remains blocked by vibe-topics #248, with
#247 independently required for production.
