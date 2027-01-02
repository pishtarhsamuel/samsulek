// Property tests of the stream group (chain/ws-group.ts; PHASE3_DESIGN s.24.32, step 3k-10), joined to the real note
// reader and its gap ledger (ingest/notes.ts, ingest/gaps.ts) as the data plane joins them: a drain, then the stats, then
// one tick. Written from the design before the code (D14). Synthetic keys, signatures and programs only (D13).
//
// The node, as a model: it writes a note every so often, and sends it to each connection subscribed for its address, up to
// 5 s later. When a connection ends, the notes of its last seconds (up to 5) never arrive; or it falls silent and our own
// watchdog ends it. Connections open late, are refused, get one logs subscription of two, or are recycled by us.
// (1) Random lives, polls of 50 ms to 3 s and looks between them, 1 to 3 feeds: every note that some feed was subscribed
//     for when it was written and that never reached the reader lies inside a gap of the ledger; no note is lost to the
//     group's own numbers (no seq-jump, no new-round, no malformed); `generation` moves exactly as P294 says, by a small
//     model of its own; and it never moves while another feed covered well over 15 s.
// (2) One feed at a time drops, the others up for well over 15 s: not one gap, not one note lost, generation 1.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { createTagger } from '../../../src/app/tags.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamGroup, GROUP_RULES } from '../../../src/chain/ws-group.ts';
import type { SocketHandle, SocketHandlers, StreamClient } from '../../../src/chain/ws.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { slot, type Slot } from '../../../src/core/solana.ts';
import type { GapEvent } from '../../../src/ingest/gaps.ts';
import { createIngest, type Ingest } from '../../../src/ingest/notes.ts';
import { addr, frame, noteLines, otherProgram, synth } from '../../unit/fomo/flow-fixtures.ts';

const T0 = 1_000_000;
const BASE = 385_000_000n;
const slotAt = (m: number): Slot => slot(BASE + BigInt(Math.floor((m - T0) / 400)));
const LOGS = [addr(synth('group-address', 1)), addr(synth('group-address', 2))] as const;
const TAGGER = createTagger(synth('group-tag-key', 1));
/** A transaction of a program the reader does not know: read, counted, and no gap of its own. */
const LINES = JSON.stringify(noteLines([frame(otherProgram(1))]));
/** The longest time between two polls. */
const POLL_MAX = 3_000;

/** One connection, from its opening to its end. */
interface Life {
  /** From the socket to its slot ack, and from there to its logs acks. */
  readonly openMs: number;
  readonly logsMs: number;
  /** 'refused': no slot ack, ever; 'half': the second logs subscription is refused. */
  readonly kind: 'full' | 'half' | 'refused';
  /** From its slot ack to its end. */
  readonly lifeMs: number;
  readonly end: 'closed' | 'silent';
  /** The notes of so long before its end never arrive (when it is closed). */
  readonly lossMs: number;
  /** The part of lossMs each other note is under way. */
  readonly delay: number;
}
interface Sock {
  readonly h: SocketHandlers;
  readonly life: Life;
  /** Nothing leaves it from here: its end, or the start of its silence. */
  endsAt: number;
  terminated: boolean;
  slots: boolean;
  /** The addresses its acks mapped. */
  readonly logs: Set<number>;
  coveredAt: number | null;
}
/** One answer the design allows at a look. */
interface Answer {
  readonly anchor: Sock | null;
  readonly generation: number;
}
interface Written {
  readonly at: number;
  readonly signature: Uint8Array;
}

class Sim {
  now = T0;
  readonly client: StreamClient;
  readonly ingest: Ingest;
  readonly sockets: Sock[] = [];
  /** The notes some connection was subscribed for when they were written. */
  readonly due: Written[] = [];
  readonly gaps: GapEvent[] = [];
  /** Called when a connection has every subscription. */
  onCover: (s: Sock) => void = () => undefined;
  readonly #queue: { readonly at: number; readonly fn: () => void; live: boolean }[] = [];
  #written = 0;
  // P294 by the model: the connections that cover and since which look, and the last look. Two that began at the same look
  // cover equally long, and the design does not say which is the anchor: the model keeps every answer still possible.
  #since = new Map<Sock, number>();
  #lookedAt = T0;
  #may: readonly Answer[] = [{ anchor: null, generation: 1 }];
  #generation = 1;

