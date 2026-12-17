import type { DataEnvelope } from "./types.ts";

interface Entry {
  envelope?: DataEnvelope;
  /** ms epoch after which the next read triggers a load. */
  expires: number;
  inflight?: Promise<DataEnvelope>;
}

/** Entries untouched this long past expiry are dropped (keys can include the date, so they retire). */
const RETIRE_MS = 6 * 60 * 60 * 1000;

/**
 * In-memory cache for widget data with the properties a wall display needs:
 * concurrent readers share one upstream request; once a value exists, readers
 * never wait on a slow upstream (they get the current value while a refresh runs
 * behind them); and a failed refresh keeps the last good value, marked stale,
 * instead of blanking the widget.
 */
export class DataCache {
  #entries = new Map<string, Entry>();
  #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async get(key: string, ttlSeconds: number, load: () => Promise<unknown>): Promise<DataEnvelope> {
    let entry = this.#entries.get(key);
    if (!entry) {
      this.#sweep();
      entry = { expires: 0 };
      this.#entries.set(key, entry);
    }
    if (entry.envelope && this.#now() < entry.expires) return entry.envelope;

    const current = entry;
    current.inflight ??= (async () => {
      try {
        const data = await load();
        current.envelope = { data, fetchedAt: new Date(this.#now()).toISOString(), stale: false };
        current.expires = this.#now() + ttlSeconds * 1000;
        return current.envelope;
      } catch (err) {
        if (!current.envelope) {
          this.#entries.delete(key);
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        // Retry sooner than a full TTL, but not on every request.
        current.expires = this.#now() + Math.min(ttlSeconds, 60) * 1000;
        current.envelope = { ...current.envelope, stale: true, error: message };
        return current.envelope;
      } finally {
        current.inflight = undefined;
      }
    })();

    if (!current.envelope) return current.inflight;
    // Have a value: answer with it now and let the refresh finish in the background.
    current.inflight.catch(() => {});
    return current.envelope;
  }

  /** Resolves when the refresh in flight for `key`, if any, has settled. For tests. */
  async settled(key: string): Promise<void> {
    await this.#entries.get(key)?.inflight?.catch(() => {});
  }

  #sweep(): void {
    const cutoff = this.#now() - RETIRE_MS;
    for (const [key, entry] of this.#entries) {
      if (!entry.inflight && entry.expires < cutoff) this.#entries.delete(key);
    }
  }
}
