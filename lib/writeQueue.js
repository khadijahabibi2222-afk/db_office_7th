/**
 * writeQueue.js — Non-blocking async write queue
 *
 * How it works:
 *   1. Route handler calls  queue.push(fn)  and responds IMMEDIATELY
 *   2. The queue drains in background — each fn is an async DB operation
 *   3. If the same record is queued multiple times (fast typing), only the
 *      LAST write is executed (de-duplication by key)
 *   4. Errors are logged but never crash the server
 *
 * Usage:
 *   const queue = require('./lib/writeQueue');
 *   queue.push('orphan:abc123', async () => {
 *     await Orphan.updateOne({ id: 'abc123' }, { $set: data }, { upsert: true });
 *   });
 */

class WriteQueue {
  constructor() {
    this._queue  = new Map();   // key → latest async fn
    this._busy   = false;
    this._errors = 0;
  }

  /**
   * Schedule a write.
   * @param {string}   key  De-duplication key (e.g. 'orphan:id123')
   * @param {Function} fn   async () => DB operation
   */
  push(key, fn) {
    this._queue.set(key, fn);   // overwrite if same key pending — only last write matters
    if (!this._busy) this._drain();
  }

  async _drain() {
    if (this._queue.size === 0) { this._busy = false; return; }
    this._busy = true;

    // Grab all pending work in one snapshot
    const batch = new Map(this._queue);
    this._queue.clear();

    // Run all writes concurrently (they are on different documents/keys)
    await Promise.allSettled(
      [...batch.entries()].map(async ([key, fn]) => {
        try {
          await fn();
        } catch (err) {
          this._errors++;
          console.error(`[WriteQueue] Error for key "${key}":`, err.message);
        }
      })
    );

    // Process anything that arrived while we were busy
    setImmediate(() => this._drain());
  }

  status() {
    return { pending: this._queue.size, busy: this._busy, errors: this._errors };
  }
}

// Singleton — shared across all routes
module.exports = new WriteQueue();
