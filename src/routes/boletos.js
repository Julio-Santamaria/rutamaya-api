const crypto = require('crypto');
const { Router } = require('express');
const { query, tx } = require('../db');
const { notFound, badRequest, conflict } = require('../errors');
const { toInt, requireFields, texto } = require('../util');

const router = Router();
const METODOS = ['EFECTIVO', 'TARJETA', 'TRANSFERENCIA'];

const codigo = (n) => crypto.randomBytes(8).toString('base64').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, n).padEnd(n, '7');

async function detalleBoleto(id) {
  const b = await query(
    `SELECT b.*, s.numero AS asiento, s.ubicacion, p.nombre, p.apellidos, p.email, p.telefono,
            d.codigo AS descuento, d.porcentaje AS porcentaje_descuento,
            c.estado AS estado_corrida, c.id_ruta, c.id_tipo_servicio,
            r.codigo AS ruta_codigo, r.nombre AS ruta_nombre, ts.nombre AS tipo_servicio,
            a.numero_economico,
            torig.nombre AS origen, tdest.nombre AS destino,
            torig.id_terminal AS id_terminal_origen, tdest.id_terminal AS id_terminal_destino,
            io.hora_salida_prog AS salida_origen, idd.hora_llegada_prog AS llegada_destino
       FROM boleto b
       JOIN asiento s         ON s.id_asiento = b.id_asiento
       JOIN autobus a         ON a.id_autobus = s.id_autobus
       JOIN pasajero p        ON p.id_pasajero = b.id_pasajero
       LEFT JOIN descuento d  ON d.id_descuento = b.id_descuento
       JOIN corrida c         ON c.id_corrida = b.id_corrida
       JOIN ruta r            ON r.id_ruta = c.id_ruta
       JOIN tipo_servicio ts  ON ts.id_tipo_servicio = c.id_tipo_servicio
       JOIN escala_ruta eo    ON eo.id_ruta = c.id_ruta AND eo.orden = b.orden_escala_origen
       JOIN escala_ruta ed    ON ed.id_ruta = c.id_ruta AND ed.orden = b.orden_escala_destino
       JOIN terminal torig    ON torig.id_terminal = eo.id_terminal
       JOIN terminal tdest    ON tdest.id_terminal = ed.id_terminal
       JOIN itinerario_corrida io  ON io.id_corrida = c.id_corrida AND io.orden = b.orden_escala_origen
       JOIN itinerario_corrida idd ON idd.id_corrida = c.id_corrida AND idd.orden = b.orden_escala_destino
      WHERE b.id_boleto = $1`, [id]);
  if (!b.rows.length) throw notFound('Boleto');

  const [pagos, historial, equipaje] = await Promise.all([
    query('SELECT * FROM pago WHERE id_boleto = $1 ORDER BY id_pago', [id]),
    query(`SELECT h.*, sa.numero AS numero_asiento_anterior, sn.numero AS numero_asiento_nuevo
             FROM historial_boleto h
             LEFT JOIN asiento sa ON sa.id_asiento = h.id_asiento_anterior
             LEFT JOIN asiento sn ON sn.id_asiento = h.id_asiento_nuevo
            WHERE h.id_boleto = $1 ORDER BY h.id_historial`, [id]),
    query('SELECT * FROM equipaje WHERE id_boleto = $1 ORDER BY id_equipaje', [id]),
  ]);
  return { ...b.rows[0], pagos: pagos.rows, historial: historial.rows, equipaje: equipaje.rows };
}

/**
 * Ejecuta un INSERT/UPDATE de boleto. El trigger trg_before_boleto_traslape (texto del PDF)
 * menciona el id interno del asiento; aquí se reemplaza por el número que ve el pasajero.
 */
async function escribirBoleto(client, sql, params, idAsiento) {
  const { rows } = await client.query('SELECT numero FROM asiento WHERE id_asiento = $1', [idAsiento]);
  const numero = rows[0]?.numero;
  try {
    return await client.query(sql, params);
  } catch (err) {
    if (err.code === 'P0001' && numero) {
      err.message = err.message.replace(`asiento ${idAsiento} `, `asiento ${numero} `);
    }
    throw err;
  }
}

