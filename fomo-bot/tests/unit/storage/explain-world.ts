// Real-shaped orders for the readers that explain a trade (storage/repo-explain.ts) and for /why (app/owner.ts): rows
// written with raw SQL, as the migration tests do (the writers have their own tests). Moved out of repo-explain.test.ts in
// step 8h part 2 so the owner's handler is tested on the same rows.
import type { Db, SqlParam } from '../../../src/storage/sqlite.ts';
import { TEST_NOW } from './helpers.ts';

export const T = BigInt(TEST_NOW);
export const HEX = (n: number): string => n.toString(16).padStart(64, '0');
export const PS = (n: number): string => `ps_${n.toString(16).padStart(32, '0')}`;
export const OR = (n: number): string => `or_${n.toString(16).padStart(32, '0')}`;
export const MINT = 'JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG';
/** Position n's mint. */
export const mintOf = (n: number): string => `${MINT.slice(0, 40)}${n}`.slice(0, 44);

export const write = (db: Db, sql: string, ...params: SqlParam[]): number => db.transaction((tx) => tx.run(sql, ...params));

const INSERT_VERSION = "INSERT INTO config_versions (id, created_at, author, values_json, changed_json, undo_to) VALUES (1, ?, 'default', '{}', '[]', NULL)";
const INSERT_POSITION =
  "INSERT INTO positions (id, mint, strategy, mode, status, opened_at, max_spend, p95_exit_cost, updated_at) VALUES (?, ?, 'crowdflow', 'paper', 'opening', ?, '50000000', '400000', ?)";
const OPEN_POSITION = "UPDATE positions SET status = 'open', max_spend = NULL, token_units = '1000000', cost_basis = '50625000', bought = '50000000', venue_fees = '625000', network_fees = '65000', updated_at = ? WHERE id = ?";
const INSERT_INTENT =
  "INSERT INTO intents (id, kind, mode, strategy, mint, position_id, size_hint, confidence_bps, exit_seq, fraction_bps, urgency, created_at, inputs_as_of, reasons_json, inputs_json) VALUES (?, ?, 'paper', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
const INSERT_DECISION =
  'INSERT INTO risk_decisions (intent_id, at, approved, stage, reasons_json, size, limited_by, binding, slot, config_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1000, 1)';
const INSERT_TOKEN =
  "INSERT INTO approvals (token_id, intent_id, position_id, mode, kind, reduce_only, plan_hash, max_spend, min_out, quote_slot, expires_at_slot, issued_at, consumed_at, consumed_slot) VALUES (?, ?, ?, 'paper', ?, ?, ?, ?, '1000', 1000, 1025, ?, ?, 1010)";
const INSERT_ORDER =
  "INSERT INTO orders (id, intent_id, token_id, position_id, mode, kind, status, plan_hash, plan_json, in_amount, min_out, max_spend, quote_slot, created_at, updated_at) VALUES (?, ?, ?, ?, 'paper', ?, 'approved', ?, '{}', ?, '1000', ?, 1000, ?, ?)";
const ORDER_STATUS = 'UPDATE orders SET status = ?, updated_at = ? WHERE id = ?';
const INSERT_FILL =
  "INSERT INTO fills (order_id, position_id, kind, status, in_amount, out_amount, venue_fee, tip, rent_paid, rent_refunded, network_fee, fill_slot, latency_ms, seed, cost_multiplier, at) VALUES (?, ?, ?, ?, ?, ?, ?, '0', ?, '0', ?, ?, 2400, ?, 1, ?)";
const INSERT_ATTEMPT = "INSERT INTO attempts (order_id, n, at, read_slot, outcome, base_fee, priority_fee, quoted_out, roll_bps, p_fail_bps) VALUES (?, ?, ?, 1004, ?, '5000', '60000', '1000000', 1234, 2000)";
const INSERT_COST = 'INSERT INTO cost_lines (order_id, seq, kind, lamports) VALUES (?, ?, ?, ?)';

/**
 * Position n with its buy order OR(n): landed (one failed attempt, then a landed one) or failed. Version 1 when none is
 * there. `venueRent`: rent a venue keeps, booked inside the landed fill's network fee with its own cost line.
 */
