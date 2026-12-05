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

/** T1, T4: ticket type with remaining from the inventory equation. */
export function serializeTicketType(t: {
  id: string;
  event_id: string;
  name: string;
  price_cents: number;
  quantity: number;
  consumed: number;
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
    remaining: Math.max(0, t.quantity - t.consumed),
    max_per_order: t.max_per_order,
    sales_start: isoOrNull(t.sales_start),
    sales_end: isoOrNull(t.sales_end),
    created_at: t.created_at.toISOString(),
  };
}
