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
