// What this webui release trusts for end-to-end encrypted DMs (vibe-topics
// #155). Both ship in the published source of every release (#200).

// The production trust root's public key (0x05 ‖ key, base64): the offline
// key that signs the PDS's server certificates. A sender certificate that
// doesn't chain to it is refused. It changes only with a client release.
export const TRUST_ROOT = 'BYStPnKs4QWUVOymqqjrzOSDT6yT6vBZlna/wjbYQ4B5'

// The DM bridge module's sha384 (design §6, R1 N4): the browser refuses a
// module with any other hash. scripts/build-wasm.sh changes it; the test
// in bridge.test.ts fails until this is updated to match.
export const WASM_SRI = 'sha384-x5gA/DF7JRFz7VXLspBt+dfIHPIBG49xAFB7EQ7/XO+fGKHDsvkQ4D7Cb2Kx31mO'
