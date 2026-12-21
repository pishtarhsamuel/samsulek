// The stream's first-seen book (PHASE3_DESIGN s.20.11; P44, P74, P91): when the bot first saw each coin in FOMO's
// stream, for the vet's age check (safety/vet.ts FirstSeen, structurally). Pure apart from its injected clock; no
// runtime import (A1). RESTRICTED (A4): app/data-plane.ts and app/engine.ts only; only ingest/notes.ts calls `see`
// (A14).
//
// The book stamps the time itself, from its own clock, the first time it sees a mint; later calls only refresh the
// mint's place in the eviction order. No caller can hand it an earlier time, so the age it gives is never more than
// the time since the bot really first saw the coin (P91). A clock reading that is not a finite number at or after the
// last one is ignored: that mint stays unseen (fail closed). At most 20,000 mints: the least recently seen leaves and
// becomes unseen ('too-young' again). A restart empties it.
import type { MonoClock } from '../core/clock.ts';
import type { Address } from '../core/solana.ts';

export const FIRST_SEEN_RULES = Object.freeze({
  /** About 15 hours at the live rate (a design choice, not measured; s.20.18). */
  maxMints: 20_000,
});

export class FirstSeenBook {
  // The ES private field makes the type nominal (no literal fits it) and is what isBook checks.
  readonly #seen = new Map<Address, number>(); // insertion order = recency order (refreshed on each see)
  readonly #mono: MonoClock;
  #last = Number.NEGATIVE_INFINITY;

  constructor(mono: MonoClock) {
    this.#mono = mono;
    Object.freeze(this); // no member can be replaced on a book (its private fields still move)
  }

  /** Stamps the clock the first time; later calls only refresh recency. */
  see(mint: Address): void {
    const first = this.#seen.get(mint);
    if (first !== undefined) {
      this.#seen.delete(mint);
      this.#seen.set(mint, first);
      return;
    }
    const now = this.#mono.nowMs();
    if (typeof now !== 'number' || !Number.isFinite(now) || now < this.#last) {
      return; // a clock going back, NaN or not a number: unseen (fail closed)
    }
    this.#last = now;
    this.#seen.set(mint, now);
    while (this.#seen.size > FIRST_SEEN_RULES.maxMints) {
      const oldest = this.#seen.keys().next();
      if (oldest.done === true) {
        break;
      }
      this.#seen.delete(oldest.value);
    }
  }

  /** The monotonic time the stream first showed this mint, or null when unseen (or evicted). */
  firstSeenMono(mint: Address): number | null {
    return this.#seen.get(mint) ?? null;
  }

  size(): number {
    return this.#seen.size;
  }

  /**
   * A book this class made: it holds the private field and nothing overrides its members. A literal, a proxy and a
   * subclass (which could answer an earlier time) are none. Never throws: past the field check x is no proxy.
   */
  static isBook(x: unknown): x is FirstSeenBook {
    return typeof x === 'object' && x !== null && #seen in x && Object.getPrototypeOf(x) === FirstSeenBook.prototype;
  }
}
