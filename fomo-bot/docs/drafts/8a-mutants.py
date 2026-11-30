# Planted-bug set for step 8a (D14), for `python3 ops/mutate.py docs/drafts/8a-mutants.py` from fomo-bot/.
# Written 2026-11-30, NOT RUN YET. Delete this file in the commit that records the run (TEST_PLAN s.3).
# Each mutant: (file, old text that occurs exactly once, new text, label).
R = 'src/storage/repo-settle.ts'
B = 'src/storage/repo-book.ts'
S = 'src/app/snapshot.ts'
Q = 'src/storage/sqlite.ts'
M = 'src/storage/migrations.ts'
F = 'src/storage/repo-flags.ts'
A = 'src/storage/repo-audit.ts'
V = 'src/storage/schema-v2.ts'

TESTS = [
    'tests/unit/storage/repo-settle.test.ts',
    'tests/unit/storage/schema-v2.test.ts',
    'tests/unit/storage/sqlite.test.ts',
    'tests/unit/storage/migrations.test.ts',
    'tests/unit/storage/repo-flags.test.ts',
    'tests/unit/storage/repo-owner.test.ts',
    'tests/unit/storage/repo-audit.test.ts',
    'tests/unit/app/snapshot.test.ts',
    'tests/unit/app/storage-boot.test.ts',
    'tests/architecture/import-graph.test.ts',
]

