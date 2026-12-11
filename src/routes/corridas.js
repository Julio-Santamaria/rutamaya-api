const { Router } = require('express');
const { query, tx } = require('../db');
const { notFound, badRequest, conflict } = require('../errors');
const { toInt, requireFields } = require('../util');

const router = Router();

// ---------------------------------------------------------------------
// Consultas reutilizables
// ---------------------------------------------------------------------
const SQL_RESUMEN_CORRIDA = `
  SELECT c.id_corrida, c.estado, c.fecha_hora_salida_prog, c.fecha_hora_llegada_prog,
         c.fecha_hora_salida_real, c.fecha_hora_llegada_real, c.fecha_creacion,
         r.id_ruta, r.codigo AS ruta_codigo, r.nombre AS ruta_nombre,
         ts.id_tipo_servicio, ts.nombre AS tipo_servicio,
         a.id_autobus, a.numero_economico, a.capacidad, a.tipo_licencia_requerida,
         (SELECT COUNT(*) FROM boleto b WHERE b.id_corrida = c.id_corrida
                                         AND b.estado IN ('EMITIDO','CONFIRMADO')) AS boletos_activos,
         (SELECT string_agg(cd.nombre || ' ' || cd.apellidos || ' (' || ac.rol || ')', ', ' ORDER BY ac.rol DESC)
            FROM asignacion_conductor ac JOIN conductor cd USING (id_conductor)
           WHERE ac.id_corrida = c.id_corrida AND ac.estado_asignacion = 'ASIGNADA') AS conductores
    FROM corrida c
    JOIN ruta r           ON r.id_ruta = c.id_ruta
    JOIN tipo_servicio ts ON ts.id_tipo_servicio = c.id_tipo_servicio
    LEFT JOIN asignacion_unidad au ON au.id_corrida = c.id_corrida AND au.estado_asignacion = 'ASIGNADA'
    LEFT JOIN autobus a   ON a.id_autobus = au.id_autobus`;

async function bloquearCorrida(client, id) {
  const { rows } = await client.query('SELECT * FROM corrida WHERE id_corrida = $1 FOR UPDATE', [id]);
  if (!rows.length) throw notFound('Corrida');
  return rows[0];
}

async function unidadActiva(client, idCorrida) {
  const { rows } = await client.query(
    `SELECT a.* FROM asignacion_unidad au JOIN autobus a USING (id_autobus)
      WHERE au.id_corrida = $1 AND au.estado_asignacion = 'ASIGNADA'`, [idCorrida]);
  return rows[0] || null;
}

async function validarAutobusDisponible(client, idAutobus, idTipoServicio, salida, llegada, idCorridaExcluir) {
  const { rows } = await client.query('SELECT * FROM autobus WHERE id_autobus = $1', [idAutobus]);
  if (!rows.length) throw notFound('Autobús');
  const bus = rows[0];
  if (bus.estado_mantenimiento !== 'OPERATIVO') {
    throw conflict(`El autobús ${bus.numero_economico} no está operativo (${bus.estado_mantenimiento}).`);
  }
  if (bus.id_tipo_servicio !== idTipoServicio) {
    throw conflict(`El autobús ${bus.numero_economico} no corresponde al tipo de servicio de la corrida.`);
  }
  const traslape = await client.query(
    `SELECT c.id_corrida FROM asignacion_unidad au JOIN corrida c USING (id_corrida)
      WHERE au.id_autobus = $1 AND au.estado_asignacion = 'ASIGNADA' AND c.estado <> 'CANCELADA'
        AND c.id_corrida <> COALESCE($4, -1)
        AND $2::timestamp < c.fecha_hora_llegada_prog AND $3::timestamp > c.fecha_hora_salida_prog`,
    [idAutobus, salida, llegada, idCorridaExcluir || null]);
  if (traslape.rows.length) {
    throw conflict(`El autobús ${bus.numero_economico} ya opera la corrida ${traslape.rows[0].id_corrida} en ese horario.`);
  }
  return bus;
}