/** Busca el id_asiento por número dentro de la unidad activa de la corrida. */
async function asientoDeCorrida(client, idCorrida, numero) {
  const { rows } = await client.query(
    `SELECT s.id_asiento FROM asignacion_unidad au
       JOIN asiento s ON s.id_autobus = au.id_autobus
      WHERE au.id_corrida = $1 AND au.estado_asignacion = 'ASIGNADA' AND s.numero = $2`, [idCorrida, numero]);
  if (!rows.length) throw badRequest(`El asiento ${numero} no existe en la unidad asignada a la corrida ${idCorrida}.`);
  return rows[0].id_asiento;
}

async function validarTramo(client, corrida, o, d) {
  if (d <= o) throw badRequest('La escala destino debe ser posterior a la escala origen.');
  const { rows } = await client.query('SELECT MAX(orden) AS ultima FROM escala_ruta WHERE id_ruta = $1', [corrida.id_ruta]);
  if (o < 1 || d > rows[0].ultima) throw badRequest(`El tramo ${o}->${d} no existe en la ruta (escalas 1 a ${rows[0].ultima}).`);
}

// ---------------------------------------------------------------------
// GET /api/boletos/:ref   (ref = id numérico o folio "RM-XXXXXX")
// ---------------------------------------------------------------------
router.get('/:ref', async (req, res) => {
  const ref = String(req.params.ref).trim();
  let id;
  if (/^\d+$/.test(ref)) id = Number(ref);
  else {
    const r = await query('SELECT id_boleto FROM boleto WHERE folio = $1', [ref.toUpperCase()]);
    if (!r.rows.length) throw notFound('Boleto');
    id = r.rows[0].id_boleto;
  }
  res.json(await detalleBoleto(id));
});

// ---------------------------------------------------------------------
// [5] POST /api/boletos  -> trg_before_boleto_traslape (INSERT)
// body: { id_corrida, numero_asiento, orden_origen, orden_destino,
//         pasajero: { nombre, apellidos, email?, telefono? },
//         codigo_descuento?, metodo_pago? }
// ---------------------------------------------------------------------
router.post('/', async (req, res) => {
  requireFields(req.body, ['id_corrida', 'numero_asiento', 'orden_origen', 'orden_destino', 'pasajero']);
  const idCorrida = toInt(req.body.id_corrida, 'id_corrida');
  const numero = toInt(req.body.numero_asiento, 'numero_asiento');
  const o = toInt(req.body.orden_origen, 'orden_origen');
  const d = toInt(req.body.orden_destino, 'orden_destino');
  const nombre = texto(req.body.pasajero?.nombre, 'pasajero.nombre', 60);
  const apellidos = texto(req.body.pasajero?.apellidos, 'pasajero.apellidos', 80);
  const email = req.body.pasajero?.email ? String(req.body.pasajero.email).trim().slice(0, 120) : null;
  const telefono = req.body.pasajero?.telefono ? String(req.body.pasajero.telefono).trim().slice(0, 20) : null;
  const metodo = String(req.body.metodo_pago || 'EFECTIVO').toUpperCase();
  if (!METODOS.includes(metodo)) throw badRequest(`metodo_pago debe ser uno de: ${METODOS.join(', ')}.`);

  const idBoleto = await tx(async (client) => {
    // Bloqueo de la corrida: serializa ventas concurrentes de la misma corrida
    const c = await client.query('SELECT * FROM corrida WHERE id_corrida = $1 FOR UPDATE', [idCorrida]);
    if (!c.rows.length) throw notFound('Corrida');
    const corrida = c.rows[0];
    if (corrida.estado !== 'PROGRAMADA') throw conflict(`La corrida ${idCorrida} está ${corrida.estado}; no admite ventas.`);
    await validarTramo(client, corrida, o, d);

    const idAsiento = await asientoDeCorrida(client, idCorrida, numero);

    const desc = await client.query('SELECT * FROM descuento WHERE codigo = $1',
      [String(req.body.codigo_descuento || 'NINGUNO').toUpperCase()]);
    if (!desc.rows.length) throw badRequest('Código de descuento inválido.');
    const descuento = desc.rows[0];

    const pr = await client.query('SELECT fn_precio_tramo($1, $2, $3::smallint, $4::smallint) AS precio',
      [corrida.id_ruta, corrida.id_tipo_servicio, o, d]);
    const precioBase = pr.rows[0].precio;
    const montoDesc = Math.round(precioBase * descuento.porcentaje) / 100;
    const precioFinal = Math.round((precioBase - montoDesc) * 100) / 100;

    const pas = await client.query(
      'INSERT INTO pasajero (nombre, apellidos, email, telefono) VALUES ($1, $2, $3, $4) RETURNING id_pasajero',
      [nombre, apellidos, email, telefono]);

    // INSERT -> trg_before_boleto_traslape valida que el asiento no esté ocupado en el tramo
    const ins = await escribirBoleto(client,
      `INSERT INTO boleto (folio, id_corrida, id_asiento, id_pasajero, id_descuento,
                           orden_escala_origen, orden_escala_destino,
                           precio_base, monto_descuento, precio_final, estado)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'CONFIRMADO') RETURNING id_boleto`,
      [`RM-${codigo(6)}`, idCorrida, idAsiento, pas.rows[0].id_pasajero, descuento.id_descuento,
       o, d, precioBase, montoDesc, precioFinal], idAsiento);

    await client.query(
      `INSERT INTO pago (id_boleto, tipo, metodo, monto, referencia) VALUES ($1, 'COBRO', $2, $3, 'Venta en taquilla web')`,
      [ins.rows[0].id_boleto, metodo, precioFinal]);
    return ins.rows[0].id_boleto;
  });

  const boleto = await detalleBoleto(idBoleto);
  res.status(201).json({
    ok: true,
    trigger: 'trg_before_boleto_traslape',
    mensaje: `Boleto ${boleto.folio} vendido: asiento ${boleto.asiento}, ${boleto.origen} → ${boleto.destino}.`,
    boleto,
  });
});

