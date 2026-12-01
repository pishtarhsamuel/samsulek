// A new pairing code, as the server's terminal makes it (docs/ENGINE_DESIGN.md s.1.1, s.7, s.30; step 8g part 2):
// `fomo pair` draws 8 random bytes, makes the code with telegram/auth.ts pairCodeFrom, shows it on the terminal only,
// and hands this file its sha256 (pairCodeHash). Only cli/ may import this file at runtime (architecture rule): the
// engine and the Telegram loop can never issue a code. The server's own `server:pair-code` row comes first, as the
// newest row of all, and the code names it (migration 3 holds both: one server row makes one code). A new code
// replaces a pending one; while an owner is paired it is a re-pairing, and the owner stays until a claim matches.
import { hexOf } from '../core/encode.ts';
import { appendAuditRow } from './audit-chain.ts';
import { hex64Cell, hex64Param, intCell, intParam, msParam } from './codec.ts';
import { expectChanges, required } from './repo-util.ts';
import { SCHEMA_V3_COPIES } from './schema-v3.ts';
import { StorageError, type Tx } from './sqlite.ts';

export interface NewPairingCode {
  /** An owner was paired: the code replaces them once claimed (s.7: re-pairing only at the server). */
  readonly repair: boolean;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

const READ = 'SELECT owner_id, code_hash FROM telegram_auth WHERE id = 1';
const SET_CODE = 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = 0, code_audit_id = ?, updated_at = ? WHERE id = 1';
const ID_MAX = Number(SCHEMA_V3_COPIES.idMax);

/**
 * Stores a new pairing code's sha256 after the server's own row. Refused, with nothing written, for anything but 32
 * bytes, the pending code's own hash again, or a time the code's expiry cannot follow.
 */
export function newPairingCode(tx: Tx, at: number, codeHash: Uint8Array): NewPairingCode {
  const atParam = msParam(at);
  const expiresAt = at + SCHEMA_V3_COPIES.pairCodeMs;
  const expiresParam = msParam(expiresAt);
  if (!(codeHash instanceof Uint8Array)) {
    throw new StorageError('bad-param', 'expected the sha256 of a pairing code: 32 bytes');
  }
  const hash = hex64Param(hexOf(codeHash)); // 64 hex characters: exactly 32 bytes
  const row = required(tx.get(READ), 'the Telegram owner row');
  const pending = row['code_hash'] === null ? null : hex64Cell(row, 'code_hash');
  const repair = row['owner_id'] === null ? false : intCell(row, 'owner_id', 1, ID_MAX) > 0;
  if (pending === hash) {
    throw new StorageError('bad-param', 'expected a new pairing code, not the pending one again');
  }
  const auditId = appendAuditRow(tx, at, 'owner-server', 'server:pair-code', { repair });
  expectChanges(tx.run(SET_CODE, hash, atParam, expiresParam, intParam(auditId), atParam), 1, 'the pairing code');
  return Object.freeze({ repair, issuedAt: at, expiresAt });
}