async function detalleCorrida(id) {
  const corrida = await query(`${SQL_RESUMEN_CORRIDA} WHERE c.id_corrida = $1`, [id]);
  if (!corrida.rows.length) throw notFound('Corrida');

  const [itinerario, unidades, conductores, andenes, boletos, equipaje] = await Promise.all([
    query(`SELECT i.*, t.nombre AS terminal, t.ciudad
             FROM itinerario_corrida i
             JOIN escala_ruta e ON e.id_escala_ruta = i.id_escala_ruta
             JOIN terminal t    ON t.id_terminal = e.id_terminal
            WHERE i.id_corrida = $1 ORDER BY i.orden`, [id]),
    query(`SELECT au.*, a.numero_economico, a.placas, a.capacidad
             FROM asignacion_unidad au JOIN autobus a USING (id_autobus)
            WHERE au.id_corrida = $1 ORDER BY au.id_asignacion_unidad`, [id]),
    query(`SELECT ac.*, c.nombre || ' ' || c.apellidos AS conductor, c.tipo_licencia, c.fecha_vencimiento_licencia
             FROM asignacion_conductor ac JOIN conductor c USING (id_conductor)
            WHERE ac.id_corrida = $1 ORDER BY ac.id_asignacion_conductor`, [id]),
    query(`SELECT aa.*, an.numero AS numero_anden, an.tipo_operacion, an.cupo_maximo, t.nombre AS terminal
             FROM asignacion_anden aa
             JOIN anden an   ON an.id_anden = aa.id_anden
             JOIN terminal t ON t.id_terminal = an.id_terminal
            WHERE aa.id_corrida = $1 ORDER BY aa.hora_inicio_prog`, [id]),
    query(`SELECT b.id_boleto, b.folio, b.estado, b.orden_escala_origen, b.orden_escala_destino,
                  b.precio_final, b.fecha_compra, b.fecha_cancelacion, s.numero AS asiento,
                  p.nombre || ' ' || p.apellidos AS pasajero
             FROM boleto b
             JOIN asiento s  ON s.id_asiento = b.id_asiento
             JOIN pasajero p ON p.id_pasajero = b.id_pasajero
            WHERE b.id_corrida = $1 ORDER BY b.id_boleto`, [id]),
    query(`SELECT e.*, b.folio FROM equipaje e JOIN boleto b USING (id_boleto)
            WHERE e.id_corrida = $1 ORDER BY e.id_equipaje`, [id]),
  ]);

  return {
    ...corrida.rows[0],
    itinerario: itinerario.rows,
    asignaciones_unidad: unidades.rows,
    asignaciones_conductor: conductores.rows,
    asignaciones_anden: andenes.rows,
    boletos: boletos.rows,
    equipaje: equipaje.rows,
  };
}

// ---------------------------------------------------------------------
// GET /api/corridas?estado=PROGRAMADA
// ---------------------------------------------------------------------
router.get('/', async (req, res) => {
  const params = [];
  let where = '';
  if (req.query.estado) {
    params.push(String(req.query.estado).toUpperCase());
    where = 'WHERE c.estado = $1';
  }
  const { rows } = await query(`${SQL_RESUMEN_CORRIDA} ${where} ORDER BY c.fecha_hora_salida_prog DESC, c.id_corrida DESC`, params);
  res.json(rows);
});

// ---------------------------------------------------------------------
// GET /api/corridas/buscar?origen=<id_terminal>&destino=<id_terminal>&fecha=YYYY-MM-DD
// Corridas que pasan por origen y luego por destino, con precio y asientos libres en ese tramo.
// ---------------------------------------------------------------------
router.get('/buscar', async (req, res) => {
  const origen = toInt(req.query.origen, 'origen');
  const destino = toInt(req.query.destino, 'destino');
  const fecha = req.query.fecha || null;

  const { rows } = await query(
    `SELECT c.id_corrida, c.estado, r.codigo AS ruta_codigo, r.nombre AS ruta_nombre,
            ts.id_tipo_servicio, ts.nombre AS tipo_servicio,
            a.numero_economico, a.capacidad,
            eo.orden AS orden_origen, ed.orden AS orden_destino,
            io.hora_salida_prog  AS salida_origen,
            idd.hora_llegada_prog AS llegada_destino,
            fn_precio_tramo(c.id_ruta, c.id_tipo_servicio, eo.orden, ed.orden) AS precio,
            a.capacidad - (
              SELECT COUNT(DISTINCT b.id_asiento) FROM boleto b
               WHERE b.id_corrida = c.id_corrida AND b.estado IN ('EMITIDO','CONFIRMADO')
                 AND eo.orden < b.orden_escala_destino AND ed.orden > b.orden_escala_origen
            ) AS asientos_disponibles
       FROM corrida c
       JOIN ruta r            ON r.id_ruta = c.id_ruta
       JOIN tipo_servicio ts  ON ts.id_tipo_servicio = c.id_tipo_servicio
       JOIN escala_ruta eo    ON eo.id_ruta = c.id_ruta AND eo.id_terminal = $1
       JOIN escala_ruta ed    ON ed.id_ruta = c.id_ruta AND ed.id_terminal = $2 AND ed.orden > eo.orden
       JOIN itinerario_corrida io  ON io.id_corrida = c.id_corrida AND io.orden = eo.orden
       JOIN itinerario_corrida idd ON idd.id_corrida = c.id_corrida AND idd.orden = ed.orden
       JOIN asignacion_unidad au   ON au.id_corrida = c.id_corrida AND au.estado_asignacion = 'ASIGNADA'
       JOIN autobus a              ON a.id_autobus = au.id_autobus
      WHERE c.estado = 'PROGRAMADA'
        AND ($3::date IS NULL OR io.hora_salida_prog::date = $3::date)
      ORDER BY io.hora_salida_prog`,
    [origen, destino, fecha]);
  res.json(rows);
});