// ---------------------------------------------------------------------
// [6] PATCH /api/boletos/:id/cambiar-asiento  -> trg_before_boleto_traslape (UPDATE)
// body: { numero_asiento?, orden_origen?, orden_destino?, metodo_pago? }
// ---------------------------------------------------------------------
router.patch('/:id/cambiar-asiento', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  const metodo = String(req.body.metodo_pago || 'EFECTIVO').toUpperCase();
  if (!METODOS.includes(metodo)) throw badRequest(`metodo_pago debe ser uno de: ${METODOS.join(', ')}.`);

  const cambio = await tx(async (client) => {
    const b = await client.query('SELECT * FROM boleto WHERE id_boleto = $1 FOR UPDATE', [id]);
    if (!b.rows.length) throw notFound('Boleto');
    const boleto = b.rows[0];
    if (!['EMITIDO', 'CONFIRMADO'].includes(boleto.estado)) throw conflict(`El boleto está ${boleto.estado}; no puede modificarse.`);

    const c = await client.query('SELECT * FROM corrida WHERE id_corrida = $1 FOR UPDATE', [boleto.id_corrida]);
    const corrida = c.rows[0];
    if (corrida.estado !== 'PROGRAMADA') throw conflict(`La corrida está ${corrida.estado}; no admite cambios.`);

    const o = req.body.orden_origen ? toInt(req.body.orden_origen, 'orden_origen') : boleto.orden_escala_origen;
    const d = req.body.orden_destino ? toInt(req.body.orden_destino, 'orden_destino') : boleto.orden_escala_destino;
    await validarTramo(client, corrida, o, d);
    const idAsiento = req.body.numero_asiento
      ? await asientoDeCorrida(client, boleto.id_corrida, toInt(req.body.numero_asiento, 'numero_asiento'))
      : boleto.id_asiento;

    if (idAsiento === boleto.id_asiento && o === boleto.orden_escala_origen && d === boleto.orden_escala_destino) {
      throw badRequest('No hay cambios: el asiento y el tramo son los mismos.');
    }

    // Recalcular precio si cambió el tramo
    const pr = await client.query(
      `SELECT fn_precio_tramo($1, $2, $3::smallint, $4::smallint) AS base,
              COALESCE((SELECT porcentaje FROM descuento WHERE id_descuento = $5), 0) AS pct`,
      [corrida.id_ruta, corrida.id_tipo_servicio, o, d, boleto.id_descuento]);
    const base = pr.rows[0].base;
    const montoDesc = Math.round(base * pr.rows[0].pct) / 100;
    const final = Math.round((base - montoDesc) * 100) / 100;

    // UPDATE -> trg_before_boleto_traslape revalida la ocupación del nuevo asiento/tramo
    await escribirBoleto(client,
      `UPDATE boleto SET id_asiento = $2, orden_escala_origen = $3, orden_escala_destino = $4,
                         precio_base = $5, monto_descuento = $6, precio_final = $7
        WHERE id_boleto = $1`, [id, idAsiento, o, d, base, montoDesc, final], idAsiento);

    const diferencia = Math.round((final - boleto.precio_final) * 100) / 100;
    if (diferencia !== 0) {
      await client.query(
        `INSERT INTO pago (id_boleto, tipo, metodo, monto, referencia) VALUES ($1, $2, $3, $4, 'Diferencia por cambio de tramo')`,
        [id, diferencia > 0 ? 'COBRO' : 'REEMBOLSO', metodo, Math.abs(diferencia)]);
    }
    return { diferencia };
  });

  const boleto = await detalleBoleto(id);
  res.json({
    ok: true,
    trigger: 'trg_before_boleto_traslape',
    mensaje: `Boleto ${boleto.folio} reubicado al asiento ${boleto.asiento} (${boleto.origen} → ${boleto.destino}).` +
      (cambio.diferencia ? ` Diferencia ${cambio.diferencia > 0 ? 'cobrada' : 'reembolsada'}: $${Math.abs(cambio.diferencia).toFixed(2)}.` : ''),
    diferencia: cambio.diferencia,
    boleto,
  });
});

