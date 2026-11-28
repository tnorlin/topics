// Runs the registration proof of work off the main thread, so the form
// stays responsive while it searches (vibe-topics #72).
import { type CaptchaChallenge, solve } from './pow'

self.addEventListener('message', (e: MessageEvent<CaptchaChallenge>) => {
  self.postMessage(solve(e.data))
})
