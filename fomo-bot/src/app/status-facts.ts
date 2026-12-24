// What /status shows of the running parts (PHASE3_DESIGN s.24.26, P257; step 3k-7b). Each part is read in its own try and is
// null when it cannot be: /status then says "unknown", and never fails for it. Names, counts and own position ids only.
import type { SlotSource } from '../risk/approval.ts';
import type { StatusFacts } from '../telegram/format.ts';
import type { BreakerSource } from './approve-tx.ts';
import type { ExitLoop } from './exit-loop.ts';
import type { RecordCounts } from './records.ts';

const read = <T>(part: () => T): T | null => {
  try {
    return part();
  } catch {
    return null;
  }
};

export function statusFacts(p: {
  readonly breakers: BreakerSource;
  readonly exits: Pick<ExitLoop, 'report'>;
  readonly slots: SlotSource;
  readonly records: { counts(): RecordCounts };
  readonly restarts: number | null;
}): StatusFacts {
  return Object.freeze({
    breakers: read(() => Object.freeze([...new Set(p.breakers.breakers().map((b) => b.name.toLowerCase().replaceAll('_', '-')))])),
    chainSeen: read(() => p.slots.currentSlot() !== null),
    cannotSell: read(() => Object.freeze([...p.exits.report().cannotSell])),
    records: read(() => {
      const { paused, slow, impossible, notLater } = p.records.counts();
      return Object.freeze({ paused, slow, impossible, notLater });
    }),
    restarts: p.restarts,
  });
}