// ---------------------------------------------------------------------
// (extra) PATCH /api/boletos/:id/cambiar-corrida  -> cambio de HORARIO
// body: { id_corrida_nueva, numero_asiento, metodo_pago? }
// Mueve el boleto a otra corrida que pase por las mismas terminales de origen y
// destino (puede ser otro día, otra hora, otra ruta u otro servicio).
// El UPDATE de id_corrida/id_asiento vuelve a pasar por trg_before_boleto_traslape.
// ---------------------------------------------------------------------
router.patch('/:id/cambiar-corrida', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  requireFields(req.body, ['id_corrida_nueva', 'numero_asiento']);
  const idNueva = toInt(req.body.id_corrida_nueva, 'id_corrida_nueva');
  const numero = toInt(req.body.numero_asiento, 'numero_asiento');
  const metodo = String(req.body.metodo_pago || 'EFECTIVO').toUpperCase();
  if (!METODOS.includes(metodo)) throw badRequest(`metodo_pago debe ser uno de: ${METODOS.join(', ')}.`);

  const cambio = await tx(async (client) => {
    const b = await client.query(
      `SELECT b.*, eo.id_terminal AS term_origen, ed.id_terminal AS term_destino
         FROM boleto b
         JOIN corrida c      ON c.id_corrida = b.id_corrida
         JOIN escala_ruta eo ON eo.id_ruta = c.id_ruta AND eo.orden = b.orden_escala_origen
         JOIN escala_ruta ed ON ed.id_ruta = c.id_ruta AND ed.orden = b.orden_escala_destino
        WHERE b.id_boleto = $1 FOR UPDATE OF b`, [id]);
    if (!b.rows.length) throw notFound('Boleto');
    const boleto = b.rows[0];
    if (!['EMITIDO', 'CONFIRMADO'].includes(boleto.estado)) throw conflict(`El boleto está ${boleto.estado}; no puede modificarse.`);
    if (boleto.id_corrida === idNueva) throw badRequest('El boleto ya pertenece a esa corrida; usa el cambio de asiento.');

    // Bloquear ambas corridas siempre en el mismo orden (por id) para evitar interbloqueos
    const ids = [boleto.id_corrida, idNueva].sort((x, y) => x - y);
    const cs = await client.query('SELECT * FROM corrida WHERE id_corrida = ANY($1) ORDER BY id_corrida FOR UPDATE', [ids]);
    const actual = cs.rows.find((c) => c.id_corrida === boleto.id_corrida);
    const nueva = cs.rows.find((c) => c.id_corrida === idNueva);
    if (!nueva) throw notFound('Corrida nueva');
    if (actual.estado !== 'PROGRAMADA') throw conflict(`Tu corrida actual está ${actual.estado}; ya no admite cambios.`);
    if (nueva.estado !== 'PROGRAMADA') throw conflict(`La corrida ${idNueva} está ${nueva.estado}; no admite ventas.`);

    // La corrida nueva debe pasar por el mismo origen y luego por el mismo destino
    const esc = await client.query(
      `SELECT eo.orden AS o, ed.orden AS d
         FROM escala_ruta eo JOIN escala_ruta ed ON ed.id_ruta = eo.id_ruta AND ed.orden > eo.orden
        WHERE eo.id_ruta = $1 AND eo.id_terminal = $2 AND ed.id_terminal = $3`,
      [nueva.id_ruta, boleto.term_origen, boleto.term_destino]);
    if (!esc.rows.length) throw conflict(`La corrida ${idNueva} no cubre el mismo origen y destino del boleto.`);
    const { o, d } = esc.rows[0];

    const idAsiento = await asientoDeCorrida(client, idNueva, numero);

    // Recalcular tarifa (puede cambiar el servicio) conservando el descuento del pasajero
    const pr = await client.query(
      `SELECT fn_precio_tramo($1, $2, $3::smallint, $4::smallint) AS base,
              COALESCE((SELECT porcentaje FROM descuento WHERE id_descuento = $5), 0) AS pct`,
      [nueva.id_ruta, nueva.id_tipo_servicio, o, d, boleto.id_descuento]);
    const base = pr.rows[0].base;
    const montoDesc = Math.round(base * pr.rows[0].pct) / 100;
    const final = Math.round((base - montoDesc) * 100) / 100;

    // UPDATE -> trg_before_boleto_traslape valida el asiento en la nueva corrida
    await escribirBoleto(client,
      `UPDATE boleto SET id_corrida = $2, id_asiento = $3, orden_escala_origen = $4, orden_escala_destino = $5,
                         precio_base = $6, monto_descuento = $7, precio_final = $8
        WHERE id_boleto = $1`, [id, idNueva, idAsiento, o, d, base, montoDesc, final], idAsiento);

    // El equipaje aún no cargado viaja con el pasajero a la nueva corrida
    const eq = await client.query(
      `UPDATE equipaje SET id_corrida = $2 WHERE id_boleto = $1 AND estado = 'DOCUMENTADO'`, [id, idNueva]);

    const diferencia = Math.round((final - boleto.precio_final) * 100) / 100;
    if (diferencia !== 0) {
      await client.query(
        `INSERT INTO pago (id_boleto, tipo, metodo, monto, referencia) VALUES ($1, $2, $3, $4, $5)`,
        [id, diferencia > 0 ? 'COBRO' : 'REEMBOLSO', metodo, Math.abs(diferencia),
         `Diferencia por cambio de horario (corrida ${boleto.id_corrida} -> ${idNueva})`]);
    }
    return { diferencia, piezas_movidas: eq.rowCount, corrida_anterior: boleto.id_corrida };
  });

  const boleto = await detalleBoleto(id);
  res.json({
    ok: true,
    trigger: 'trg_before_boleto_traslape',
    mensaje: `Boleto ${boleto.folio} cambiado de la corrida ${cambio.corrida_anterior} a la ${boleto.id_corrida} ` +
      `(sale ${boleto.salida_origen.slice(0, 16)}, asiento ${boleto.asiento}).` +
      (cambio.diferencia ? ` Diferencia ${cambio.diferencia > 0 ? 'cobrada' : 'reembolsada'}: $${Math.abs(cambio.diferencia).toFixed(2)}.` : '') +
      (cambio.piezas_movidas ? ` ${cambio.piezas_movidas} pieza(s) de equipaje también se movieron.` : ''),
    ...cambio,
    boleto,
  });
});

