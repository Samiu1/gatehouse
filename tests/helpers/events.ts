import type { FastifyInstance } from 'fastify';
import { testPool } from './app.js';
import { bearer, seedOrg, seedUser, type TestUser } from './fixtures.js';

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export const EVENT_BODY = {
  title: 'Launch Night',
  description: 'Doors at 6',
  timezone: 'America/Toronto',
  starts_at_local: '2027-06-10T19:00',
  ends_at_local: '2027-06-10T22:00',
};

export const TICKET_BODY = { name: 'General', price_cents: 2500, quantity: 100 };

export function caller(getApp: () => FastifyInstance) {
  return (method: Method, url: string, u?: TestUser, body?: unknown) =>
    getApp().inject({
      method,
      url,
      headers: {
        ...(u ? bearer(u) : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { payload: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
}

/** Owner, staff, outsider and one org. */
export async function seedTenant() {
  const owner = await seedUser();
  const staff = await seedUser();
  const outsider = await seedUser();
  const orgId = await seedOrg([
    { user: owner, role: 'owner' },
    { user: staff, role: 'staff' },
  ]);
  return { owner, staff, outsider, orgId, base: `/api/orgs/${orgId}/events` };
}

export async function setStatus(eventId: string, status: 'draft' | 'published' | 'cancelled') {
  await testPool().query('UPDATE events SET status = $2 WHERE id = $1', [eventId, status]);
}

/** A published event with the given ticket types, created through the API. */
export async function seedPublishedEvent(
  getApp: () => FastifyInstance,
  ticketTypes: Record<string, unknown>[] = [TICKET_BODY],
  eventOver: Record<string, unknown> = {},
) {
  const call = caller(getApp);
  const t = await seedTenant();
  const event = (await call('POST', t.base, t.owner, { ...EVENT_BODY, ...eventOver })).json().event;
  const tts: { id: string; price_cents: number }[] = [];
  for (const body of ticketTypes) {
    const res = await call('POST', `${t.base}/${event.id}/ticket-types`, t.owner, { ...TICKET_BODY, ...body });
    if (res.statusCode !== 201) throw new Error(res.body);
    tts.push(res.json().ticket_type);
  }
  await call('POST', `${t.base}/${event.id}/publish`, t.owner);
  return { ...t, event, tts };
}
