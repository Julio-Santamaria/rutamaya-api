/** Error de negocio lanzado por la API (validaciones previas al INSERT/UPDATE). */
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const notFound = (what) => new HttpError(404, `${what} no encontrado(a).`);
const badRequest = (msg) => new HttpError(400, msg);
const conflict = (msg) => new HttpError(409, msg);

/**
 * Traduce errores de PostgreSQL a respuestas HTTP.
 *  - P0001 (RAISE EXCEPTION) -> 409, origen "trigger": bloqueo de una regla de negocio.
 *  - 23505 unique, 23503 FK, 23514 check, 22xxx formato -> 400/409.
 */
function errorHandler(err, req, res, _next) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ ok: false, origen: 'api', error: err.message });
  }
  if (err && err.code) {
    switch (err.code) {
      case 'P0001':
        return res.status(409).json({
          ok: false,
          origen: 'trigger',
          error: err.message,
          detalle: err.where ? err.where.split('\n')[0] : undefined,
        });
      case '23505':
        return res.status(409).json({ ok: false, origen: 'constraint', error: traducirUnique(err), detalle: err.detail });
      case '23503':
        return res.status(400).json({ ok: false, origen: 'constraint', error: 'Referencia inválida (llave foránea).', detalle: err.detail });
      case '23514':
        return res.status(400).json({ ok: false, origen: 'constraint', error: `Restricción CHECK violada: ${err.constraint}`, detalle: err.detail });
      case '22P02':
      case '22007':
      case '22008':
      case '22003':
        return res.status(400).json({ ok: false, origen: 'api', error: 'Formato de dato inválido.', detalle: err.message });
      default:
        break;
    }
  }
  console.error(err);
  return res.status(500).json({ ok: false, origen: 'servidor', error: 'Error interno del servidor.' });
}

function traducirUnique(err) {
  const map = {
    uq_rol_activo_por_corrida: 'La corrida ya tiene un conductor activo con ese rol (usa "reemplazar" para reasignar).',
    uq_conductor_activo_por_corrida: 'Ese conductor ya está asignado a esta corrida.',
    uq_unidad_activa_por_corrida: 'La corrida ya tiene una unidad asignada.',
  };
  return map[err.constraint] || `Valor duplicado (${err.constraint}).`;
}

module.exports = { HttpError, notFound, badRequest, conflict, errorHandler };