// ---------------------------------------------------------------------
// (extra) PATCH /api/boletos/:id/cancelar  -> cancelación individual con reembolso parcial
//   >= 24 h antes de la salida: 90 %   |   entre 2 y 24 h: 50 %   |   < 2 h: sin reembolso
// ---------------------------------------------------------------------
router.patch('/:id/cancelar', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  const resultado = await tx(async (client) => {
    const b = await client.query(
      `SELECT b.*, io.hora_salida_prog,
              EXTRACT(EPOCH FROM (io.hora_salida_prog - LOCALTIMESTAMP)) / 3600.0 AS horas_para_salida
         FROM boleto b
         JOIN itinerario_corrida io ON io.id_corrida = b.id_corrida AND io.orden = b.orden_escala_origen
        WHERE b.id_boleto = $1 FOR UPDATE OF b`, [id]);
    if (!b.rows.length) throw notFound('Boleto');
    const boleto = b.rows[0];
    if (!['EMITIDO', 'CONFIRMADO'].includes(boleto.estado)) throw conflict(`El boleto ya está ${boleto.estado}.`);

    const horas = boleto.horas_para_salida;
    const pct = horas >= 24 ? 90 : horas >= 2 ? 50 : 0;
    const pagado = await client.query(
      `SELECT COALESCE(SUM(CASE WHEN tipo = 'COBRO' THEN monto ELSE -monto END), 0) AS neto,
              (SELECT metodo FROM pago WHERE id_boleto = $1 AND tipo = 'COBRO' ORDER BY id_pago LIMIT 1) AS metodo
         FROM pago WHERE id_boleto = $1`, [id]);
    const reembolso = Math.round(pagado.rows[0].neto * pct) / 100;

    await client.query(
      `UPDATE boleto SET estado = 'CANCELADO', fecha_cancelacion = CURRENT_TIMESTAMP WHERE id_boleto = $1`, [id]);
    await client.query(
      `UPDATE equipaje SET estado = 'DEVOLUCION_PENDIENTE', observacion_estado = 'Boleto cancelado por el pasajero'
        WHERE id_boleto = $1 AND estado = 'DOCUMENTADO'`, [id]);
    if (reembolso > 0) {
      await client.query(
        `INSERT INTO pago (id_boleto, tipo, metodo, monto, referencia) VALUES ($1, 'REEMBOLSO', $2, $3, $4)`,
        [id, pagado.rows[0].metodo || 'EFECTIVO', reembolso, `Reembolso parcial ${pct}%`]);
    }
    return { porcentaje_reembolso: pct, monto_reembolsado: reembolso };
  });

  res.json({
    ok: true,
    mensaje: `Boleto cancelado. Reembolso del ${resultado.porcentaje_reembolso}%: $${resultado.monto_reembolsado.toFixed(2)}.`,
    ...resultado,
    boleto: await detalleBoleto(id),
  });
});

