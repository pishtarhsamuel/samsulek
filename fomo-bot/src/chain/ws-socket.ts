// The WebSocket door (docs/CHAIN_DESIGN.md s.7 and s.9, step 7f): with chain/http.ts, the only file in
// src/ that names WebSocket (the architecture test), so the stream's socket follows these rules:
// - the provider's URL is checked once: wss only, no user name or password, no fragment, and every
//   query value one of its secret parts, each registered as the bot's own secret (so a key can never
//   pass the secret filter in any encoding); the refusals never name the URL;
// - the factory opens only that checked URL, with binaryType 'arraybuffer' (binary ends the socket in
//   chain/ws.ts);
// - the error event is dropped unread (its message can name the URL, and with it a key);
// - terminate() detaches every handler first, then closes: after it nothing reaches the stream, even when
//   the server sent a close frame and never closed the TCP connection (then `close` never fires);
// - at most MAX_OPEN_SOCKETS whose own `close` has not come, the ended ones too: a node that ignores our close would
//   else collect them, up to its limit and a block (PHASE3_DESIGN P298). One more is refused with a throw, which
//   chain/ws.ts takes as a failed connection (the slow backoff). If they never close, only a restart helps.
// Built on Node's own WebSocket (review X, security 3, decided in 7f): it buffers a whole message before
// chain/ws.ts can look at its size. Its bundled undici caps one message at 128 MiB (closing with 1009
// past it; review AA, VERIFIED_FACTS s.9), so a hostile message costs at most about 128 MiB, plus its
// string and a copy, and since step 3k-10 on three sockets at once: Phase 7's memory limit must be set for
// that (C181), and the restart guards the rest. A
// hand-written frame reader would need its own network file and review; revisit before Phase 8.
// Production passes no `open`; the tests point it at a local server.
import { registerOwnSecret } from '../core/redact.ts';
import type { ProviderEndpoint } from './providers.ts';
import type { SocketFactory, SocketHandle } from './ws.ts';

/** Opens a socket for the checked URL; the tests open a local one instead. */
export type WebSocketOpener = (url: string) => WebSocket;

/** Three feeds, and room for those that are just ending. */
export const MAX_OPEN_SOCKETS = 8;

/** The provider's WebSocket URL, checked; the refusals never echo the URL (it may hold a key). */
function checkedWsUrl(e: ProviderEndpoint): string {
  let u: URL;
  try {
    u = new URL(e.wsUrl);
  } catch {
    throw new TypeError("the provider's WebSocket URL is not a URL");
  }
  if (u.protocol !== 'wss:') {
    throw new TypeError("the provider's WebSocket URL must be wss");
  }
  if (u.username !== '' || u.password !== '' || u.hash !== '') {
    throw new TypeError("the provider's WebSocket URL has no user name, password or fragment");
  }
  for (const [, value] of u.searchParams) {
    if (!e.secretParts.includes(value)) {
      throw new TypeError("every query value of the provider's WebSocket URL is listed as a secret part");
    }
  }
  for (const part of e.secretParts) {
    registerOwnSecret(part); // a TypeError for one too short to recognise
  }
  return u.href;
}

export function createWebSocketFactory(o: { readonly endpoint: ProviderEndpoint; readonly open?: WebSocketOpener }): SocketFactory {
  const url = checkedWsUrl(o.endpoint);
  const open: WebSocketOpener = o.open ?? ((u) => new WebSocket(u));
  /** Sockets opened whose own `close` has not come. */
  let notClosed = 0;
  const factory: SocketFactory = (asked, h) => {
    if (asked !== url) {
      throw new TypeError("the stream opens only its provider's checked URL");
    }
    if (notClosed >= MAX_OPEN_SOCKETS) {
      throw new Error('too many sockets are still open');
    }
    const ws = open(url);
    notClosed += 1;
    let isClosed = false;
    ws.binaryType = 'arraybuffer';
    let attached = true;
    ws.onopen = () => {
      if (attached) {
        h.open();
      }
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (attached) {
        h.message(ev.data);
      }
    };
    ws.onclose = () => {
      notClosed -= isClosed ? 0 : 1;
      isClosed = true;
      if (attached) {
        h.closed();
      }
    };
    ws.onerror = () => {
      // the event is dropped unread: its message can name the URL
      if (attached) {
        h.error();
      }
    };
    const handle: SocketHandle = {
      // only an open socket takes a message (close() makes it CLOSING at once, so after terminate() too)
      send: (text) => {
        if (ws.readyState !== WebSocket.OPEN) {
          return false;
        }
        ws.send(text);
        return true;
      },
      // detach first: every handler above checks `attached`, so nothing reaches the stream after this
      terminate: () => {
        attached = false;
        ws.close();
      },
    };
    return Object.freeze(handle);
  };
  return factory;
}
