// `fomo start` (PHASE3_DESIGN s.24.27, C42 to C44, C147, C148, C168; step 3k-8c): the bot's one process, on paper. It takes the
// token out of the environment, takes the run lock, boots, connects the parts, makes the first request, and stops them again.
// - From the lock to the first request nothing waits, so no signal and no error can come between the steps.
// - Whatever ends the bot goes through one function: no new buy and no new sale, a sale under way gets its time, then the
//   database, the log and the lock are closed. The first reason decides the exit code; a second one only makes it quicker.
// - It cannot buy (nothing here asks T1 for an entry: Phase 4) and it cannot go live: no such command or setting exists.
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { startPaperEngine, type PaperEngine } from '../app/engine.ts';
import { createExitLoop, type ExitLoop } from '../app/exit-loop.ts';
import type { LiveFeed } from '../app/data-plane.ts';
import type { ExitStepDeps } from '../app/exit-step.ts';
import type { Alert, AlertSink } from '../app/faults.ts';
import { lateAlerts, lateHealthLog } from '../app/late.ts';
import { openLog, type LogWiring } from '../app/log-wiring.ts';
import { createMarkBook } from '../app/marks.ts';
import { createOwnBreakers } from '../app/own-breakers.ts';
import { createOverlaySource, type PaperStepDeps } from '../app/paper-step.ts';
import { recoverAtBoot } from '../app/reconcile-tx.ts';
import { countStart, freeBytes, nodeFsProbe } from '../app/run-files.ts';
import { createRunLoop, type RunLoop } from '../app/run-loop.ts';
import { createShadowRunner, type ShadowRunner } from '../app/shadow-step.ts';
import { SLOT_FEED_DEFAULTS } from '../app/slots.ts';
import { statusFacts } from '../app/status-facts.ts';
import { createTelegramLoop, type TelegramLoop } from '../app/telegram-loop.ts';
import { createHttpTransport, type FetchLike as ChainFetch, type HttpTransport } from '../chain/http.ts';
import { PUBLICNODE, PUBLIC_MAINNET, type ProviderEndpoint } from '../chain/providers.ts';
import { createWebSocketFactory, type WebSocketOpener } from '../chain/ws-socket.ts';
import { systemMono, systemTimers, systemWall, type MonoClock, type Timers, type WallClock } from '../core/clock.ts';
import { createConnections } from '../core/connections.ts';
import { addressLike, secretKinds } from '../core/redact.ts';
import { systemRng, unitInterval, type Rng } from '../core/rng.ts';
import { takeRunLock, type RunLock } from '../storage/run-lock.ts';
import { alertText } from '../telegram/format.ts';
import { botTokenShapeOk, createBotTransport, type BotTransport, type FetchLike as BotFetch } from '../telegram/transport.ts';
import { WSOL } from '../venues/programs.ts';
import { EXIT, PLACES, begin, bootCodeOf, bootPaths, bootText, guarded, realHost, realTerminal, type Host, type Terminal } from './terminal.ts';

/** s.24.10: how long the stop waits for a sale, its shadow, the last message and the Telegram loop; C148: the look at the lock. */
export const START_RULES_8C = Object.freeze({ saleWaitMs: 20_000, shadowWaitMs: 5_000, sayWaitMs: 5_000, endWaitMs: 5_000, lookMs: 250, lockEveryMs: 60_000 });
const RULES = START_RULES_8C;

export interface StartParts {
  readonly term: Terminal;
  readonly host: Host;
  readonly wall: WallClock;
  readonly mono: MonoClock;
  readonly timers: Timers;
  readonly rng: Rng;
  /** Tests only. */
  readonly net?: { readonly chain: ChainFetch; readonly open: WebSocketOpener; readonly bot: BotFetch };
  /** `signal` at each SIGINT, SIGBREAK or SIGTERM; `fault` at each uncaught error or unhandled rejection. */
  readonly listen: (h: { signal(): void; fault(): void }) => void;
}

const HASH = /^[0-9a-f]{64}$/;

