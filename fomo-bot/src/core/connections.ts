// The bot's own connections (docs/PHASE3_DESIGN.md s.24.37, P302 to P304). Node's fetch and WebSocket put everything for one
// host on ONE shared HTTP/2 connection. When that goes silent without closing (measured on Node 26.13.0: s.24.37), every
// request on it times out, every new feed waits on it too, and Node never opens another: the bot is blind until somebody
// closes it, for hours. So the network doors (chain/http.ts, chain/ws-socket.ts, telegram/transport.ts) take a dispatcher
// made here, and refuse to be made without one:
// - `requests`: plain HTTP/1.1. A request that times out ends its connection, and the next one opens a new one;
// - `socket()`: one connection for one WebSocket, and `cut` ends it at once, whatever the peer does.
// This is the only file in src/ that names globalThis or builds from a `constructor`, in three statements whose exact text the
// architecture test holds: Node 26 offers its dispatcher class nowhere else, and its bundled undici cannot be imported. It
// reads the one symbol, replaces nothing, and hands out only new objects. TLS is checked as in Node's own (no option of it is
// set, and the exact text names every option there is, so it stays so). A Node without the class is refused at the start, never worked round: NODE_VERSION in
// core/runtime-check.ts is exact, and connections.test.ts holds the behaviour for it. Made once, by the process entry
// (cli/start.ts), and handed in.

/** What Node's fetch and WebSocket take as `dispatcher`. */
export type Dispatcher = NonNullable<RequestInit['dispatcher']>;

export interface OwnSocket {
  readonly dispatcher: Dispatcher;
  /** Ends the connection at once. Harmless twice, and before anything is open. */
  readonly cut: () => void;
}

export interface Connections {
  readonly requests: Dispatcher;
  readonly socket: () => OwnSocket;
}

const isDispatcher = (v: unknown): v is Dispatcher => typeof v === 'object' && v !== null && 'dispatch' in v && typeof v.dispatch === 'function' && 'destroy' in v && typeof v.destroy === 'function';

/** Exported for the tests: `made` is Node's own dispatcher. */
export function connectionsFrom(made: unknown): Connections {
  const make = (signal?: AbortSignal): Dispatcher => {
    try {
      if (isDispatcher(made)) {
        const kind: unknown = made.constructor;
        const one: unknown = typeof kind === 'function' ? Reflect.construct(kind, [signal === undefined ? { allowH2: false } : { allowH2: false, connect: { signal } }]) : null;
        if (isDispatcher(one)) {
          return one;
        }
      }
    } catch {
      // said below
    }
    throw new Error('this Node has no dispatcher the bot knows: it needs the exact version of core/runtime-check.ts');
  };
  return Object.freeze({
    requests: make(),
    socket: (): OwnSocket => {
      const end = new AbortController();
      const dispatcher = make(end.signal);
      return Object.freeze({
        dispatcher,
        cut: () => {
          end.abort(); // ends an open net or tls socket: the only way to one that was upgraded
          dispatcher.destroy().catch(() => undefined); // and one that is just being opened, or not yet
        },
      });
    },
  });
}

export function createConnections(): Connections {
  void Headers; // Node builds its dispatcher when one of its web classes is first named
  const made: unknown = Reflect.get(globalThis, Symbol.for('undici.globalDispatcher.2'));
  return connectionsFrom(made);
}
