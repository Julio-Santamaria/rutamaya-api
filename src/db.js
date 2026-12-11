const { Pool, types } = require('pg');

// TIMESTAMP (sin zona) se devuelve tal cual ("2026-12-10 08:00:00") para que
// el frontend muestre la hora local de la terminal sin conversiones de zona.
types.setTypeParser(1114, (v) => v);
types.setTypeParser(1082, (v) => v); // DATE -> "YYYY-MM-DD"
// NUMERIC -> number, BIGINT (COUNT) -> number
types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));
types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)));

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'rutamaya',
  password: process.env.PGPASSWORD || 'rutamaya',
  database: process.env.PGDATABASE || 'rutamaya',
  max: 10,
});

/** Ejecuta fn dentro de una transacción (BEGIN / COMMIT / ROLLBACK). */
async function tx(fn) {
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

const query = (text, params) => pool.query(text, params);

module.exports = { pool, tx, query };
