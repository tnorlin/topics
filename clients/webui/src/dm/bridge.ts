// Loads the DM bridge (libsignal in WebAssembly, wasm/) on first use, so it
// costs nothing on pages without DMs. The module is fetched with its
// sha384 pinned (WASM_SRI): the browser refuses any other bytes, and the
// response goes to WebAssembly.instantiateStreaming (design §6, R1 N4).
import wasmUrl from './wasm/dm_bridge_bg.wasm?url'
import { WASM_SRI } from './config'

export type Bridge = typeof import('./wasm/dm_bridge.js')

let loading: Promise<Bridge> | null = null

export function loadBridge(): Promise<Bridge> {
  loading ??= (async () => {
    const mod = await import('./wasm/dm_bridge.js')
    await mod.default({ module_or_path: fetch(wasmUrl, { integrity: WASM_SRI }) })
    return mod
  })().catch((e: unknown) => {
    loading = null // a failed load (offline, a swapped module) can be retried
    throw e
  })
  return loading
}
