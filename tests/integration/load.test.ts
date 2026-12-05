import { afterAll, describe, expect, it } from 'vitest';
import { closeTestPool, testPool } from '../helpers/app.js';

afterAll(closeTestPool);

describe('LOAD-1 indexes', () => {
  it('LOAD-1: every ON DELETE CASCADE foreign key has an index leading with its column', async () => {
    // Without one, each cascaded parent row scans the whole child table (O(n^2) deletes).
    const { rows } = await testPool().query<{ tbl: string; col: string }>(
      `SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND c.confdeltype = 'c'
          AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1])`,
    );
    expect(rows).toEqual([]);
  });
});
