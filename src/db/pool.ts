import pg from 'pg';

export type Pool = pg.Pool;
export type Tx = pg.PoolClient;

const INT8_OID = 20;
const POOL_MAX = 20;

// BIGINT (seq, cents, counts) fits safely in a JS number for this app's ranges.
pg.types.setTypeParser(INT8_OID, (v: string) => Number(v));

export function createPool(connectionString: string, max = POOL_MAX): Pool {
  return new pg.Pool({ connectionString, max, connectionTimeoutMillis: 5000 });
}

/** Run fn in one transaction. Rolls back on any error and rethrows it. */
export async function withTx<T>(pool: Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
