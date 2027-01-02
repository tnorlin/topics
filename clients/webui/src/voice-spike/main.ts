import { runListenerSpike } from './harness'

const form = document.querySelector<HTMLFormElement>('#spike-form')!
const credentialInput = document.querySelector<HTMLInputElement>('#credential')!
const button = document.querySelector<HTMLButtonElement>('#start')!
const status = document.querySelector<HTMLElement>('#status')!
const output = document.querySelector<HTMLPreElement>('#result')!

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  button.disabled = true
  status.textContent = 'running'
  output.textContent = ''
  const data = new FormData(form)
  const credential = String(data.get('credential') ?? '')
  credentialInput.value = ''
  try {
    const result = await runListenerSpike({
      url: String(data.get('url') ?? ''),
      credential,
      decoder: String(data.get('decoder')) as 'auto' | 'native' | 'wasm',
      expectedFrames: Number(data.get('expectedFrames')),
      realtime: data.get('realtime') === 'on',
    })
    status.textContent = result.decodeErrors === 0 ? 'completed' : 'completed with decode errors'
    output.textContent = JSON.stringify(result, null, 2)
  } catch (error) {
    status.textContent = 'failed'
    output.textContent = error instanceof Error ? error.message : String(error)
  } finally {
    button.disabled = false
    credentialInput.value = ''
  }
})
