import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUser } from '../http/auth.js';
import { parseCsv } from '../http/csvParse.js';
import { AppError } from '../http/errors.js';
import { loadAccess, loadVisibleEvent } from '../services/access.js';
import { importAttendees, readImportFile } from '../services/attendeeImport.js';

type EventParams = { orgId: string; eventId: string };

/** CI6: 1 MB. */
export const IMPORT_MAX_BYTES = 1_048_576;
const bad = (message: string) => new AppError('validation_error', message);
const tooLarge = () => new AppError('payload_too_large', `The file must be at most ${IMPORT_MAX_BYTES} bytes`);

/**
 * CI1, CI6: the first file part named `file`, at most IMPORT_MAX_BYTES (413).
 * Anything that is not a well-formed multipart body with that part is 400.
 * Read only after the 401/404 guards, so nothing is buffered for strangers.
 */
async function readFilePart(req: FastifyRequest): Promise<Buffer> {
  if (!req.isMultipart()) throw bad('Body must be multipart/form-data with a file field');
  let file: Buffer | null = null;
  try {
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      const data = await part.toBuffer();
      if (part.fieldname === 'file' && file === null) file = data;
    }
  } catch (err) {
    if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge();
    throw bad('Malformed multipart body');
  }
  if (file === null) throw bad('A file field is required');
  return file;
}

/** CI2: UTF-8 only (400 otherwise); a leading BOM is dropped by the decoder. */
function decodeUtf8(file: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(file);
  } catch {
    throw bad('The file must be UTF-8');
  }
}

export async function attendeeImportRoutes(app: FastifyInstance): Promise<void> {
  // Scoped to this plugin: every other route still answers multipart with 400 (D2).
  await app.register(multipart, {
    throwFileSizeLimit: true,
    limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 10, fieldSize: 1024, parts: 20, headerPairs: 50 },
  });

  app.post<{ Params: EventParams }>('/orgs/:orgId/events/:eventId/attendees/import', async (req) => {
    const access = await loadAccess(app.pool, req.params.orgId, requireUser(req).id);
    const event = await loadVisibleEvent(app.pool, access, req.params.eventId);
    const parsed = parseCsv(decodeUtf8(await readFilePart(req)));
    if (parsed === null) throw bad('The file is not valid CSV: a quoted field is never closed');
    const file = readImportFile(parsed.records, parsed.malformed);
    return importAttendees(app.pool, event.id, file, app.config.orderHoldSeconds);
  });
}