// ---------------------------------------------------------------------
// GET /api/corridas/:id  (detalle completo)
// ---------------------------------------------------------------------
router.get('/:id', async (req, res) => {
  res.json(await detalleCorrida(toInt(req.params.id, 'id')));
});

// ---------------------------------------------------------------------
// GET /api/corridas/:id/asientos?origen=<orden>&destino=<orden>
// Mapa de asientos con disponibilidad para el tramo solicitado.
// ---------------------------------------------------------------------
router.get('/:id/asientos', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  const o = toInt(req.query.origen, 'origen');
  const d = toInt(req.query.destino, 'destino');
  if (d <= o) throw badRequest('El destino debe ser posterior al origen.');

  const c = await query('SELECT * FROM corrida WHERE id_corrida = $1', [id]);
  if (!c.rows.length) throw notFound('Corrida');

  const { rows } = await query(
    `SELECT s.id_asiento, s.numero, s.fila, s.ubicacion,
            EXISTS (SELECT 1 FROM boleto b
                     WHERE b.id_corrida = $1 AND b.id_asiento = s.id_asiento
                       AND b.estado IN ('EMITIDO','CONFIRMADO')
                       AND $2 < b.orden_escala_destino AND $3 > b.orden_escala_origen) AS ocupado,
            COALESCE((SELECT json_agg(json_build_object('origen', b.orden_escala_origen, 'destino', b.orden_escala_destino)
                                      ORDER BY b.orden_escala_origen)
                        FROM boleto b
                       WHERE b.id_corrida = $1 AND b.id_asiento = s.id_asiento
                         AND b.estado IN ('EMITIDO','CONFIRMADO')), '[]') AS tramos_vendidos
       FROM asignacion_unidad au
       JOIN asiento s ON s.id_autobus = au.id_autobus
      WHERE au.id_corrida = $1 AND au.estado_asignacion = 'ASIGNADA'
      ORDER BY s.numero`, [id, o, d]);

  const precio = await query('SELECT fn_precio_tramo($1, $2, $3::smallint, $4::smallint) AS precio',
    [c.rows[0].id_ruta, c.rows[0].id_tipo_servicio, o, d]);

  res.json({ id_corrida: id, orden_origen: o, orden_destino: d, precio: precio.rows[0].precio, asientos: rows });
});

// ---------------------------------------------------------------------
// [1] POST /api/corridas  -> programa una corrida nueva (dato base dinámico)
// body: { id_ruta, id_tipo_servicio, fecha_hora_salida_prog, id_autobus }
// ---------------------------------------------------------------------
router.post('/', async (req, res) => {
  requireFields(req.body, ['id_ruta', 'id_tipo_servicio', 'fecha_hora_salida_prog', 'id_autobus']);
  const idRuta = toInt(req.body.id_ruta, 'id_ruta');
  const idServicio = toInt(req.body.id_tipo_servicio, 'id_tipo_servicio');
  const idAutobus = toInt(req.body.id_autobus, 'id_autobus');
  const salida = req.body.fecha_hora_salida_prog;

  const id = await tx(async (client) => {
    const ruta = await client.query(
      `SELECT r.*, MAX(e.minutos_desde_origen) AS duracion_min
         FROM ruta r JOIN escala_ruta e USING (id_ruta)
        WHERE r.id_ruta = $1 AND r.activa GROUP BY r.id_ruta`, [idRuta]);
    if (!ruta.rows.length) throw notFound('Ruta');

    const horas = await client.query(
      `SELECT $1::timestamp AS salida, $1::timestamp + make_interval(mins => $2) AS llegada`,
      [salida, ruta.rows[0].duracion_min]);
    const { llegada } = horas.rows[0];

    await validarAutobusDisponible(client, idAutobus, idServicio, horas.rows[0].salida, llegada, null);

    // INSERT en corrida -> trigger auxiliar genera el itinerario por escala
    const ins = await client.query(
      `INSERT INTO corrida (id_ruta, id_tipo_servicio, fecha_hora_salida_prog, fecha_hora_llegada_prog)
       VALUES ($1, $2, $3, $4) RETURNING id_corrida`,
      [idRuta, idServicio, salida, llegada]);
    const idCorrida = ins.rows[0].id_corrida;

    await client.query(
      `INSERT INTO asignacion_unidad (id_corrida, id_autobus, motivo) VALUES ($1, $2, 'Asignación inicial')`,
      [idCorrida, idAutobus]);
    return idCorrida;
  });

  res.status(201).json({ ok: true, mensaje: `Corrida ${id} programada correctamente.`, corrida: await detalleCorrida(id) });
});

