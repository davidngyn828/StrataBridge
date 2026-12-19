import { Pool, types } from 'pg';
import { config } from './config';

// BIGINT (int8) arrives as a string by default. Cent balances stay far below
// 2^53 for this simulation, so parse to number and fail loudly otherwise.
types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`BIGINT out of safe range: ${v}`);
  return n;
});

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });
