import type { Pool } from '../db/pool.js';
import type { Cursor } from '../http/pagination.js';

export interface LedgerRow {
  id: string;
  seq: number;
  org_id: string;
  order_id: string;
  type: 'payment' | 'refund';
  amount_cents: number;
  created_at: Date;
}

/**
 * AD11: owners see the whole org (ledTeams null); leads only entries for
 * orders of events they lead. The join is added only when filtering, so the
 * owner path stays on the (org_id, ...) indexes. The fragment is fixed text.
 */
function scopeSql(ledTeams: string[] | null): string {
  return ledTeams === null
    ? 'AND $2::text[] IS NULL'
    : `AND EXISTS (SELECT 1 FROM orders o JOIN events e ON e.id = o.event_id
                    WHERE o.id = le.order_id AND e.team_id = ANY($2::text[]))`;
}

/** L1: one keyset page, oldest first. Fetches limit + 1. */
export async function listLedger(pool: Pool, orgId: string, ledTeams: string[] | null, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<LedgerRow>(
    `SELECT le.id, le.seq, le.org_id, le.order_id, le.type, le.amount_cents, le.created_at FROM ledger_entries le
      WHERE le.org_id = $1 ${scopeSql(ledTeams)}
        AND ($3::timestamptz IS NULL OR (le.created_at, le.seq) > ($3::timestamptz, $4::bigint))
      ORDER BY le.created_at, le.seq LIMIT $5`,
    [orgId, ledTeams, after?.createdAt ?? null, after?.seq ?? 0, limit + 1],
  );
  return rows;
}

/** L1, L3: summed in SQL in one statement (one snapshot), over the same scope as the list. */
export async function ledgerSummary(pool: Pool, orgId: string, ledTeams: string[] | null) {
  const { rows } = await pool.query<{ gross: number; refunded: number }>(
    `SELECT COALESCE(sum(le.amount_cents) FILTER (WHERE le.type = 'payment'), 0)::bigint AS gross,
            COALESCE(sum(le.amount_cents) FILTER (WHERE le.type = 'refund'), 0)::bigint AS refunded
       FROM ledger_entries le WHERE le.org_id = $1 ${scopeSql(ledTeams)}`,
    [orgId, ledTeams],
  );
  const { gross, refunded } = rows[0] as { gross: number; refunded: number };
  return { gross_cents: gross, refunded_cents: refunded, net_cents: gross - refunded };
}
