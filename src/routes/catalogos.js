const { Router } = require('express');
const { query } = require('../db');

const router = Router();

// GET /api/catalogos -> todo lo precargado por seed.sql (para llenar selects del frontend)
router.get('/catalogos', async (_req, res) => {
  const [terminales, rutas, escalas, servicios, descuentos, autobuses, conductores, andenes] = await Promise.all([
    query('SELECT * FROM terminal ORDER BY id_terminal'),
    query('SELECT * FROM ruta WHERE activa ORDER BY id_ruta'),
    query(`SELECT e.*, t.nombre AS terminal, t.ciudad
             FROM escala_ruta e JOIN terminal t USING (id_terminal)
            ORDER BY e.id_ruta, e.orden`),
    query('SELECT * FROM tipo_servicio ORDER BY id_tipo_servicio'),
    query('SELECT * FROM descuento ORDER BY id_descuento'),
    query(`SELECT a.*, ts.nombre AS tipo_servicio
             FROM autobus a JOIN tipo_servicio ts USING (id_tipo_servicio)
            ORDER BY a.numero_economico`),
    query(`SELECT c.*, (c.fecha_vencimiento_licencia >= CURRENT_DATE) AS licencia_vigente
             FROM conductor c WHERE activo ORDER BY id_conductor`),
    query(`SELECT a.*, t.nombre AS terminal, t.ciudad
             FROM anden a JOIN terminal t USING (id_terminal)
            ORDER BY a.id_terminal, a.numero`),
  ]);

  const rutasConEscalas = rutas.rows.map((r) => ({
    ...r,
    escalas: escalas.rows.filter((e) => e.id_ruta === r.id_ruta),
  }));

  res.json({
    terminales: terminales.rows,
    rutas: rutasConEscalas,
    tipos_servicio: servicios.rows,
    descuentos: descuentos.rows,
    autobuses: autobuses.rows,
    conductores: conductores.rows,
    andenes: andenes.rows,
  });
});

module.exports = router;
