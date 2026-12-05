import { AppError } from '../http/errors.js';
import { requireInt, requireString } from '../http/validate.js';
import type { EventFields } from '../services/events.js';
import type { TicketTypeFields } from '../services/ticketTypes.js';
import { canonicalZone, isIanaZone, parseUtcTimestamp } from '../time.js';

type Body = Record<string, unknown>;

export const EVENT_KEYS = ['title', 'description', 'timezone', 'starts_at_local', 'ends_at_local', 'team_id'] as const;
export const TICKET_TYPE_KEYS = [
  'name', 'price_cents', 'quantity', 'max_per_order', 'sales_start', 'sales_end',
] as const;

const DEFAULT_MAX_PER_ORDER = 10;

function requireZone(body: Body): string {
  const zone = body.timezone;
  if (typeof zone !== 'string' || !isIanaZone(zone)) {
    throw new AppError('validation_error', 'timezone must be an IANA time zone name');
  }
  return canonicalZone(zone);
}

function requireLocal(body: Body, field: 'starts_at_local' | 'ends_at_local'): string {
  if (typeof body[field] !== 'string') throw new AppError('validation_error', `${field} must be a string`);
  return body[field];
}

const eventReaders: { [K in keyof EventFields]: (b: Body) => EventFields[K] } = {
  title: (b) => requireString(b, 'title', { min: 1, max: 200, trim: true }),
  description: (b) => requireString(b, 'description', { min: 0, max: 5000, trim: true }),
  timezone: requireZone,
  // Format and DST are checked against the merged time zone in the service.
  starts_at_local: (b) => requireLocal(b, 'starts_at_local'),
  ends_at_local: (b) => requireLocal(b, 'ends_at_local'),
};

/** T3: omitted or null both mean "no bound" (D41). */
function readSales(body: Body, field: 'sales_start' | 'sales_end'): Date | null {
  return body[field] === undefined || body[field] === null ? null : parseUtcTimestamp(body[field], field);
}

const ticketTypeReaders: { [K in keyof TicketTypeFields]: (b: Body) => TicketTypeFields[K] } = {
  name: (b) => requireString(b, 'name', { min: 1, max: 200, trim: true }),
  price_cents: (b) => requireInt(b, 'price_cents', 0, 100_000_000),
  quantity: (b) => requireInt(b, 'quantity', 1, 1_000_000),
  max_per_order: (b) => requireInt(b, 'max_per_order', 1, 1000),
  sales_start: (b) => readSales(b, 'sales_start'),
  sales_end: (b) => readSales(b, 'sales_end'),
};

/** Validate only the keys that were sent (PATCH). */
function readSent<T>(body: Body, readers: { [K in keyof T]: (b: Body) => T[K] }): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(readers) as (keyof T)[]) {
    if (body[key as string] !== undefined) out[key] = readers[key](body);
  }
  return out;
}

export const eventPatch = (body: Body) => readSent<EventFields>(body, eventReaders);
export const ticketTypePatch = (body: Body) => readSent<TicketTypeFields>(body, ticketTypeReaders);

/** Everything but description is required on create; description defaults to empty (D40). */
export function eventCreate(body: Body): EventFields {
  return {
    title: eventReaders.title(body),
    description: body.description === undefined ? '' : eventReaders.description(body),
    timezone: eventReaders.timezone(body),
    starts_at_local: eventReaders.starts_at_local(body),
    ends_at_local: eventReaders.ends_at_local(body),
  };
}

export function ticketTypeCreate(body: Body): TicketTypeFields {
  return {
    name: ticketTypeReaders.name(body),
    price_cents: ticketTypeReaders.price_cents(body),
    quantity: ticketTypeReaders.quantity(body),
    max_per_order:
      body.max_per_order === undefined ? DEFAULT_MAX_PER_ORDER : ticketTypeReaders.max_per_order(body),
    sales_start: ticketTypeReaders.sales_start(body),
    sales_end: ticketTypeReaders.sales_end(body),
  };
}

/** AD6: team_id is a string or null; undefined means "not sent". Unknown, malformed or other-org ids are 404 later (C8). */
export function readTeamId(body: Body): string | null | undefined {
  const v = body.team_id;
  if (v === undefined || v === null) return v;
  if (typeof v !== 'string') throw new AppError('validation_error', 'team_id must be a string or null');
  return v;
}
