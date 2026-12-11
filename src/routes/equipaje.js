const { Router } = require('express');
const { query, tx } = require('../db');
const { notFound, badRequest } = require('../errors');
const { toInt, requireFields } = require('../util');

const router = Router();
const ESTADOS = ['DOCUMENTADO', 'EN_TRANSITO', 'DESCARGADO', 'ENTREGADO', 'DEVOLUCION_PENDIENTE', 'DEVUELTO'];

async function detalleEquipaje(id) {
  const e = await query(
    `SELECT e.*, b.folio, b.estado AS estado_boleto, p.nombre || ' ' || p.apellidos AS pasajero
       FROM equipaje e JOIN boleto b USING (id_boleto) JOIN pasajero p USING (id_pasajero)
      WHERE e.id_equipaje = $1`, [id]);
  if (!e.rows.length) throw notFound('Equipaje');
  const h = await query('SELECT * FROM historial_equipaje WHERE id_equipaje = $1 ORDER BY id_historial', [id]);
  return { ...e.rows[0], historial: h.rows };
}

// GET /api/equipaje?talon=TAL-...  |  ?corrida=ID   -> búsqueda
router.get('/', async (req, res) => {
  if (req.query.talon) {
    const r = await query('SELECT id_equipaje FROM equipaje WHERE codigo_talon = $1', [String(req.query.talon).trim().toUpperCase()]);
    if (!r.rows.length) throw notFound('Equipaje');
    return res.json([await detalleEquipaje(r.rows[0].id_equipaje)]);
  }
  const params = [];
  let where = '';
  if (req.query.corrida) {
    params.push(toInt(req.query.corrida, 'corrida'));
    where = 'WHERE e.id_corrida = $1';
  }
  const { rows } = await query(
    `SELECT e.*, b.folio, p.nombre || ' ' || p.apellidos AS pasajero
       FROM equipaje e JOIN boleto b USING (id_boleto) JOIN pasajero p USING (id_pasajero)
       ${where} ORDER BY e.id_equipaje DESC LIMIT 100`, params);
  res.json(rows);
});

// GET /api/equipaje/:id  -> detalle + historial de auditoría
router.get('/:id', async (req, res) => {
  res.json(await detalleEquipaje(toInt(req.params.id, 'id')));
});

// ---------------------------------------------------------------------
// [8] PATCH /api/equipaje/:id/estado  -> trg_after_update_equipaje
// body: { estado, codigo_talon?, observacion? }
// Para ENTREGADO, la API marca validado_por_talon = TRUE y fecha_entrega
// sólo si el talón presentado coincide; si no, el trigger bloquea la entrega.
// ---------------------------------------------------------------------
router.patch('/:id/estado', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  requireFields(req.body, ['estado']);
  const estado = String(req.body.estado).toUpperCase();
  if (!ESTADOS.includes(estado)) throw badRequest(`estado debe ser uno de: ${ESTADOS.join(', ')}.`);
  const observacion = req.body.observacion ? String(req.body.observacion).slice(0, 200) : null;

  await tx(async (client) => {
    const r = await client.query('SELECT * FROM equipaje WHERE id_equipaje = $1 FOR UPDATE', [id]);
    if (!r.rows.length) throw notFound('Equipaje');
    const pieza = r.rows[0];
    if (pieza.estado === estado) throw badRequest(`La pieza ya está en estado ${estado}.`);

    let validado = pieza.validado_por_talon;
    let entregarAhora = false;
    if (estado === 'ENTREGADO') {
      const talon = String(req.body.codigo_talon || '').trim().toUpperCase();
      validado = talon !== '' && talon === pieza.codigo_talon;
      entregarAhora = validado;
    }

    // UPDATE -> trg_after_update_equipaje valida la entrega y audita el cambio en historial_equipaje
    await client.query(
      `UPDATE equipaje
          SET estado = $2,
              validado_por_talon = $3,
              fecha_entrega = CASE WHEN $4 THEN CURRENT_TIMESTAMP ELSE fecha_entrega END,
              observacion_estado = $5
        WHERE id_equipaje = $1`,
      [id, estado, validado, entregarAhora, observacion]);
  });

  res.json({
    ok: true,
    trigger: 'trg_after_update_equipaje',
    mensaje: `Equipaje ${id} actualizado a ${estado}; el cambio quedó auditado en historial_equipaje.`,
    equipaje: await detalleEquipaje(id),
  });
});

module.exports = router;
