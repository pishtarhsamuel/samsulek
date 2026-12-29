// The bot's own connections (docs/PHASE3_DESIGN.md s.24.37, P302 to P304; step 3k-14), against servers inside this process on
// 127.0.0.1, never the network. Why they exist: Node's fetch and WebSocket put everything for one host on one shared HTTP/2
// connection, and when that goes silent without closing Node never opens another. Written before src/core/connections.ts.
//
// Planted bugs ("P:" in the titles): HTTP/2 left on; one dispatcher for all sockets; a cut that only asks (close or destroy);
// Node's own dispatcher replaced or handed out; a missing class taken for good.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { connectionsFrom, createConnections, type Connections } from '../../../src/core/connections.ts';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DOOR = Symbol.for('undici.globalDispatcher.2');
const nodesOwn = (): unknown => (globalThis as Record<symbol, unknown>)[DOOR];

const servers: { readonly server: Server; readonly open: Set<Socket> }[] = [];
after(async () => {
  for (const { server, open } of servers) {
    open.forEach((s) => s.destroy());
    await new Promise<void>((r) => server.close(() => r()));
  }
});

interface Local {
  readonly port: number;
  /** The connections that are open now, as the server sees them. */
  readonly open: Set<Socket>;
  /** Every connection ever taken. */
  readonly all: Socket[];
}
async function serve(onConnection: (s: Socket, nth: number) => void): Promise<Local> {
  const open = new Set<Socket>();
  const all: Socket[] = [];
  const server = createServer((s) => {
    open.add(s);
    all.push(s);
    s.on('error', () => undefined);
    s.resume(); // a server that never reads would not see the end either
    s.on('close', () => open.delete(s));
    onConnection(s, all.length);
  });
  servers.push({ server, open });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, open, all };
}
const until = async (what: string, ok: () => boolean, ms = 2_000): Promise<void> => {
  for (const start = Date.now(); !ok(); ) {
    if (Date.now() - start > ms) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
};
/** Answers the WebSocket handshake and then nothing, not even a close. */
const muteWebSocket = (s: Socket): void => {
  let head = '';
  s.on('data', (d) => {
    if (head.endsWith('\r\n\r\n')) {
      return;
    }
    head += d.toString('latin1');
    const key = /sec-websocket-key: (.+)\r\n/i.exec(head)?.[1];
    if (head.endsWith('\r\n\r\n') && key !== undefined) {
      const accept = createHash('sha1').update(key + GUID).digest('base64');
      s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    }
  });
};
const ask = (c: Connections, url: string, ms: number): Promise<number | string> =>
  fetch(url, { method: 'POST', body: '{}', dispatcher: c.requests, signal: AbortSignal.timeout(ms) }).then(
    async (r) => {
      await r.text();
      await new Promise((x) => setTimeout(x, 20)); // asked again in the same moment, it would take a second one
      return r.status;
    },
    (e: unknown) => (e as Error).name,
  );

describe('requests over a connection of their own (P302)', () => {
  it('a connection that goes silent costs the requests on it alone: it is ended, and the next one goes over a new one (P: HTTP/2 left on)', async () => {
    let silent = false;
    const at = await serve((s, nth) => {
      s.on('data', (d) => {
        if (d.toString('latin1').endsWith('{}') && !(silent && nth === 1)) {
          s.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}');
        }
      });
    });
    const c = createConnections();
    const url = `http://127.0.0.1:${String(at.port)}/`;
    assert.equal(await ask(c, url, 1_000), 200);
    assert.equal(await ask(c, url, 1_000), 200);
    assert.equal(at.all.length, 1, 'a living connection is used again');
    silent = true;
    assert.equal(await ask(c, url, 100), 'TimeoutError');
    await until('the silent connection to end', () => at.open.size === 0);
    assert.equal(await ask(c, url, 1_000), 200);
    assert.equal(at.all.length, 2);
  });

  it("offers a TLS server HTTP/1.1 alone, for requests and for sockets; Node's own way offers h2 first (P: HTTP/2 left on)", async () => {
    const hellos: string[] = [];
    const at = await serve((s) => {
      s.once('data', (d) => {
        hellos.push(d.toString('latin1'));
        s.destroy();
      });
    });
    const c = createConnections();
    const host = `127.0.0.1:${String(at.port)}/`;
    const http1 = '\x08http/1.1';
    const http2 = '\x02h2';
    await ask(c, `https://${host}`, 1_000);
    await until('the first hello', () => hellos.length === 1);
    const w = new WebSocket(`wss://${host}`, { dispatcher: c.socket().dispatcher });
    w.onerror = () => undefined;
    await until('the second hello', () => hellos.length === 2);
    await fetch(`https://${host}`).catch(() => undefined);
    await until('the third hello', () => hellos.length === 3);
    assert.deepEqual(hellos.map((h) => [h.includes(http1), h.includes(http2)]), [[true, false], [true, false], [true, true]]);
  });
});

