/** The only place API and webhook JSON shapes are built. */

/** C7: every timestamp leaves the API as ISO-8601 ending in Z. */
export function isoOrNull(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/** A8: user never carries password_hash or tokens. */
export function serializeUser(u: { id: string; email: string; name: string; created_at: Date }) {
  return { id: u.id, email: u.email, name: u.name, created_at: u.created_at.toISOString() };
}

interface OrgRow {
  id: string;
  name: string;
  slug: string;
  created_at: Date;
}

/** M1, M4: org shape. GET /api/orgs adds the caller's role (M3). */
export function serializeOrg(o: OrgRow) {
  return { id: o.id, name: o.name, slug: o.slug, created_at: o.created_at.toISOString() };
}

/** M5-M7: a membership as {user, role}. */
export function serializeMember(m: {
  user_id: string;
  email: string;
  name: string;
  user_created_at: Date;
  role: string;
}) {
  return {
    user: serializeUser({ id: m.user_id, email: m.email, name: m.name, created_at: m.user_created_at }),
    role: m.role,
  };
}

export interface EventShape {
  id: string;
  org_id: string;
  team_id: string | null;
  title: string;
  description: string;
  timezone: string;
  starts_at_local: string;
  ends_at_local: string;
  starts_at: Date;
  ends_at: Date;
  status: string;
  has_cover: boolean;
  created_at: Date;
}

/** E1, CV: local times as sent (D13); cover_url is null until a cover exists. */
export function serializeEvent(e: EventShape) {
  return {
    id: e.id,
    org_id: e.org_id,
    team_id: e.team_id,
    title: e.title,
    description: e.description,
    timezone: e.timezone,
    starts_at_local: e.starts_at_local,
    ends_at_local: e.ends_at_local,
    starts_at: e.starts_at.toISOString(),
    ends_at: e.ends_at.toISOString(),
    status: e.status,
    cover_url: e.has_cover ? `/api/events/${e.id}/cover` : null,
    created_at: e.created_at.toISOString(),
  };
}

/** T1, T4, W6: remaining from the inventory equation, less units owed to people on the waitlist. */
export function serializeTicketType(t: {
  id: string;
  event_id: string;
  name: string;
  price_cents: number;
  quantity: number;
  consumed: number;
  waiting?: number;
  max_per_order: number;
  sales_start: Date | null;
  sales_end: Date | null;
  created_at: Date;
}) {
  return {
    id: t.id,
    event_id: t.event_id,
    name: t.name,
    price_cents: t.price_cents,
    quantity: t.quantity,
    remaining: Math.max(0, t.quantity - t.consumed - (t.waiting ?? 0)),
    max_per_order: t.max_per_order,
    sales_start: isoOrNull(t.sales_start),
    sales_end: isoOrNull(t.sales_end),
    created_at: t.created_at.toISOString(),
  };
}

export interface OrderShape {
  id: string;
  user_id: string;
  event_id: string;
  items: { ticket_type_id: string; quantity: number; unit_price_cents: number }[];
  total_cents: number;
  status: string;
  expires_at: Date | null;
  card_last4: string | null;
  created_at: Date;
}

/** O8, X1: a pending order past expires_at is shown as expired even before the sweeper runs. */
export function serializeOrder(o: OrderShape, now: Date = new Date()) {
  const expired = o.status === 'pending' && o.expires_at !== null && o.expires_at <= now;
  return {
    id: o.id,
    user_id: o.user_id,
    event_id: o.event_id,
    items: o.items.map((i) => ({
      ticket_type_id: i.ticket_type_id,
      quantity: i.quantity,
      unit_price_cents: i.unit_price_cents,
    })),
    total_cents: o.total_cents,
    status: expired ? 'expired' : o.status,
    expires_at: isoOrNull(o.expires_at),
    card_last4: o.card_last4,
    created_at: o.created_at.toISOString(),
  };
}

export interface TicketShape {
  id: string;
  order_id: string | null;
  event_id: string;
  ticket_type_id: string;
  holder_email: string;
  holder_name: string;
  code: string;
  status: string;
  checked_in_at: Date | null;
  created_at: Date;
}

/** P5, D20: codes appear only where the holder or buyer sees them; never in webhooks. */
export function serializeTicket(t: TicketShape) {
  return {
    id: t.id,
    order_id: t.order_id,
    event_id: t.event_id,
    ticket_type_id: t.ticket_type_id,
    holder_email: t.holder_email,
    holder_name: t.holder_name,
    code: t.code,
    status: t.status,
    checked_in_at: isoOrNull(t.checked_in_at),
    created_at: t.created_at.toISOString(),
  };
}

/** Addendum A: team object. */
export function serializeTeam(t: { id: string; org_id: string; name: string; parent_team_id: string | null; created_at: Date }) {
  return {
    id: t.id,
    org_id: t.org_id,
    name: t.name,
    parent_team_id: t.parent_team_id,
    created_at: t.created_at.toISOString(),
  };
}

/** R1: refund object. */
export function serializeRefund(r: { id: string; order_id: string; ticket_ids: string[]; amount_cents: number; created_at: Date }) {
  return {
    id: r.id,
    order_id: r.order_id,
    ticket_ids: r.ticket_ids,
    amount_cents: r.amount_cents,
    created_at: r.created_at.toISOString(),
  };
}

/** L1: ledger entry object. */
export function serializeLedgerEntry(e: {
  id: string;
  org_id: string;
  order_id: string;
  type: string;
  amount_cents: number;
  created_at: Date;
}) {
  return {
    id: e.id,
    org_id: e.org_id,
    order_id: e.order_id,
    type: e.type,
    amount_cents: e.amount_cents,
    created_at: e.created_at.toISOString(),
  };
}

/** AT1: an attendee is a ticket with holder and status, never its code. */
export function serializeAttendee(t: TicketShape) {
  const { code: _code, ...rest } = serializeTicket(t);
  return rest;
}

/** H1: webhook object; the secret is never part of it. */
export function serializeWebhook(w: { id: string; url: string; events: string[]; created_at: Date }) {
  return { id: w.id, url: w.url, events: w.events, created_at: w.created_at.toISOString() };
}

/** H8: one delivery attempt. */
export function serializeDelivery(d: {
  id: string;
  webhook_event_id: string;
  event_type: string;
  status_code: number | null;
  created_at: Date;
}) {
  return {
    id: d.id,
    webhook_event_id: d.webhook_event_id,
    event_type: d.event_type,
    status_code: d.status_code,
    created_at: d.created_at.toISOString(),
  };
}