// ---------------------------------------------------------------------
// [2] PATCH /api/corridas/:id/cancelar  -> trg_after_cancelar_corrida
// ---------------------------------------------------------------------
router.patch('/:id/cancelar', async (req, res) => {
  const id = toInt(req.params.id, 'id');

  const conteo = async (client) => {
    const { rows } = await client.query(
      `SELECT
         (SELECT COUNT(*) FROM boleto WHERE id_corrida = $1 AND estado IN ('EMITIDO','CONFIRMADO'))            AS boletos_activos,
         (SELECT COUNT(*) FROM boleto WHERE id_corrida = $1 AND estado = 'CANCELADO')                         AS boletos_cancelados,
         (SELECT COUNT(*) FROM asignacion_conductor WHERE id_corrida = $1 AND estado_asignacion = 'ASIGNADA') AS conductores_asignados,
         (SELECT COUNT(*) FROM asignacion_conductor WHERE id_corrida = $1 AND estado_asignacion = 'LIBERADO') AS conductores_liberados,
         (SELECT COUNT(*) FROM asignacion_unidad WHERE id_corrida = $1 AND estado_asignacion = 'ASIGNADA')    AS unidades_asignadas,
         (SELECT COUNT(*) FROM asignacion_unidad WHERE id_corrida = $1 AND estado_asignacion = 'LIBERADO')    AS unidades_liberadas,
         (SELECT COUNT(*) FROM asignacion_anden WHERE id_corrida = $1 AND estado_ocupacion IN ('PROGRAMADA','OCUPADA')) AS andenes_activos,
         (SELECT COUNT(*) FROM asignacion_anden WHERE id_corrida = $1 AND estado_ocupacion = 'CANCELADA')     AS andenes_cancelados,
         (SELECT COUNT(*) FROM equipaje WHERE id_corrida = $1 AND estado = 'DOCUMENTADO')                     AS equipaje_documentado,
         (SELECT COUNT(*) FROM equipaje WHERE id_corrida = $1 AND estado = 'DEVOLUCION_PENDIENTE')            AS equipaje_devolucion_pendiente`,
      [id]);
    return rows[0];
  };

  const resultado = await tx(async (client) => {
    const corrida = await bloquearCorrida(client, id);
    if (corrida.estado === 'CANCELADA') throw conflict(`La corrida ${id} ya estaba cancelada.`);
    if (corrida.estado === 'FINALIZADA') throw conflict(`La corrida ${id} ya finalizó; no puede cancelarse.`);

    const antes = await conteo(client);
    // El trigger trg_after_cancelar_corrida hace el resto en cascada
    await client.query(`UPDATE corrida SET estado = 'CANCELADA' WHERE id_corrida = $1`, [id]);

    // Trazabilidad financiera: reembolso total de lo pagado por cada boleto cancelado por el trigger
    const reembolsos = await client.query(
      `INSERT INTO pago (id_boleto, tipo, metodo, monto, referencia)
       SELECT b.id_boleto, 'REEMBOLSO',
              COALESCE((SELECT metodo FROM pago p WHERE p.id_boleto = b.id_boleto AND p.tipo = 'COBRO'
                         ORDER BY p.id_pago LIMIT 1), 'EFECTIVO'),
              GREATEST((SELECT COALESCE(SUM(CASE WHEN p.tipo = 'COBRO' THEN p.monto ELSE -p.monto END), 0)
                          FROM pago p WHERE p.id_boleto = b.id_boleto), 0),
              'Reembolso total por cancelación de corrida'
         FROM boleto b
        WHERE b.id_corrida = $1 AND b.estado = 'CANCELADO' AND b.fecha_cancelacion = CURRENT_TIMESTAMP
       RETURNING monto`, [id]);

    const despues = await conteo(client);
    return {
      antes,
      despues,
      reembolsos_generados: reembolsos.rowCount,
      monto_reembolsado: reembolsos.rows.reduce((s, r) => s + r.monto, 0),
    };
  });

  res.json({
    ok: true,
    trigger: 'trg_after_cancelar_corrida',
    mensaje: `Corrida ${id} cancelada. El trigger canceló boletos, liberó conductores, unidad y andenes y marcó el equipaje para devolución.`,
    ...resultado,
    corrida: await detalleCorrida(id),
  });
});

