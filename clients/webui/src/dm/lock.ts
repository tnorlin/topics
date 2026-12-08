// Serializes the DM operations of one account across the browser's tabs.
// Each operation loads the device, changes it and saves it back, so two
// tabs at once would lose one's ratchet state. The Web Locks API holds one
// lock per name across tabs; where it's missing (old browsers, tests), an
// in-page queue serializes this tab's own calls.
const queues = new Map<string, Promise<unknown>>()

export function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks
  if (locks) return locks.request(name, fn) as Promise<T>
  const prev = queues.get(name) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(fn)
  queues.set(name, next)
  return next
}
