// Router labels (PHASE3_DESIGN s.20.1, s.20.4; decision 1 of s.20): two program ids that name a FOMO trade's router,
// for reporting and for the no-user rule (s.20.5 L4). Labels, never money: no builder, quote, check or order reads
// them, and only the log parser may import this file (A4); the ids appear nowhere else in src/ (A8). Pure.
//
// Both are MEDIUM (VERIFIED_FACTS s.19): each id was seen live as an invoked, executable program and publishes an
// on-chain Anchor IDL naming itself; DFlow's own docs could not be read (proxy), OKX's id is self-described only.
import { address, type Address } from '../core/solana.ts';

export const ROUTER_LABELS = Object.freeze({
  /** DFlow's aggregator: on-chain IDL `swap_orchestrator`, "DFlow Aggregator program"; Helius and Bitquery agree. */
  dflow: address('DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH'),
  /** The router whose on-chain IDL is named "OKX: DEX Router" (self-description only). */
  'okx-router': address('proVF4pMXVaYqmy4NjniPh4pqKNfMmsihgd4wdkCX3u'),
} satisfies Readonly<Record<string, Address>>);

/** A router the parser names by label. */
export type RouterLabel = keyof typeof ROUTER_LABELS;
