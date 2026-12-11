const { badRequest } = require('./errors');

function toInt(value, name) {
  const n = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isInteger(n) || n <= 0) {
    throw badRequest(`El parámetro "${name}" debe ser un entero positivo.`);
  }
  return n;
}

function requireFields(body, fields) {
  const faltan = fields.filter((f) => body?.[f] === undefined || body?.[f] === null || body?.[f] === '');
  if (faltan.length) throw badRequest(`Faltan campos obligatorios: ${faltan.join(', ')}.`);
}

function texto(value, name, max = 200) {
  const s = String(value ?? '').trim();
  if (!s) throw badRequest(`El campo "${name}" es obligatorio.`);
  if (s.length > max) throw badRequest(`El campo "${name}" excede ${max} caracteres.`);
  return s;
}

module.exports = { toInt, requireFields, texto };