  constructor(feeds: number, lifeOf: (nth: number) => Life) {
    this.client = createStreamGroup(
      {
        endpoint: PUBLIC_MAINNET,
        logs: LOGS,
        socket: (_url, h) => this.#connect(h, lifeOf(this.sockets.length)),
        timers: { timeoutSignal: () => new AbortController().signal, after: (ms, fn) => this.after(ms, fn) },
        mono: { nowMs: () => this.now },
        jitter: () => 0.5,
        slots: { report: () => undefined },
        budget: { chargeStream: () => false },
        events: { event: () => undefined },
      },
      feeds,
    );
    this.ingest = createIngest({
      tagger: TAGGER,
      firstSeen: { see: () => undefined },
      flow: {
        add: () => assert.fail('no trade was written'),
        leftOut: () => assert.fail('no trade was written'),
        gap: (g) => {
          this.gaps.push(g);
        },
        expire: () => undefined,
      },
    });
  }

  /** In time order; at the same time, in the order asked for. */
  after(ms: number, fn: () => void): () => void {
    const it = { at: this.now + ms, fn, live: true };
    let i = this.#queue.length;
    while (i > 0 && (this.#queue[i - 1] as { at: number }).at > it.at) {
      i -= 1;
    }
    this.#queue.splice(i, 0, it);
    return () => {
      it.live = false;
    };
  }
  run(ms: number): void {
    const end = this.now + ms;
    for (let it = this.#queue[0]; it !== undefined && it.at <= end; it = this.#queue[0]) {
      this.#queue.shift();
      if (it.live) {
        this.now = it.at;
        it.fn();
      }
    }
    this.now = end;
  }

  #connect(h: SocketHandlers, life: Life): SocketHandle {
    const s: Sock = { h, life, endsAt: Number.POSITIVE_INFINITY, terminated: false, slots: false, logs: new Set(), coveredAt: null };
    this.sockets.push(s);
    this.after(life.openMs, () => {
      if (s.terminated) {
        return;
      }
      if (life.kind === 'refused') {
        s.h.closed();
        return;
      }
      s.h.open();
      s.h.message('{"jsonrpc":"2.0","result":7,"id":1}');
      s.slots = true;
      this.endAt(s, this.now + life.lifeMs);
      this.#slots(s);
      this.after(life.logsMs, () => {
        this.#subscribed(s, 0);
        if (life.kind === 'half') {
          s.h.message('{"jsonrpc":"2.0","error":{"code":-32603,"message":"Subscription refused"},"id":3}');
        } else {
          this.#subscribed(s, 1);
        }
        if (s.logs.size === LOGS.length) {
          s.coveredAt = this.now;
          this.onCover(s);
        }
      });
    });
    return {
      send: () => true,
      terminate: () => {
        s.terminated = true;
      },
    };
  }
  /** The node ends it then. */
  endAt(s: Sock, at: number): void {
    if (at === Number.POSITIVE_INFINITY) {
      return;
    }
    s.endsAt = at;
    this.after(at - this.now, () => {
      if (s.life.end === 'closed') {
        s.h.closed();
      }
    });
  }
  #open(s: Sock): boolean {
    return !s.terminated && this.now <= s.endsAt;
  }
  #subscribed(s: Sock, index: number): void {
    if (this.#open(s)) {
      s.h.message(`{"jsonrpc":"2.0","result":${70 + index},"id":${2 + index}}`);
      s.logs.add(index);
    }
  }
  #slots(s: Sock): void {
    if (this.#open(s)) {
      const at = slotAt(this.now);
      s.h.message(`{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${at - 1n},"root":${at - 32n},"slot":${at}},"subscription":7}}`);
      this.after(1_000, () => this.#slots(s));
    }
  }

  /** The node writes one transaction of the address `index` now. */
  write(index: number): void {
    this.#written += 1;
    const signature = new Uint8Array(64).fill(3);
    new DataView(signature.buffer).setUint32(60, this.#written);
    // what our side believes: a connection gone silent is still subscribed, as far as anyone here knows
    if (this.sockets.some((s) => !s.terminated && s.logs.has(index))) {
      this.due.push({ at: this.now, signature });
    }
    const text = `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":${slotAt(this.now)}},"value":{"signature":"${base58Of(signature)}","err":null,"logs":${LINES}}},"subscription":${70 + index}}}`;
    for (const s of this.sockets) {
      const last = s.life.end === 'closed' ? s.endsAt - s.life.lossMs : s.endsAt;
      if (s.logs.has(index) && !s.terminated && this.now <= last) {
        this.after(Math.floor(s.life.delay * s.life.lossMs), () => s.h.message(text)); // after its end nobody hears it
      }
    }
  }

  /** P294 on what the sockets show at this look: `generation`, the group's own word, must be a possible answer. */
  #judge(generation: number): void {
    const covers = this.sockets.filter((s) => !s.terminated && s.logs.size === LOGS.length);
    this.#since = new Map(covers.map((s) => [s, this.#since.get(s) ?? this.now]));
    const longest = (since: number): readonly Sock[] => {
      const all = [...this.#since].filter(([, at]) => at <= since);
      const least = Math.min(...all.map(([, at]) => at));
      return all.filter(([, at]) => at === least).map(([s]) => s);
    };
    this.#may = this.#may
      .flatMap(({ anchor, generation: was }): readonly Answer[] => {
        if (anchor !== null && this.#since.has(anchor)) {
          return [{ anchor, generation: was }];
        }
        const heirs = anchor === null ? [] : longest(this.#lookedAt - GROUP_RULES.coverMs);
        if (heirs.length > 0) {
          return heirs.map((s) => ({ anchor: s, generation: was }));
        }
        const now = anchor === null ? was : was + 1;
        const first = longest(this.now);
        return first.length === 0 ? [{ anchor: null, generation: now }] : first.map((s) => ({ anchor: s, generation: now }));
      })
      .filter((m) => m.generation === generation);
    assert.ok(this.#may.length > 0, `generation ${generation} at ${this.now - T0} ms is not what P294 says`);
    if (generation !== this.#generation) {
      const well = covers.filter((s) => (s.coveredAt as number) < this.#lookedAt - GROUP_RULES.coverMs - POLL_MAX);
      assert.equal(well.length, 0, `a break at ${this.now - T0} ms while another feed covered well over 15 s`);
    }
    this.#generation = generation;
    this.#lookedAt = this.now;
  }
  look(): void {
    this.#judge(this.client.stats().generation);
  }
  /** One tick of the data plane. */
  poll(max: number): void {
    const notes = this.client.drainLogs(max);
    const stats = this.client.stats();
    this.#judge(stats.generation);
    const before = this.gaps.length;
    this.ingest.tick({ notes, stats, asked: LOGS.length, feedSlot: slotAt(this.now), monoMs: this.now });
    for (const g of this.gaps.slice(before)) {
      assert.ok(g.code === 'new-generation' || g.code === 'stream-down' || g.code === 'logs-missing', `a ${g.code} gap at ${this.now - T0} ms`);
    }
  }
  /** Polls until nothing waits. */
  finish(): void {
    do {
      this.run(250);
      this.poll(1_000);
    } while (this.client.stats().logs.queued > 0);
  }

  /** Of the notes some feed was subscribed for, those the reader never got. */
  missed(): readonly Written[] {
    return this.due.filter((w) => this.ingest.delivered(TAGGER.tag('sig', w.signature)) === null);
  }
  holds(at: number): boolean {
    const closed = this.gaps.filter((g) => g.toMono !== null);
    return [...closed, ...this.ingest.ledger().open()].some((g) => g.fromMono <= at && (g.toMono === null || at <= g.toMono));
  }
}

const often = <T>(likely: T, weight: number, ...rare: readonly T[]): fc.Arbitrary<T> => fc.oneof({ weight, arbitrary: fc.constant(likely) }, { weight: 1, arbitrary: fc.constantFrom(...rare) });
const lossArb = fc.oneof(fc.integer({ min: 0, max: 5_000 }), fc.constantFrom(0, 5_000));
const lifeArb: fc.Arbitrary<Life> = fc.record({
  openMs: fc.integer({ min: 50, max: 1_500 }),
  logsMs: fc.integer({ min: 0, max: 1_000 }),
  kind: often<Life['kind']>('full', 8, 'half', 'refused'),
  lifeMs: fc.oneof(fc.integer({ min: 100, max: 12_000 }), { weight: 2, arbitrary: fc.integer({ min: 12_000, max: 50_000 }) }),
  end: often<Life['end']>('closed', 4, 'silent'),
  lossMs: lossArb,
  delay: fc.constantFrom(0, 0, 0.5, 1),
});
interface Step {
  /** To the next poll; `peek`: a look on the way there, at that part of it. */
  readonly ms: number;
  readonly peek: number | null;
  readonly max: number;
  readonly recycle: boolean;
}
const stepArb: fc.Arbitrary<Step> = fc.record({
  ms: fc.oneof({ weight: 3, arbitrary: fc.constant(250) }, { weight: 2, arbitrary: fc.integer({ min: 50, max: POLL_MAX }) }),
  peek: often<number | null>(null, 3, 0.2, 0.9),
  max: often(100, 3, 1, 3),
  recycle: often(false, 80, true),
});
const writeArb = fc.array(fc.record({ ms: fc.integer({ min: 20, max: 1_200 }), index: fc.constantFrom(0, 1) }), { minLength: 5, maxLength: 40 });
const nth = <T>(list: readonly T[], i: number): T => list[i % list.length] as T;

/** Notes written for `ms`, in the given rhythm, round and round. */
function writes(sim: Sim, rhythm: readonly { readonly ms: number; readonly index: number }[], ms: number): void {
  const end = sim.now + ms;
  const go = (i: number): void => {
    const { ms: wait, index } = nth(rhythm, i);
    sim.after(wait, () => {
      if (sim.now <= end) {
        sim.write(index);
        go(i + 1);
      }
    });
  };
  go(0);
}

describe('the stream group and the gap ledger under random drops', () => {
  it('every note some feed was subscribed for that never reached the reader lies inside a gap; the generation moves as P294 says; no other gap', () => {
    let [lost, silent] = [0, 0];
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.array(lifeArb, { minLength: 4, maxLength: 12 }),
        fc.array(stepArb, { minLength: 10, maxLength: 60 }),
        writeArb,
        (feeds, lives, steps, rhythm) => {
          const sim = new Sim(feeds, (i) => nth(lives, i));
          const length = 90_000;
          sim.poll(100); // the reader is there before the first connection, as in the bot
          sim.client.start();
          writes(sim, rhythm, length);
          for (let i = 0; sim.now < T0 + length; i += 1) {
            const { ms, peek, max, recycle } = nth(steps, i);
            const first = peek === null ? 0 : Math.floor(ms * peek);
            sim.run(first);
            if (peek !== null) {
              sim.look();
            }
            sim.run(ms - first);
            if (recycle) {
              sim.client.recycle();
            }
            sim.poll(max);
          }
          sim.run(6_000); // the last ones arrive or are lost
          sim.finish();
          const missed = sim.missed();
          for (const w of missed) {
            assert.ok(sim.holds(w.at), `a note of ${w.at - T0} ms never came, and no gap holds it`);
          }
          lost += missed.length;
          silent += sim.client.stats().reconnects >= sim.client.stats().generation ? 1 : 0;
        },
      ),
      { numRuns: 300 }, // 200 lost 1,084 to 2,309 notes: too near the floor below
    );
    assert.ok(lost > 1_000 && silent > 40, `the cases lose notes (${lost}), and drops without a break are among them (${silent})`);
  });

  it('while one feed at a time drops and the others cover well over 50 s: no gap at all, no note lost, generation 1', () => {
    // a look late at both ends: the first that saw the others, and the last before the drop
    const dropArb = fc.record({ feed: fc.nat({ max: 3 }), waitMs: fc.integer({ min: GROUP_RULES.coverMs + 2 * POLL_MAX + 1, max: 90_000 }) });
    const steadyArb = lifeArb.map((l): Life => ({ ...l, kind: 'full', lifeMs: Number.POSITIVE_INFINITY }));
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 4 }),
        fc.array(steadyArb, { minLength: 4, maxLength: 9 }),
        fc.array(dropArb, { minLength: 1, maxLength: 5 }),
        fc.array(stepArb, { minLength: 10, maxLength: 60 }),
        writeArb,
        (feeds, lives, drops, steps, rhythm) => {
          const sim = new Sim(feeds, (i) => nth(lives, i));
          const current: Sock[] = [];
          let [dropping, done] = [0, 0];
          sim.onCover = (s) => {
            if (current.length < feeds) {
              current.push(s);
              if (current.length < feeds) {
                return;
              }
            } else {
              current[dropping] = s; // the one that dropped is back
              done += 1;
            }
            const next = drops[done];
            if (next !== undefined) {
              dropping = next.feed % feeds;
              sim.endAt(current[dropping] as Sock, sim.now + next.waitMs);
            }
          };
          sim.client.start();
          sim.run(POLL_MAX); // every feed covers
          sim.poll(100);
          assert.equal(sim.client.stats().logs.live, 2);
          writes(sim, rhythm, 1_000_000_000);
          for (let i = 0; done < drops.length; i += 1) {
            const { ms, peek, max } = nth(steps, i);
            const first = peek === null ? 0 : Math.floor(ms * peek);
            sim.run(first);
            if (peek !== null) {
              sim.look();
            }
            sim.run(ms - first);
            sim.poll(Math.max(max, 20));
          }
          const until = sim.now;
          sim.run(5_000); // what is under way arrives
          sim.finish();
          assert.equal(sim.client.stats().reconnects, drops.length);
          assert.equal(sim.client.stats().generation, 1);
          assert.deepEqual(sim.gaps, []);
          assert.deepEqual(sim.missed().filter((w) => w.at <= until), []);
        },
      ),
      { numRuns: 60 },
    );
  });
});
