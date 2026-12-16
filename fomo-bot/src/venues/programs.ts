// The programs Phase 3 reads by id (PHASE3_DESIGN s.5.2, step 3b): the log parser names a frame by these and calls any
// other program 'other' without keeping its id. Each id is public and on the fixture scan's allowlist with its source
// (VERIFIED_FACTS s.3, pump.fun and PumpSwap; token programs; Jupiter v6). Here, in venues/, because ingest/, safety/,
// fomo/ and execution/ may all import venues/ (ARCHITECTURE s.2), while fomo/addresses.ts is FOMO's own (A4, A8).
// chain/rpc.ts keeps its own copy of the Token-2022 id: chain/ imports only core/.
import { address, type Address } from '../core/solana.ts';

export const PROGRAMS = Object.freeze({
  pump: address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'),
  pumpswap: address('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'),
  'pump-fees': address('pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ'),
  'spl-token': address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  'token-2022': address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'),
  system: address('11111111111111111111111111111111'),
  ata: address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
  'jupiter-v6': address('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'),
} satisfies Readonly<Record<string, Address>>);

/** A program the parser names. */
export type KnownProgram = keyof typeof PROGRAMS;

/**
 * The wrapped SOL mint (PHASE3_DESIGN s.19.3): a mint, not a program, so beside PROGRAMS and not in it. The PumpSwap
 * sell pays out in it, and the sells' quote accounts are its ATAs.
 */
export const WSOL = address('So11111111111111111111111111111111111111112');
