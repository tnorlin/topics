/// <reference types="vitest/config" />
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The release version, from package.json: a release tag vX.Y.Z must equal
// it (publish-source.yaml), and the About / Source link points at the
// published source of exactly this version (vibe-topics #200).
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }

export default defineConfig({
  plugins: [react()],
  define: {
    __WEBUI_VERSION__: JSON.stringify(version),
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8080',
      '/xrpc': 'http://localhost:8080',
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.mjs'],
    // Load styles.css for real (vitest stubs CSS by default, ?raw included),
    // so styles.test.ts can pin layout rules (vibe-topics #74).
    css: { include: [/styles\.css/] },
  },
})