/** Every alert on the terminal: its text, then its codes. The boot's own audit hash is the one long hex text that is shown. */
function consoleAlerts(term: Terminal): AlertSink {
  const shown = (alert: Alert, code: string): string =>
    (alert.code === 'boot-ok' && HASH.test(code)) || (!addressLike(code) && secretKinds(code).length === 0) ? code : '[hidden]';
  return Object.freeze({
    alert: (a: Alert): void => {
      const codes = [a.code, ...(a.codes ?? [])].map((c) => shown(a, c));
      try {
        for (const line of alertText({ code: a.code, severity: a.severity, count: 1 }).split('\n')) {
          term.say(line);
        }
      } catch {
        // the codes below say it
      }
      term.say(`[${codes.join(' ')}]`);
    },
  });
}

export async function runStart(p: StartParts, args: readonly string[]): Promise<number> {
  const { term, host, wall, mono, timers, rng, net, listen } = p;
  const no = (text: string): number => {
    term.say(text);
    return EXIT.refused;
  };
  const begun = begin(host, term, args, []);
  if (typeof begun === 'number') {
    return begun;
  }
  const { dataDir } = begun;
  let token = begun.token;
  if (token === null && term.interactive) {
    const typed = await term.ask('Telegram bot token (paste only the token; it is not shown; Enter alone: no Telegram, no buying):', { hidden: true });
    if (typed === null) {
      return no('Nothing was started.');
    }
    token = typed === '' ? null : typed;
  }
  if (token !== null && !botTokenShapeOk(token)) {
    return no('That is not a bot token. Nothing was started.');
  }

  /** null: the bot runs. The first reason decides the exit code. */
  let exit: number | null = null;
  let hurry = false;
  let wake: () => void = () => undefined;
  const asked = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const askStop = (code: number, quick: boolean): void => {
    hurry = quick || exit !== null;
    exit ??= code;
    wake();
  };

  const screen = consoleAlerts(term);
  const alerts = lateAlerts(screen);
  const shutdown = new AbortController();
  let engine: PaperEngine | null = null;
  let log: LogWiring | null = null;
  let shadow: ShadowRunner | null = null;
  let exits: ExitLoop | null = null;
  let runLoop: RunLoop | null = null;
  let telegram: TelegramLoop | null = null;
  let telegramRuns = false;
  let tellFeed: (() => void) | null = null;
  let stopLooking: () => void = () => undefined;
  /** The orders that run now: one set for the paper step, the reconciler and the stop (C168). */
  const running = new Set<string>();

  let faulted = false;
  listen({
    signal: (): void => {
      askStop(EXIT.ok, false);
    },
    fault: (): void => {
      try {
        engine?.deps.latch.set('bug');
        if (!faulted) {
          faulted = true;
          alerts.alert(Object.freeze({ code: 'uncaught', severity: 'fatal' }));
        }
      } finally {
        askStop(EXIT.fault, false);
      }
    },
  });

  const runDir = path.join(dataDir, PLACES.runDir);
  if (!existsSync(runDir) || !existsSync(path.join(dataDir, PLACES.dbFile))) {
    return no('The bot is not set up here. Run .\\fomo setup first.');
  }
  let lock: RunLock | null;
  try {
    lock = takeRunLock(runDir);
  } catch {
    return no('The lock of the bot cannot be used (run-lock). Nothing was started.');
  }
  if (lock === null) {
    return no('The bot is running already.');
  }
  const held = lock;

  const attempt = (part: () => void): void => {
    try {
      part();
    } catch {
      // the stop goes on with the next part
    }
  };
  const waitFor = async (done: () => boolean, ms: number, evenInHurry: boolean): Promise<void> => {
    try {
      for (let left = ms / RULES.lookMs; left > 0 && !done() && (evenInHurry || !hurry); left -= 1) {
        await new Promise<void>((resolve) => {
          timers.after(RULES.lookMs, resolve);
        });
      }
    } catch {
      // nothing to wait for
    }
  };
  const stopAll = async (): Promise<void> => {
    attempt(() => tellFeed?.()); // the last counts, while the feed still runs
    attempt(() => runLoop?.stop()); // RESOURCES opens: no buy
    attempt(() => exits?.stop()); // no new sale; one under way still has the network
    attempt(() => {
      stopLooking();
    });
    await waitFor(() => (exits?.running() ?? 0) === 0 && running.size === 0, RULES.saleWaitMs, false);
    const shadows = shadow;
    if (shadows !== null) {
      let idle = false;
      const ended = (): void => {
        idle = true;
      };
      attempt(() => void shadows.idle().then(ended, ended));
      await waitFor(() => idle, RULES.shadowWaitMs, false);
    }
    const made = engine;
    if (made !== null) {
      let open = true; // unless it is known that there is none
      attempt(() => {
        open = made.openPositions() > 0;
      });
      alerts.alert(Object.freeze({ code: open ? 'bot-stopped-open' : 'bot-stopped', severity: open ? 'warn' : 'info' }));
    }
    if (telegram !== null && telegramRuns && !telegram.down()) {
      await waitFor(() => false, RULES.sayWaitMs, true); // the running loop sends it: a second sender could send it twice
    }
    shutdown.abort();
    await waitFor(() => !telegramRuns, RULES.endWaitMs, true);
    attempt(() => engine?.close());
    attempt(() => log?.close());
    attempt(() => {
      held.release();
    });
  };
  const lookAtLock = (): void => {
    stopLooking = timers.after(RULES.lockEveryMs, () => {
      let same = true;
      try {
        same = held.same();
      } catch {
        // nobody can look: nothing is known to be wrong
      }
      if (same) {
        lookAtLock();
        return;
      }
      alerts.alert(Object.freeze({ code: 'run-lock-lost', severity: 'fatal' }));
      askStop(EXIT.fault, false);
    });
  };

  try {
    const restarts = countStart(runDir, wall.now());
    const connections = createConnections();
    const transportTo = (endpoint: ProviderEndpoint): HttpTransport => createHttpTransport({ endpoint, connections, timers, shutdown: shutdown.signal, ...(net === undefined ? {} : { fetchImpl: net.chain }) });
    const transport = transportTo(PUBLIC_MAINNET);
    // the live feed comes from another provider (s.24.39): the free Solana node ends every connection after a minute or so
    const feed: LiveFeed = {
      endpoint: PUBLICNODE,
      transport: transportTo(PUBLICNODE),
      socket: createWebSocketFactory({ endpoint: PUBLICNODE, connections, ...(net === undefined ? {} : { open: net.open }) }),
      mode: 'block',
    };
    let bot: BotTransport | null = null;
    if (token !== null) {
      bot = createBotTransport({ token, connections, timers, shutdown: shutdown.signal, ...(net === undefined ? {} : { fetchImpl: net.bot }) });
      token = null; // only the transport has it now
    }
    const lateLog = lateHealthLog();
    const marks = createMarkBook();
    const breakers = createOwnBreakers({ mono, alerts, log: lateLog, restarts });

    const e = startPaperEngine({
      boot: { ...bootPaths(host, dataDir), nodeVersion: host.version, busyTimeoutMs: 5_000, fs: nodeFsProbe, runLock: held },
      wall,
      mono,
      rng,
      alerts,
      marks,
      data: { endpoint: PUBLIC_MAINNET, transport, feed, timers },
      log: lateLog,
      breakers,
      // placeholders: paper has no wallet
      identity: Object.freeze({ wallet: 'PaperWallet', wsolMint: WSOL, tokenAccountOf: (mint: string): string => `AtaOf${mint}` }),
      slotOptions: SLOT_FEED_DEFAULTS,
      onFatal: () => {
        askStop(EXIT.fault, true); // the database is gone
      },
    });
    engine = e;
    const { deps } = e;
    const wiring = openLog({ dir: path.join(dataDir, PLACES.logDir), clock: deps.clock, latch: deps.latch, alerts, faults: deps.faults });
    log = wiring;
    lateLog.bind(wiring.health);
    wiring.boot(e.report, restarts);
    const countsOfFeed = (): void => {
      wiring.feed(e.data.report());
    };
    tellFeed = countsOfFeed;

    const { decisions } = wiring;
    const reconcile = Object.freeze({ decisions, ids: e.ids, running });
    if (recoverAtBoot({ engine: deps, ...reconcile }).kind === 'error') {
      alerts.alert(Object.freeze({ code: 'recover-failed', severity: 'warn' })); // the run loop tries again
    }

    const fees = Object.freeze({ p75: (): null => null }); // P190
    const exec = Object.freeze({ pools: e.data.pools, fees, timers, mono, slots: e.slotFeed });
    const shadows = createShadowRunner({ engine: deps, exec });
    shadow = shadows;
    const steps: ExitStepDeps = Object.freeze({ engine: deps, pools: e.data.pools, fees, overlays: createOverlaySource(deps), ids: e.ids });
    const paper: PaperStepDeps = Object.freeze({ engine: deps, redeemer: e.redeemer, exec, decisions, ids: e.ids, running, shadow: shadows });
    const sales = createExitLoop({ steps, paper, marks, held: (r) => e.data.held(r), why: () => e.data.why(), slotLead: () => e.slotLead(), mono, timers });
    exits = sales;
    const main = createRunLoop({ engine: deps, guard: e.time.guard, exits: sales, reconcile, breakers, freeBytes: () => freeBytes(dataDir), tellFeed: countsOfFeed, mono, timers });
    runLoop = main;

    let talk: TelegramLoop | null = null;
    if (bot !== null) {
      const { db, clock, latch, faults, anchors } = deps;
      talk = createTelegramLoop({
        transport: bot,
        owner: Object.freeze({ db, clock, latch, faults, alerts, anchors, ids: Object.freeze({ nonceId: (): string => rng.nonceId() }), decisions }),
        also: screen, // not `alerts`: that one leads back into the loop
        facts: () => statusFacts({ breakers: deps.breakers, exits: sales, slots: e.slotFeed, records: e.records, restarts }),
        mono,
        timers,
        jitter: () => unitInterval(),
        shutdown: shutdown.signal,
      });
      telegram = talk;
      alerts.bind(talk.sink);
      breakers.telegram(talk);
    } else {
      alerts.alert(Object.freeze({ code: 'telegram-off', severity: 'warn' })); // TELEGRAM_DOWN stays open
    }

    if ((exit as number | null) === null) {
      // from here on requests go out
      e.data.start();
      sales.start();
      main.start();
      if (talk !== null) {
        telegramRuns = true;
        const ended = (): void => {
          telegramRuns = false;
          if (exit === null) {
            alerts.alert(Object.freeze({ code: 'telegram-ended', severity: 'fatal' })); // exits do not need Telegram
          }
        };
        void talk.run().then(ended, ended);
      }
      lookAtLock();
      alerts.alert(Object.freeze({ code: 'bot-started', severity: 'info' }));
    }
  } catch (err) {
    const boot = bootCodeOf(err) !== null;
    term.say(boot ? bootText(err) : 'The bot could not start. Nothing was bought or sold.');
    askStop(boot ? EXIT.refused : EXIT.fault, false);
  }
  await asked;
  await stopAll();
  return exit ?? EXIT.fault;
}

if (import.meta.main) {
  const term = realTerminal();
  const listen: StartParts['listen'] = ({ signal, fault }) => {
    for (const name of ['SIGINT', 'SIGBREAK', 'SIGTERM'] as const) {
      process.on(name, signal); // never `once`: a second Ctrl+C would end the process in the middle of the stop
    }
    process.on('uncaughtException', fault);
    process.on('unhandledRejection', fault);
  };
  process.exit(
    await guarded(term, () => runStart({ term, host: realHost(), wall: systemWall, mono: systemMono, timers: systemTimers, rng: systemRng, listen }, process.argv.slice(2))),
  );
}
