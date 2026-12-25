import { Pool } from 'pg';
import { loadDbConfig } from './config.js';

const pool = new Pool(loadDbConfig());

export function query(text, params) {
  return pool.query(text, params);
}

export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export function close() {
  return pool.end();
}

export default { pool, query, withTransaction, close };
