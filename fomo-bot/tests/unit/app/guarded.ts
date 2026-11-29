// A guarded clock for the tests (step 7g): the engine's parts take app/time-guard.ts's GuardedClock, which
// only that file mints in src/ (R11, rule 6). Tests of the parts need a clock the test moves, not the
// guard, so they brand a plain one here; the guard's own behaviour is tests/unit/app/time-guard.test.ts.
import type { GuardedClock } from '../../../src/app/time-guard.ts';

export const guarded = <T extends { now(): number }>(clock: T): T & GuardedClock => clock as T & GuardedClock;
