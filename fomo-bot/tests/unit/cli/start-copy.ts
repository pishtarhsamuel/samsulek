// A copy of src/cli/start.ts for the tests of step 3k-8c (docs/PHASE3_DESIGN.md s.24.27, part 5), as spiedEngine of
// tests/unit/app/engine-world.ts makes one of the engine: the parts named in the design's table go through a spy, which sees what
// each was given and may answer something else or throw; every other import is the real module. `asMain` runs the file's last block
// (`import.meta.main`) too, for the tests with real signals. The copy lives in this process's module map only; no file is written.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { StartParts } from '../../../src/cli/start.ts';

type Fn = (...args: never[]) => unknown;
/** `real` and its arguments; answers what the start gets in its place. */
export type StartSpy = (maker: string, real: (...args: unknown[]) => unknown, args: unknown[]) => unknown;
export interface StartFile {
  readonly runStart: (p: StartParts, args: readonly string[]) => Promise<number>;
}

const spies = new Map<string, StartSpy>();
/** Called by the copy's stand-in modules only. */
export function spied(id: string, maker: string, real: Fn, args: unknown[]): unknown {
  const spy = spies.get(id);
  assert.ok(spy !== undefined, 'a copy that was loaded here');
  return spy(maker, real as (...a: unknown[]) => unknown, args);
}

const SRC = new URL('../../../src/', import.meta.url).href;
const COPIES = new URL('./start-copies-not-on-disk/', import.meta.url).href;
const START = 'cli/start.ts';
/** The parts of the design's steps 4 to 11, by file. */
const MAKERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'storage/run-lock.ts': ['takeRunLock'],
  'app/run-files.ts': ['countStart'],
  'app/marks.ts': ['createMarkBook'],
  'app/own-breakers.ts': ['createOwnBreakers'],
  'app/engine.ts': ['startPaperEngine'],
  'app/log-wiring.ts': ['openLog'],
  'app/reconcile-tx.ts': ['recoverAtBoot'],
  'app/shadow-step.ts': ['createShadowRunner'],
  'app/exit-loop.ts': ['createExitLoop'],
  'app/run-loop.ts': ['createRunLoop'],
  'app/telegram-loop.ts': ['createTelegramLoop'],
});
let copies = 0;

export function startCopy(spy: StartSpy = (_m, real, args) => real(...args), asMain = false): Promise<StartFile> {
  copies += 1;
  const id = `copy-${String(copies)}`;
  spies.set(id, spy);
  const root = `${COPIES}${id}/`;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(root)) {
        return { url: specifier, shortCircuit: true };
      }
      if (context.parentURL !== `${root}${START}`) {
        return nextResolve(specifier, context);
      }
      const real = nextResolve(specifier, { ...context, parentURL: `${SRC}${START}` });
      const rel = real.url.startsWith(SRC) ? real.url.slice(SRC.length) : '';
      return Object.hasOwn(MAKERS, rel) ? { url: `${root}${rel}`, shortCircuit: true } : real;
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(root)) {
        return nextLoad(url, context);
      }
      const rel = url.slice(root.length);
      if (rel === START) {
        const real = nextLoad(`${SRC}${rel}`, context);
        const text = typeof real.source === 'string' ? real.source : new TextDecoder().decode(real.source as Uint8Array);
        assert.equal(text.split('if (import.meta.main)').length, 2, 'one last block');
        return { ...real, source: asMain ? text.replace('if (import.meta.main)', 'if (Boolean(1))') : text, shortCircuit: true };
      }
      const at = JSON.stringify(`${SRC}${rel}`);
      const lines = [`export * from ${at};`, `import * as real from ${at};`, `import { spied } from ${JSON.stringify(import.meta.url)};`];
      for (const maker of MAKERS[rel] ?? []) {
        lines.push(`export const ${maker} = (...args) => spied('${id}', '${maker}', real.${maker}, args);`);
      }
      return { format: 'module', source: lines.join('\n'), shortCircuit: true };
    },
  });
  // as main the import ends only with the process: the hook stays
  const file = import(`${root}${START}`) as Promise<StartFile>;
  return asMain
    ? file
    : file.finally(() => {
        hook.deregister();
      });
}
