/** The only place API and webhook JSON shapes are built. */

/** C7: every timestamp leaves the API as ISO-8601 ending in Z. */
export function isoOrNull(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/** A8: user never carries password_hash or tokens. */
export function serializeUser(u: { id: string; email: string; name: string; created_at: Date }) {
  return { id: u.id, email: u.email, name: u.name, created_at: u.created_at.toISOString() };
}