// ---------------------------------------------------------------------
// [3] POST /api/corridas/:id/asignar-conductor  -> trg_before_asignar_conductor
// body: { id_conductor, rol: 'TITULAR'|'RELEVO', reemplazar?: boolean }
// ---------------------------------------------------------------------
router.post('/:id/asignar-conductor', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  requireFields(req.body, ['id_conductor', 'rol']);
  const idConductor = toInt(req.body.id_conductor, 'id_conductor');
  const rol = String(req.body.rol).toUpperCase();
  if (!['TITULAR', 'RELEVO'].includes(rol)) throw badRequest('rol debe ser TITULAR o RELEVO.');

  const asignacion = await tx(async (client) => {
    const corrida = await bloquearCorrida(client, id);
    if (!['PROGRAMADA', 'EN_RUTA'].includes(corrida.estado)) {
      throw conflict(`No se pueden asignar conductores a una corrida ${corrida.estado}.`);
    }

    const cond = await client.query('SELECT * FROM conductor WHERE id_conductor = $1 AND activo', [idConductor]);
    if (!cond.rows.length) throw notFound('Conductor');
    const conductor = cond.rows[0];

    // Compatibilidad licencia-unidad (la licencia 'E' es integral y cubre cualquier unidad)
    const bus = await unidadActiva(client, id);
    if (bus && conductor.tipo_licencia !== bus.tipo_licencia_requerida && conductor.tipo_licencia !== 'E') {
      throw conflict(`La licencia tipo ${conductor.tipo_licencia} del conductor no es compatible con la unidad ` +
        `${bus.numero_economico} (requiere tipo ${bus.tipo_licencia_requerida}).`);
    }

    if (req.body.reemplazar) {
      await client.query(
        `UPDATE asignacion_conductor SET estado_asignacion = 'REEMPLAZADA', fecha_liberacion = CURRENT_TIMESTAMP
          WHERE id_corrida = $1 AND rol = $2 AND estado_asignacion = 'ASIGNADA'`, [id, rol]);
    }

    // El trigger valida licencia vigente, traslapes y 8 h de descanso
    const ins = await client.query(
      `INSERT INTO asignacion_conductor (id_corrida, id_conductor, rol) VALUES ($1, $2, $3) RETURNING *`,
      [id, idConductor, rol]);
    return { ...ins.rows[0], conductor: `${conductor.nombre} ${conductor.apellidos}` };
  });

  res.status(201).json({
    ok: true,
    trigger: 'trg_before_asignar_conductor',
    mensaje: `${asignacion.conductor} asignado como ${rol} a la corrida ${id}.`,
    asignacion,
  });
});

