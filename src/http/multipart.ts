import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

/**
 * Register multipart parsing in the calling plugin's scope only, so every
 * other route still answers multipart with 400 (D2). One file part, at most
 * maxBytes; small text fields only.
 */
export async function registerMultipart(app: FastifyInstance, maxBytes: number): Promise<void> {
  await app.register(multipart, {
    throwFileSizeLimit: true,
    // A part named `file` is the file even without a filename (busboy otherwise wants octet-stream).
    isPartAFile: (field, _type, filename) => field === 'file' || filename !== undefined,
    limits: { fileSize: maxBytes, files: 1, fields: 10, fieldSize: 1024, parts: 20, headerPairs: 50 },
  });
}

/**
 * CI1, CV1: the file part named `file`, over the limit 413, anything that is
 * not a well-formed multipart body with that part 400. Call after the 401/404
 * guards, so nothing is buffered for strangers.
 */
export async function readFilePart(req: FastifyRequest, maxBytes: number): Promise<Buffer> {
  const bad = (message: string) => new AppError('validation_error', message);
  if (!req.isMultipart()) throw bad('Body must be multipart/form-data with a file field');
  let file: Buffer | null = null;
  try {
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      const data = await part.toBuffer();
      if (part.fieldname === 'file' && file === null) file = data;
    }
  } catch (err) {
    if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new AppError('payload_too_large', `The file must be at most ${maxBytes} bytes`);
    }
    throw bad('Malformed multipart body');
  }
  if (file === null) throw bad('A file field is required');
  return file;
}
