import type { FastifyInstance } from 'fastify';
import { AppError } from '../http/errors.js';

/** C3: 200 only when the DB answers. The server listens only after migrations. */
export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', async (req) => {
    try {
      await app.pool.query('SELECT 1');
    } catch (err) {
      req.log.error({ err }, 'health check failed');
      throw new AppError('service_unavailable', 'Database unavailable');
    }
    return { status: 'ok' };
  });
}
