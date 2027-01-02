import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/voice-spike',
  fullyParallel: false,
  workers: 1,
  timeout: 30000,
  reporter: 'line',
  outputDir: './node_modules/.cache/voice-spike-test-results',
  use: {
    headless: true,
    launchOptions: {
      args: ['--autoplay-policy=no-user-gesture-required'],
    },
  },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1 --port 5173 --strictPort',
    url: 'http://127.0.0.1:5173/voice-spike.html',
    reuseExistingServer: false,
    timeout: 15000,
  },
})
