// Where the source of this webui release is published (vibe-topics #200).
// The webui bundles libsignal (AGPL-3.0), so every user, signed in or
// not, gets a link to the complete source of the version they run. Each
// deployed release is published to the public topics repository under
// clients/webui/, tagged webui-v<version>, before it is deployed.
export const WEBUI_VERSION: string = __WEBUI_VERSION__

export const SOURCE_URL = `https://github.com/tnorlin/topics/tree/webui-v${WEBUI_VERSION}/clients/webui`
