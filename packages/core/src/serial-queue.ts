// Run async work one at a time per key, in call order, within this process. A rejected
// task does not stop the ones after it. The queue for a key is dropped once it drains.
const queues = new Map<string, Promise<unknown>>()

export function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const settled = next.then(
    () => undefined,
    () => undefined,
  )
  queues.set(key, settled)
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key)
  })
  return next
}