describe('a WebSocket on a connection of its own (P303)', () => {
  it('cut() ends the connection of a peer that never answers our close, and no other (P: one dispatcher for all; a cut that only asks)', async () => {
    const at = await serve(muteWebSocket);
    const c = createConnections();
    const made = [c.socket(), c.socket(), c.socket()];
    const closed: number[] = [];
    const ws = made.map(({ dispatcher }, i) => {
      const w = new WebSocket(`ws://127.0.0.1:${String(at.port)}/`, { dispatcher });
      w.onclose = () => closed.push(i);
      w.onerror = () => undefined;
      return w;
    });
    await until('three open sockets', () => ws.every((w) => w.readyState === WebSocket.OPEN));
    assert.equal(at.all.length, 3);
    ws[1]?.close();
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([at.open.size, closed], [3, []], 'our close alone ends nothing');
    made[1]?.cut();
    await until('one close', () => closed.length === 1 && at.open.size === 2);
    assert.deepEqual([closed, ws.map((w) => w.readyState)], [[1], [WebSocket.OPEN, WebSocket.CLOSED, WebSocket.OPEN]]);
    made[1]?.cut(); // twice is harmless
    made.forEach((m) => {
      m.cut(); // without a close() first
    });
    await until('all ended', () => at.open.size === 0 && closed.length === 3);
  });

  it('cut() also ends one that is still on its way, at whatever moment: the server took the connection and never said a word', async () => {
    const at = await serve(() => undefined);
    const c = createConnections();
    let ended = 0;
    const cuts = Array.from({ length: 40 }, async (_v, i) => {
      const own = c.socket();
      // every other pair over TLS, whose first word is never answered either
      const w = new WebSocket(`${i % 4 < 2 ? 'ws' : 'wss'}://127.0.0.1:${String(at.port)}/`, { dispatcher: own.dispatcher });
      w.onclose = () => (ended += 1);
      w.onerror = () => undefined;
      for (let turn = 0; turn < i; turn += 1) {
        await new Promise((r) => setImmediate(r)); // each a little later on its way
      }
      if (i % 2 === 0) {
        w.close();
      }
      own.cut();
    });
    await Promise.all(cuts);
    await until('40 ends', () => ended === 40);
    await new Promise((r) => setTimeout(r, 100)); // one taken late counts too
    await until('nothing open', () => at.open.size === 0);
  });

  it('cut() before anything was opened is harmless, and nothing opens on it afterwards (P: the abort alone)', async () => {
    const at = await serve(muteWebSocket);
    const own = createConnections().socket();
    own.cut();
    const w = new WebSocket(`ws://127.0.0.1:${String(at.port)}/`, { dispatcher: own.dispatcher });
    let ended = 0;
    w.onclose = () => (ended += 1);
    w.onerror = () => undefined;
    await until('a failure', () => ended === 1);
    assert.notEqual(w.readyState, WebSocket.OPEN);
    await until('nothing open', () => at.open.size === 0);
  });
});

describe("Node's own dispatcher (P304)", () => {
  it('is neither replaced nor handed out; two calls share nothing (P: replaced; handed out)', () => {
    const [a, b] = [createConnections(), createConnections()];
    const before = nodesOwn();
    const c = createConnections();
    assert.ok(before !== undefined);
    assert.equal(nodesOwn(), before);
    const all = [a, b, c].flatMap((x) => [x.requests, x.socket().dispatcher, x.socket().dispatcher]);
    assert.equal(new Set<unknown>([...all, before]).size, 10, 'ten different ones');
    assert.ok([a, a.socket()].every((x) => Object.isFrozen(x)));
  });

  it('a Node without it, or with something else in its place, is refused: no silent way back to the shared connection (P: taken for good)', () => {
    class NoDispatch {}
    class NoDestroy {
      dispatch(): boolean {
        return true;
      }
    }
    const noClass = Object.assign(Object.create(null) as object, { dispatch: () => true, destroy: () => true });
    for (const bad of [undefined, null, 1, 'Agent', {}, [], () => undefined, new NoDispatch(), new NoDestroy(), noClass]) {
      assert.throws(() => connectionsFrom(bad), /this Node has no dispatcher/);
    }
    class Broken {
      dispatch(): boolean {
        return true;
      }
      destroy(): Promise<void> {
        return Promise.resolve();
      }
      constructor(o?: unknown) {
        if (o !== undefined) {
          throw new Error('an option it does not know');
        }
      }
    }
    assert.throws(() => connectionsFrom(new Broken()), /this Node has no dispatcher/);
  });
});
