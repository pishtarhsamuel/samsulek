// FOMO's own on-chain infrastructure (PHASE3_DESIGN s.3, s.20.1; VERIFIED_FACTS s.1 rows 1 to 3): its trade marker,
// its signer and fee payer, and its fee account. FOMO's, not its users': no user's address is ever written anywhere
// (D13). RESTRICTED (A4): fomo/, ingest/ and app/ only; the three literals appear only in this file (A8). Pure.
import { address, type Address } from '../core/solana.ts';

export const FOMO = Object.freeze({
  /** The trade marker: a Jito anti-sandwich tag in every FOMO trade, no real account (U19, C35). */
  marker: address('jitodontfront1111111111111111111TradeonFomo'),
  /** FOMO's signer and fee payer (FOMO's own key). */
  signer: address('AgmLJBMDCqWynYnQiPCuj9ewsNNsBJXyzoUhD9LJzN51'),
  /** FOMO's fee account (a USDC token account of FOMO's). */
  feeAccount: address('HrTf9CzXR1dRH4Sof5QrpmGWwpwAf3qZzwCsEjQpXcSq'),
} satisfies Readonly<Record<string, Address>>);

/** What the stream subscribes to (C35): the marker only. 3g sets it; 3h subscribes it, never twice. */
export const STREAM_LOGS: readonly Address[] = Object.freeze([FOMO.marker]);