export function buy(db: Db, n: number, landed = true, venueRent = 0n): void {
  if (db.get('SELECT count(*) AS n FROM config_versions')?.['n'] === 0n) {
    write(db, INSERT_VERSION, T);
  }
  const at = T + BigInt(n);
  write(db, INSERT_POSITION, PS(n), mintOf(n), at, at);
  write(db, INSERT_INTENT, `en_${HEX(n).slice(-40)}`, 'entry', 'crowdflow', mintOf(n), PS(n), 'normal', 7_000n, null, null, null, at, at, '["flow-up","fresh"]', '{"buyers":12,"label":"wave","ratioBps":15000}');
  write(db, INSERT_DECISION, `en_${HEX(n).slice(-40)}`, at, 1n, null, '[]', '50000000', 'per-trade', null);
  write(db, INSERT_TOKEN, `tk_${HEX(n).slice(-32)}`, `en_${HEX(n).slice(-40)}`, PS(n), 'buy', 0n, HEX(1), '50000000', at, at);
  write(db, INSERT_ORDER, OR(n), `en_${HEX(n).slice(-40)}`, `tk_${HEX(n).slice(-32)}`, PS(n), 'buy', HEX(1), '50000000', '50000000', at, at);
  write(db, ORDER_STATUS, 'submitted', at, OR(n));
  write(db, ORDER_STATUS, landed ? 'landed' : 'failed', at + 1n, OR(n));
  if (landed) {
    write(db, INSERT_FILL, OR(n), PS(n), 'buy', 'landed', '50000000', '1000000', '625000', '2039280', (130_000n + venueRent).toString(), 1_004n, `sd_${HEX(n).slice(-32)}`, at + 1n);
    write(db, INSERT_ATTEMPT, OR(n), 1n, at, 'rolled-fail');
    write(db, INSERT_ATTEMPT, OR(n), 2n, at, 'landed');
    ['base-fee', 'priority-fee', 'base-fee', 'priority-fee', 'venue-fee', 'rent-paid'].forEach((kind, i) =>
      write(db, INSERT_COST, OR(n), BigInt(i + 1), kind, kind === 'venue-fee' ? '625000' : kind === 'rent-paid' ? '2039280' : kind === 'base-fee' ? '5000' : '60000'),
    );
    if (venueRent > 0n) {
      write(db, INSERT_COST, OR(n), 7n, 'venue-rent', venueRent.toString());
    }
    write(db, OPEN_POSITION, at + 1n, PS(n));
  } else {
    write(db, INSERT_FILL, OR(n), PS(n), 'buy', 'failed', '0', '0', '0', '0', '65000', null, `sd_${HEX(n).slice(-32)}`, at + 1n);
    write(db, INSERT_ATTEMPT, OR(n), 1n, at, 'rolled-fail');
    write(db, INSERT_COST, OR(n), 1n, 'base-fee', '5000');
    write(db, INSERT_COST, OR(n), 2n, 'priority-fee', '60000');
  }
}

/** An exit (a sell) of position n, after its landed buy, still waiting: no fill. Its `k`-th exit (0 to 999) by its own ids. */
export function sell(db: Db, n: number, k = 0): string {
  const i = 100 + n + 1_000 * k;
  const at = T + BigInt(i);
  const intent = `ex_${HEX(i).slice(-40)}`;
  write(db, INSERT_INTENT, intent, 'exit', null, mintOf(n), PS(n), null, null, BigInt(k), 10_000n, 'protective', at, at, '["stop-loss"]', '{}');
  write(db, INSERT_DECISION, intent, at, 1n, null, '[]', null, null, null);
  write(db, INSERT_TOKEN, `tk_${HEX(i).slice(-32)}`, intent, PS(n), 'sell', 1n, HEX(2), '200000', at, at);
  write(db, INSERT_ORDER, OR(i), intent, `tk_${HEX(i).slice(-32)}`, PS(n), 'sell', HEX(2), '1000000', '200000', at, at);
  return OR(i);
}
