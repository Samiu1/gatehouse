import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http/auth.js';
import { parseCsv } from '../http/csvParse.js';
import { AppError } from '../http/errors.js';
import { readFilePart, registerMultipart } from '../http/multipart.js';
import { loadAccess, loadVisibleEvent } from '../services/access.js';
import { importAttendees, readImportFile } from '../services/attendeeImport.js';

type EventParams = { orgId: string; eventId: string };

/** CI6: 1 MB. */
export const IMPORT_MAX_BYTES = 1_048_576;
const bad = (message: string) => new AppError('validation_error', message);

/** CI2: UTF-8 only (400 otherwise); a leading BOM is dropped by the decoder. */
function decodeUtf8(file: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(file);
  } catch {
    throw bad('The file must be UTF-8');
  }
}

export async function attendeeImportRoutes(app: FastifyInstance): Promise<void> {
  await registerMultipart(app, IMPORT_MAX_BYTES);

  app.post<{ Params: EventParams }>('/orgs/:orgId/events/:eventId/attendees/import', async (req) => {
    const access = await loadAccess(app.pool, req.params.orgId, requireUser(req).id);
    const event = await loadVisibleEvent(app.pool, access, req.params.eventId);
    const parsed = parseCsv(decodeUtf8(await readFilePart(req, IMPORT_MAX_BYTES)));
    if (parsed === null) throw bad('The file is not valid CSV: a quoted field is never closed');
    const file = readImportFile(parsed.records, parsed.malformed);
    return importAttendees(app.pool, event.id, file, app.config.orderHoldSeconds);
  });
}
