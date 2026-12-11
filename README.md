# RutaMaya · API

API REST transaccional de la Terminal de Autobuses RutaMaya (Node.js 20 + Express 5 + `pg`).
Proyecto ordinario de Administración de Bases de Datos.

- Frontend: https://github.com/Julio-Santamaria/rutamaya-frontend
- Base de datos: PostgreSQL 16 con 21 tablas, 5 triggers solicitados y 4 auxiliares.

## Cómo levantarla

La API necesita la base de datos de PostgreSQL. La forma más sencilla es usar el
`docker-compose.yml` de la entrega, que levanta la base, esta API y el frontend:

```powershell
docker compose up -d --build
```

- API: http://localhost:3001/api/health
- Frontend: http://localhost:8090

Para correr solo esta imagen contra una base existente:

```powershell
docker build -t rutamaya-api:1.0 .
```

```powershell
docker run -p 3001:3000 -e PGHOST=host.docker.internal -e PGPORT=5433 rutamaya-api:1.0
```

| Variable | Por defecto |
|----------|-------------|
| `PGHOST` | `localhost` |
| `PGPORT` | `5432` |
| `PGUSER` | `rutamaya` |
| `PGPASSWORD` | `rutamaya` |
| `PGDATABASE` | `rutamaya` |
| `PORT` | `3000` |

## Estructura

```
├── Dockerfile
├── package.json
├── postman/RutaMaya.postman_collection.json   # 52 pruebas de endpoints y triggers
└── src/
    ├── server.js     # Express, rutas y manejo de errores
    ├── db.js         # pool de conexiones y tx() (BEGIN / COMMIT / ROLLBACK)
    ├── errors.js     # traduce errores de PostgreSQL a HTTP
    ├── util.js       # validaciones comunes
    └── routes/       # catalogos, corridas, boletos, equipaje
```

## Endpoints

| # | Método | Endpoint | Trigger |
|---|--------|----------|---------|
| 1 | POST  | `/api/corridas` | Genera el itinerario (trigger auxiliar) |
| 2 | PATCH | `/api/corridas/{id}/cancelar` | `trg_after_cancelar_corrida` |
| 3 | POST  | `/api/corridas/{id}/asignar-conductor` | `trg_before_asignar_conductor` |
| 4 | POST  | `/api/corridas/{id}/asignar-anden` | `trg_before_asignar_anden` |
| 5 | POST  | `/api/boletos` | `trg_before_boleto_traslape` (INSERT) |
| 6 | PATCH | `/api/boletos/{id}/cambiar-asiento` | `trg_before_boleto_traslape` (UPDATE) |
| 7 | POST  | `/api/boletos/{id}/equipaje` | Alta y auditoría inicial |
| 8 | PATCH | `/api/equipaje/{id}/estado` | `trg_after_update_equipaje` |

Extras:

| Método | Endpoint | Qué hace |
|--------|----------|----------|
| POST  | `/api/corridas/{id}/asignar-unidad` | Reasigna el autobús conservando el historial |
| PATCH | `/api/corridas/{id}/itinerario/{orden}` | Registra la hora real de llegada o salida (`trg_after_itinerario_real`) |
| PATCH | `/api/corridas/{id}/andenes/{idAsignacion}` | Ocupación real del andén: `OCUPAR` / `LIBERAR` |
| PATCH | `/api/boletos/{id}/cambiar-corrida` | Cambio de horario a otra corrida con el mismo origen y destino |
| PATCH | `/api/boletos/{id}/cancelar` | Cancelación individual con reembolso parcial |

Consultas `GET`: `/api/catalogos`, `/api/corridas`, `/api/corridas/buscar`, `/api/corridas/{id}`,
`/api/corridas/{id}/asientos`, `/api/boletos/{folio|id}`, `/api/equipaje`, `/api/equipaje/{id}`.

Un `RAISE EXCEPTION` de un trigger (código `P0001`) se devuelve como **HTTP 409** con `"origen": "trigger"`.

## Pruebas con Postman

Importa `postman/RutaMaya.postman_collection.json` y usa **Run collection**. Las peticiones marcadas
con ✘ deben fallar: su test comprueba el 409 del trigger o de la validación.
