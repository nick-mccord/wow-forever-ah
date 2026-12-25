// Request pacing shared by every script that calls the Battle.net API.

/** Returns a function that resolves once the caller may make its next request. Calls are spaced at least
 *  `gapMs` apart, also across concurrent workers: each call reserves the next free slot before it sleeps. */
export function makeThrottle(gapMs: number): () => Promise<void> {
  let nextSlot = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + gapMs;
    if (at > now) await Bun.sleep(at - now);
  };
}