// ---------------------------------------------------------------------
// [4] POST /api/corridas/:id/asignar-anden  -> trg_before_asignar_anden
// body: { id_anden, tipo_movimiento?, hora_inicio_prog?, hora_fin_prog? }
// Si no se envían horas, se calculan con el itinerario de la corrida.
// ---------------------------------------------------------------------
router.post('/:id/asignar-anden', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  requireFields(req.body, ['id_anden']);
  const idAnden = toInt(req.body.id_anden, 'id_anden');

  const asignacion = await tx(async (client) => {
    const corrida = await bloquearCorrida(client, id);
    if (['CANCELADA', 'FINALIZADA'].includes(corrida.estado)) {
      throw conflict(`No se pueden asignar andenes a una corrida ${corrida.estado}.`);
    }

    const an = await client.query(
      `SELECT a.*, t.nombre AS terminal FROM anden a JOIN terminal t USING (id_terminal) WHERE a.id_anden = $1`, [idAnden]);
    if (!an.rows.length) throw notFound('Andén');
    const anden = an.rows[0];

    const esc = await client.query(
      `SELECT i.*, (SELECT MAX(orden) FROM escala_ruta WHERE id_ruta = $3) AS ultima
         FROM itinerario_corrida i JOIN escala_ruta e USING (id_escala_ruta)
        WHERE i.id_corrida = $1 AND e.id_terminal = $2`, [id, anden.id_terminal, corrida.id_ruta]);
    if (!esc.rows.length) throw conflict(`La corrida ${id} no pasa por ${anden.terminal}.`);
    const escala = esc.rows[0];

    const movPorDefecto = escala.orden === 1 ? 'SALIDA' : escala.orden === escala.ultima ? 'LLEGADA' : 'PASO';
    const movimiento = String(req.body.tipo_movimiento || movPorDefecto).toUpperCase();
    const compatible = { SALIDA: 'ABORDAJE', LLEGADA: 'DESCENSO', PASO: 'PASO' };
    if (!compatible[movimiento]) throw badRequest('tipo_movimiento debe ser SALIDA, LLEGADA o PASO.');
    if (compatible[movimiento] !== anden.tipo_operacion) {
      throw conflict(`El andén ${anden.numero} de ${anden.terminal} es de ${anden.tipo_operacion}; ` +
        `no admite movimientos de ${movimiento}.`);
    }

    let inicio = req.body.hora_inicio_prog;
    let fin = req.body.hora_fin_prog;
    if (!inicio || !fin) {
      const def = await client.query(
        `SELECT CASE $1
                  WHEN 'SALIDA'  THEN $2::timestamp - INTERVAL '30 minutes'
                  WHEN 'LLEGADA' THEN $3::timestamp
                  ELSE $3::timestamp END AS inicio,
                CASE $1
                  WHEN 'SALIDA'  THEN $2::timestamp
                  WHEN 'LLEGADA' THEN $3::timestamp + INTERVAL '20 minutes'
                  ELSE GREATEST($2::timestamp, $3::timestamp + INTERVAL '10 minutes') END AS fin`,
        [movimiento, escala.hora_salida_prog, escala.hora_llegada_prog]);
      inicio = inicio || def.rows[0].inicio;
      fin = fin || def.rows[0].fin;
    }

    // El trigger bloquea si el andén ya alcanzó su cupo_maximo en esa ventana
    const ins = await client.query(
      `INSERT INTO asignacion_anden (id_corrida, id_anden, tipo_movimiento, hora_inicio_prog, hora_fin_prog)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [id, idAnden, movimiento, inicio, fin]);

    const ocupacion = await client.query(
      `SELECT COUNT(*) AS ocupados FROM asignacion_anden
        WHERE id_anden = $1 AND estado_ocupacion IN ('PROGRAMADA','OCUPADA')
          AND $2::timestamp < hora_fin_prog AND $3::timestamp > hora_inicio_prog`,
      [idAnden, ins.rows[0].hora_inicio_prog, ins.rows[0].hora_fin_prog]);

    return { ...ins.rows[0], terminal: anden.terminal, numero_anden: anden.numero,
             cupo_maximo: anden.cupo_maximo, ocupacion_en_ventana: ocupacion.rows[0].ocupados };
  });

  res.status(201).json({
    ok: true,
    trigger: 'trg_before_asignar_anden',
    mensaje: `Andén ${asignacion.numero_anden} de ${asignacion.terminal} reservado ` +
      `(${asignacion.ocupacion_en_ventana}/${asignacion.cupo_maximo} en la ventana).`,
    asignacion,
  });
});

// ---------------------------------------------------------------------
// (extra) POST /api/corridas/:id/asignar-unidad -> reasignación por falla mecánica
// body: { id_autobus, motivo }
// Conserva el historial (la asignación anterior queda REEMPLAZADA) y
// reubica los boletos activos al mismo número de asiento de la nueva unidad.
// ---------------------------------------------------------------------
router.post('/:id/asignar-unidad', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  requireFields(req.body, ['id_autobus']);
  const idAutobus = toInt(req.body.id_autobus, 'id_autobus');
  const motivo = req.body.motivo || 'Reasignación operativa';

  await tx(async (client) => {
    const corrida = await bloquearCorrida(client, id);
    if (!['PROGRAMADA', 'EN_RUTA'].includes(corrida.estado)) {
      throw conflict(`No se puede reasignar la unidad de una corrida ${corrida.estado}.`);
    }
    const actual = await unidadActiva(client, id);
    if (actual && actual.id_autobus === idAutobus) throw conflict('Esa unidad ya está asignada a la corrida.');

    const nuevo = await validarAutobusDisponible(client, idAutobus, corrida.id_tipo_servicio,
      corrida.fecha_hora_salida_prog, corrida.fecha_hora_llegada_prog, id);

    const max = await client.query(
      `SELECT COALESCE(MAX(s.numero), 0) AS max FROM boleto b JOIN asiento s USING (id_asiento)
        WHERE b.id_corrida = $1 AND b.estado IN ('EMITIDO','CONFIRMADO')`, [id]);
    if (max.rows[0].max > nuevo.capacidad) {
      throw conflict(`La unidad ${nuevo.numero_economico} (${nuevo.capacidad} asientos) no alcanza para los boletos vendidos.`);
    }

    await client.query(
      `UPDATE asignacion_unidad SET estado_asignacion = 'REEMPLAZADA', motivo = $2
        WHERE id_corrida = $1 AND estado_asignacion = 'ASIGNADA'`, [id, motivo]);
    await client.query(
      `INSERT INTO asignacion_unidad (id_corrida, id_autobus, motivo) VALUES ($1, $2, $3)`, [id, idAutobus, motivo]);
    await client.query(
      `UPDATE boleto b
          SET id_asiento = (SELECT s2.id_asiento FROM asiento s1
                              JOIN asiento s2 ON s2.numero = s1.numero AND s2.id_autobus = $2
                             WHERE s1.id_asiento = b.id_asiento)
        WHERE b.id_corrida = $1 AND b.estado IN ('EMITIDO','CONFIRMADO')`, [id, idAutobus]);
  });

  res.status(201).json({ ok: true, mensaje: `Unidad reasignada en la corrida ${id}.`, corrida: await detalleCorrida(id) });
});

// ---------------------------------------------------------------------
// (extra) PATCH /api/corridas/:id/itinerario/:orden  -> registra la hora REAL en una escala
// body: { evento: 'LLEGADA' | 'SALIDA', hora: 'YYYY-MM-DDTHH:MM' }
// Los eventos deben registrarse en secuencia. El trigger trg_after_itinerario_real
// cambia la corrida a EN_RUTA / FINALIZADA y mueve el equipaje de quienes suben o bajan.
// ---------------------------------------------------------------------
router.patch('/:id/itinerario/:orden', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  const orden = toInt(req.params.orden, 'orden');
  requireFields(req.body, ['evento', 'hora']);
  const evento = String(req.body.evento).toUpperCase();
  if (!['LLEGADA', 'SALIDA'].includes(evento)) throw badRequest('evento debe ser LLEGADA o SALIDA.');

  const resultado = await tx(async (client) => {
    const corrida = await bloquearCorrida(client, id);
    if (!['PROGRAMADA', 'EN_RUTA'].includes(corrida.estado)) {
      throw conflict(`La corrida ${id} está ${corrida.estado}; ya no se registran horas.`);
    }

    const { rows: it } = await client.query(
      `SELECT i.*, t.ciudad FROM itinerario_corrida i
         JOIN escala_ruta e ON e.id_escala_ruta = i.id_escala_ruta
         JOIN terminal t    ON t.id_terminal = e.id_terminal
        WHERE i.id_corrida = $1 ORDER BY i.orden`, [id]);
    const escala = it.find((e) => e.orden === orden);
    if (!escala) throw notFound('Escala del itinerario');
    const ultima = it[it.length - 1].orden;
    const hora = (await client.query('SELECT $1::timestamp AS h', [req.body.hora])).rows[0].h;

    // Validar la secuencia: cada evento real debe ocurrir después del anterior
    let previa = null;
    if (evento === 'SALIDA') {
      if (orden === ultima) throw badRequest('La última escala no tiene salida.');
      if (escala.hora_salida_real) throw conflict(`La salida de ${escala.ciudad} ya fue registrada.`);
      if (orden > 1) {
        if (!escala.hora_llegada_real) throw conflict(`Primero registra la llegada a ${escala.ciudad}.`);
        previa = escala.hora_llegada_real;
      }
    } else {
      if (orden === 1) throw badRequest('La escala de origen no tiene llegada.');
      if (escala.hora_llegada_real) throw conflict(`La llegada a ${escala.ciudad} ya fue registrada.`);
      const anterior = it.find((e) => e.orden === orden - 1);
      if (!anterior.hora_salida_real) throw conflict(`Primero registra la salida de ${anterior.ciudad}.`);
      previa = anterior.hora_salida_real;
    }
    if (previa && hora < previa) {
      throw badRequest(`La hora real no puede ser anterior al evento previo (${previa.slice(0, 16)}).`);
    }

    const columna = evento === 'SALIDA' ? 'hora_salida_real' : 'hora_llegada_real';
    await client.query(`UPDATE itinerario_corrida SET ${columna} = $3 WHERE id_corrida = $1 AND orden = $2`,
      [id, orden, hora]);

    const programada = evento === 'SALIDA' ? escala.hora_salida_prog : escala.hora_llegada_prog;
    const dif = await client.query(
      `SELECT ROUND(EXTRACT(EPOCH FROM ($1::timestamp - $2::timestamp)) / 60)::int AS minutos`, [hora, programada]);
    const estado = await client.query('SELECT estado FROM corrida WHERE id_corrida = $1', [id]);
    return { ciudad: escala.ciudad, retraso_min: dif.rows[0].minutos, estado_corrida: estado.rows[0].estado };
  });

  const r = resultado.retraso_min;
  res.json({
    ok: true,
    trigger: 'trg_after_itinerario_real',
    mensaje: `${evento === 'SALIDA' ? 'Salida de' : 'Llegada a'} ${resultado.ciudad} registrada ` +
      `(${r === 0 ? 'a tiempo' : r > 0 ? `${r} min de retraso` : `${-r} min antes`}). Corrida ${resultado.estado_corrida}.`,
    ...resultado,
    corrida: await detalleCorrida(id),
  });
});

// ---------------------------------------------------------------------
// (extra) PATCH /api/corridas/:id/andenes/:idAsignacion  -> ocupación REAL del andén
// body: { accion: 'OCUPAR' | 'LIBERAR', hora }
// OCUPAR pasa la reserva a OCUPADA (vuelve a pasar por trg_before_asignar_anden);
// LIBERAR registra la hora real de salida del andén y la deja LIBERADA.
// ---------------------------------------------------------------------
router.patch('/:id/andenes/:idAsignacion', async (req, res) => {
  const id = toInt(req.params.id, 'id');
  const idAsig = toInt(req.params.idAsignacion, 'idAsignacion');
  requireFields(req.body, ['accion', 'hora']);
  const accion = String(req.body.accion).toUpperCase();
  if (!['OCUPAR', 'LIBERAR'].includes(accion)) throw badRequest('accion debe ser OCUPAR o LIBERAR.');

  const asignacion = await tx(async (client) => {
    await bloquearCorrida(client, id);
    const { rows } = await client.query(
      'SELECT * FROM asignacion_anden WHERE id_asignacion_anden = $1 AND id_corrida = $2 FOR UPDATE', [idAsig, id]);
    if (!rows.length) throw notFound('Asignación de andén');
    const a = rows[0];
    const hora = (await client.query('SELECT $1::timestamp AS h', [req.body.hora])).rows[0].h;

    if (accion === 'OCUPAR') {
      if (a.estado_ocupacion !== 'PROGRAMADA') throw conflict(`La reserva está ${a.estado_ocupacion}; no se puede ocupar.`);
      await client.query(
        `UPDATE asignacion_anden SET estado_ocupacion = 'OCUPADA', hora_inicio_real = $2 WHERE id_asignacion_anden = $1`,
        [idAsig, hora]);
    } else {
      if (a.estado_ocupacion !== 'OCUPADA') throw conflict('Sólo se puede liberar un andén que esté OCUPADO.');
      if (hora < a.hora_inicio_real) throw badRequest('La hora de liberación no puede ser anterior a la de ocupación.');
      await client.query(
        `UPDATE asignacion_anden SET estado_ocupacion = 'LIBERADA', hora_fin_real = $2 WHERE id_asignacion_anden = $1`,
        [idAsig, hora]);
    }
    const r = await client.query(
      `SELECT aa.*, an.numero AS numero_anden, t.nombre AS terminal,
              ROUND(EXTRACT(EPOCH FROM (COALESCE(aa.hora_fin_real, aa.hora_inicio_real) -
                    CASE WHEN aa.hora_fin_real IS NOT NULL THEN aa.hora_fin_prog ELSE aa.hora_inicio_prog END)) / 60)::int AS desfase_min
         FROM asignacion_anden aa JOIN anden an USING (id_anden) JOIN terminal t USING (id_terminal)
        WHERE aa.id_asignacion_anden = $1`, [idAsig]);
    return r.rows[0];
  });

  const d = asignacion.desfase_min;
  res.json({
    ok: true,
    mensaje: `Andén ${asignacion.numero_anden} de ${asignacion.terminal} ${accion === 'OCUPAR' ? 'ocupado' : 'liberado'} ` +
      `(${d === 0 ? 'a tiempo' : d > 0 ? `${d} min tarde` : `${-d} min antes`} respecto a lo programado).`,
    asignacion,
    corrida: await detalleCorrida(id),
  });
});

module.exports = router;
module.exports.detalleCorrida = detalleCorrida;