MUTANTS = [
    (R, "AND status = 'approved'\";", "\";", 'submit: no approved guard in the SQL'),
    (R, "const LAND = \"UPDATE orders SET status = 'landed'", "const LAND = \"UPDATE orders SET status = 'failed'", 'LAND writes failed'),
    (R, "WHERE mode = 'paper' AND sol = ?\";", "WHERE mode = 'paper' AND sol >= ?\";", 'SOL compare-and-set loosened'),
    (R, "if (readAccount(tx, 'paper').sol !== s.solBefore) {", "if (false) {", 'SOL precondition dropped'),
    (R, "landed: Object.freeze(['open>open', 'open>exiting', 'open>closed'] as const)", "landed: Object.freeze(['open>open', 'open>closed'] as const)", 'a sell cannot make exiting'),
    (R, "not: Object.freeze(['opening>closed'] as const)", "not: Object.freeze(['opening>closed', 'opening>opening'] as const)", 'a failed buy may stay opening'),
    (R, "not: Object.freeze(['open>open'] as const)", "not: Object.freeze(['open>open', 'open>exiting'] as const)", 'a failed sell may make exiting'),
    (R, " || next.mint !== stored.mint", "", 'mint identity dropped'),
    (R, "if (at < stored.openedAt) {", "if (at < stored.openedAt - 1) {", 'booking time off by one'),
    (R, "(next.status === 'closed' ? at : null)", "(next.status === 'closed' ? next.closedAt : null)", 'any closing time'),
    (R, "if (sumOf(lines, ...kinds) !== want) {", "if (sumOf(lines, ...kinds) > want) {", 'line sums only bounded'),
    (R, "['base-fee', 'priority-fee', 'venue-rent']", "['base-fee', 'priority-fee']", 'venue rent not a network cost'),
    (R, "attempts.length > MAX_ATTEMPTS", "attempts.length > MAX_ATTEMPTS + 1", 'four attempts'),
    (R, "a.n !== i + 1", "a.n < 1", 'attempt numbering unchecked'),
    (R, "lands ? landedAt !== attempts.length - 1 : landedAt !== -1", "lands ? landedAt === -1 : landedAt !== -1", 'a landed attempt anywhere'),
    (R, "base !== sumOf(lines, 'base-fee') || ", "", 'base fees unchecked'),
    (R, "if (readFill(tx, orderId) !== null) {", "if (false) {", 'duplicate unchecked'),
    (R, "if (order.status !== 'submitted') {", "if (order.status === 'landed') {", 'an approved order settles'),
    (R, "if (order.mode !== 'paper') {\n    throw bad('only a paper order is settled here", "if (false) {\n    throw bad('only a paper order is settled here", 'a live order settles'),
    (R, "if (order.kind !== fill.kind) {", "if (false) {", 'kind unchecked'),
    (R, "order.positionId !== positionId || ", "", "the order's position unchecked"),
    (R, "status = 'open', max_spend = NULL, ", "status = 'open', ", 'spend not cleared'),
    (R, "${MONEY_SET}, updated_at = ? WHERE id = ? AND status = 'open'`;\nconst EXITING_TO_EXITING", "${MONEY_SET}, updated_at = ? WHERE id = ? AND status = 'exiting'`;\nconst EXITING_TO_EXITING", 'open>closed from exiting'),
    (R, "if (order.mode !== 'paper') {\n    throw bad('only a paper order is submitted here", "if (false) {\n    throw bad('only a paper order is submitted here", 'a live order submitted'),
    (R, "if (order.status !== 'approved') {\n    return false;", "if (order.status === 'landed') {\n    return false;", 'submitted twice'),
    (R, "fillSlot: r['fill_slot'] === null ? null :", "fillSlot: r['fill_slot'] === undefined ? null :", 'a null fill slot read'),
    (R, "ORDER BY at, order_id", "ORDER BY order_id DESC", 'fills newest first'),
    (R, "    ['tip', fill.tip, ['tip']],\n", "", 'tip lines unchecked'),
    (R, "if (fill.latencyMs > MAX_LATENCY_MS) {", "if (fill.latencyMs > MAX_LATENCY_MS + 1) {", 'latency cap off by one'),
    (R, "costLines.forEach((l, i) => {", "costLines.slice(1).forEach((l, i) => {", 'first cost line dropped'),
    (R, "intParam(i + 1), codeParam(l.kind)", "intParam(i + 2), codeParam(l.kind)", 'cost lines numbered from 2'),
    (R, "'rent paid', fill.rentPaid, ['rent-paid']", "'rent paid', fill.rentPaid, ['rent-paid', 'rent-refunded']", 'a refund counted as rent paid'),
    (R, "case 'exiting>exiting':\n      return tx.run(EXITING_TO_EXITING", "case 'exiting>exiting':\n      return tx.run(EXITING_TO_CLOSED", 'a failed close closes'),
    (B, "WHERE o.mode = ? ORDER BY f.order_id", "WHERE o.mode = ? OR 1 = 1 ORDER BY f.order_id", 'settled orders of both modes'),
    (S, "settledOrders: new Set(settledOrders),", "settledOrders: new Set<string>(),", 'the ledger drops the settled orders'),
    (S, "settledOrders: new Set(settledOrders),", "settledOrders,", "the ledger shares the book's set"),
    (Q, "o.copy ? 'delete' : 'wal'", "o.copy ? 'wal' : 'wal'", 'a copy wants WAL'),
    (Q, "if (copy && !readOnly) {", "if (false) {", 'a writable copy'),
    (Q, "typeof copy !== 'boolean'", "typeof copy === 'symbol'", 'copy option unchecked'),
    (M, " && copy.get('SELECT max(version) AS v FROM schema_migrations')?.['v'] === BigInt(from)", "", "the copy's version unchecked"),
    (M, "problems.length === 0 && ", "", "the copy's problems ignored"),
    (M, "      checkCopy(backup, from);\n", "", 'no copy check'),
    (F, "  appendEngineAudit(tx, at, 'engine:pause-set');\n", "", 'a pause without its row'),
    (A, "  'engine:pause-set',\n", "", 'pause-set not an engine action'),
    (V, "newest.action = 'engine:pause-set'", "newest.action = 'engine:pause-sat'", "a tripwire's action name"),
    (V, "order_id TEXT NOT NULL PRIMARY KEY REFERENCES orders (id),\n  position_id", "order_id TEXT NOT NULL REFERENCES orders (id),\n  position_id", 'the fill primary key dropped'),
]
