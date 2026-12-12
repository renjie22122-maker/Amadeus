/**
 * Serialize reads that update the same state. A change arriving during a read
 * schedules one trailing read, shared by everyone waiting on that change.
 */
export function createRefreshQueue<K, V>(read: (key: K) => Promise<V>) {
  let tail = Promise.resolve();
  const waiting = new Map<K, Promise<V>>();
  return (key: K) => {
    const existing = waiting.get(key);
    if (existing) return existing;
    const request = tail.then(() => {
      waiting.delete(key);
      return read(key);
    });
    waiting.set(key, request);
    tail = request.then(
      () => undefined,
      () => undefined,
    );
    return request;
  };
}
