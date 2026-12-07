// What chain/ tells the app (docs/CHAIN_DESIGN.md s.3): codes only, the provider's code, a method name
// and a priority, never a URL, a header, a node message or an error object. The app maps them to its
// alert sink, rate-limited (chain/ cannot import app/). Each producer wraps every call of `event` so a
// failing sink never stops a read. Types only.
import type { Priority, ProviderId, ReadMethod } from './limits.ts';

export type ChainEventCode =
  | 'chain-429'
  | 'chain-blocked'
  | 'chain-unblocked'
  | 'chain-shed-up'
  | 'chain-shed-down'
  | 'chain-budget-80'
  | 'chain-p0-denied'
  | 'chain-limit-learned'
  /** A learned limit refused a method P0 reads through: exits are blind to it until a restart (review Y, risk 2). */
  | 'chain-p0-blind'
  | 'chain-wrong-cluster'
  | 'chain-api-version'
  | 'chain-shape'
  | 'chain-our-bug'
  | 'chain-stale'
  | 'chain-rent-formula'
  | 'chain-ticket-bug'
  | 'chain-ws-up'
  | 'chain-ws-down'
  | 'chain-ws-stall'
  | 'chain-ws-flapping'
  | 'chain-ws-oversize'
  | 'chain-ws-unknown-sub'
  /** The read client found the feed behind the chain and ended the stream's socket (review AA, risk 1). */
  | 'chain-ws-recycle'
  /** One logs subscription refused by the node, or its request too large: only that one is off (7h-4). */
  | 'chain-ws-sub-refused'
  /** The stream was over its share of the data bucket: every logs subscription is off (review AA, risk 5). */
  | 'chain-ws-logs-shed'
  /** 5 minutes under the share since: the logs subscriptions are asked for again. */
  | 'chain-ws-logs-back'
  /** Still over the share 60 s on: the stream ended its socket itself, at most once in 5 minutes (C23, step 3b). */
  | 'chain-ws-share-recycle'
  | 'chain-time-none';

export interface ChainEvent {
  readonly code: ChainEventCode;
  readonly provider: ProviderId;
  readonly method?: ReadMethod;
  readonly priority?: Priority;
  /** Only when it matches /^[0-9]{1,4}(\.[0-9]{1,4}){2}$/ (s.8). */
  readonly apiVersion?: string;
}

export interface ChainEvents {
  event(e: ChainEvent): void;
}
