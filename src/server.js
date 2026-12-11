const express = require('express');
const cors = require('cors');
const { pool } = require('./db');
const { errorHandler } = require('./errors');

const app = express();
app.use(cors());
app.use(express.json());
app.use((req, _res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

// Bitácora sencilla de peticiones
app.use((req, _res, next) => {
  if (req.path.startsWith('/api')) console.log(`${new Date().toISOString()} ${req.method} ${req.originalUrl}`);
  next();
});

app.get('/api/health', async (_req, res) => {
  const { rows } = await pool.query('SELECT NOW() AS ahora, current_database() AS bd');
  res.json({ ok: true, ...rows[0] });
});

app.use('/api', require('./routes/catalogos'));
app.use('/api/corridas', require('./routes/corridas'));
app.use('/api/boletos', require('./routes/boletos'));
app.use('/api/equipaje', require('./routes/equipaje'));

app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: 'Endpoint no encontrado.' }));
app.use(errorHandler);

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`API RutaMaya escuchando en el puerto ${PORT}`));