// ---------------------------------------------------------------------
// [7] POST /api/boletos/:id/equipaje  -> documenta una pieza (estado DOCUMENTADO + talón)
// body: { descripcion, peso_kg }
// ---------------------------------------------------------------------
router.post('/:id/equipaje', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  const descripcion = texto(req.body.descripcion, 'descripcion', 200);
  const peso = Number(req.body.peso_kg);
  if (!Number.isFinite(peso) || peso <= 0 || peso > 50) throw badRequest('peso_kg debe estar entre 0.1 y 50 kg.');

  const pieza = await tx(async (client) => {
    const b = await client.query(
      `SELECT b.*, c.estado AS estado_corrida FROM boleto b JOIN corrida c USING (id_corrida) WHERE b.id_boleto = $1`, [id]);
    if (!b.rows.length) throw notFound('Boleto');
    const boleto = b.rows[0];
    if (!['EMITIDO', 'CONFIRMADO'].includes(boleto.estado)) throw conflict(`El boleto está ${boleto.estado}; no se puede documentar equipaje.`);
    if (!['PROGRAMADA', 'EN_RUTA'].includes(boleto.estado_corrida)) throw conflict(`La corrida está ${boleto.estado_corrida}.`);

    const ins = await client.query(
      `INSERT INTO equipaje (id_boleto, id_corrida, codigo_talon, descripcion, peso_kg)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [id, boleto.id_corrida, `TAL-${boleto.id_corrida}-${codigo(5)}`, descripcion, peso]);
    return { ...ins.rows[0], folio: boleto.folio };
  });

  res.status(201).json({
    ok: true,
    mensaje: `Pieza documentada con talón ${pieza.codigo_talon} (estado ${pieza.estado}).`,
    equipaje: pieza,
  });
});

module.exports = router;
