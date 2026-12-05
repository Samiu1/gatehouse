/** The only place API and webhook JSON shapes are built. */

/** C7: every timestamp leaves the API as ISO-8601 ending in Z. */
export function isoOrNull(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}
