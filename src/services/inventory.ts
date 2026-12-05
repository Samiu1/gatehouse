/**
 * The inventory equation (ARCHITECTURE, invariant 4), written once.
 * consumed = valid and checked-in tickets + quantities held by live pending orders.
 * Uses statement_timestamp(), not now(): inside a transaction now() is frozen at BEGIN,
 * so holds that expired while the transaction waited for a lock would still count.
 */
export function consumedSql(ticketTypeId: string): string {
  // ticketTypeId is a column reference chosen by the caller in code, never user input.
  return `(
    (SELECT count(*) FROM tickets t
      WHERE t.ticket_type_id = ${ticketTypeId} AND t.status IN ('valid', 'checked_in'))
    + (SELECT COALESCE(sum(oi.quantity), 0) FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
        WHERE oi.ticket_type_id = ${ticketTypeId} AND o.status = 'pending' AND o.expires_at > statement_timestamp())
  )::int`;
}
