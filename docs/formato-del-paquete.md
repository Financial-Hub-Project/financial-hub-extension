# Formatos de paquete

Un paquete es un documento JSON en UTF-8, de 4 MB como máximo, que la extensión valida
(`src/validate.js`, en el service worker) antes de entregarlo a Financial Hub o guardarlo.

## Sobre (todos los brókers)

| Campo | Tipo | Significado |
| --- | --- | --- |
| `format` | cadena | `financial-hub/<broker>-api`, registrado en `src/brokers.js` |
| `version` | entero | La fija cada bróker; un cambio incompatible en los campos la incrementa |
| `capturedAt` | fecha y hora ISO | Cuándo leyó el adaptador la cuenta |
| `range` | `{ from, to }` (opcional) | Las fechas que pidió el adaptador, `AAAA-MM-DD` |

Los valores llegan tal como los da el bróker (números como números JSON o cadenas decimales, fechas
como las marcas de tiempo ISO del bróker). Ninguna clave, en ningún nivel, puede ser una credencial
(`token`, `authorization`, `password`, `cookie`…), y ningún valor puede parecer un token.

## MyInvestor (`financial-hub/myinvestor-api`, version 2)

Se lee desde `newapp.myinvestor.es` a través de `api.myinvestor.es` con la sesión de la propia página.
La versión 2 agrupa cada cuenta en `accounts[]` con un identificador opaco sin datos personales
(hash SHA-256 corto), conserva `startBalance` y `endBalance` en efectivo cuando la API los devuelve
y añade sondeo opcional de posiciones y productos adicionales (`probed`).

```jsonc
{
  "format": "financial-hub/myinvestor-api",
  "version": 2,
  "capturedAt": "2026-11-01T10:00:00.000Z",
  "range": { "from": "2026-08-04", "to": "2026-11-01" },
  "accounts": [
    {
      "id": "acc_a1b2c3d4e5f6",    // hash SHA-256 corto sin IBAN ni números reales
      "kind": "main",              // main | managed_portfolio | joint | savings | credit
      "fundOrders": [
        {
          "reference": "…",        // la referencia de la orden
          "isin": "LU0000000001",
          "fundName": "…",
          "operationType": "INVESTMENT_FUNDS_SUBSCRIPTION", // o …_REIMBURSEMENT, INTERNAL_/EXTERNAL_TRANSFER_…
          "status": "COMPLETE",    // las órdenes pendientes pueden traer shares: null
          "shares": 15.88782,      // obligatorio numérico cuando status === "COMPLETE"
          "market": "FEX",         // FES fondos españoles, FEX fondos extranjeros
          "currency": "EUR",
          "detail": {              // solo órdenes completadas
            "relatedOperations": [
              {
                "operationNumber": "…",
                "executionDate": "…",
                "executedShares": 15.8878,
                "netAmountFundCurrency": 2032.37,
                "netAmountEUR": 2032.37
              }
            ]
          }
        }
      ],
      "stockOrders": [
        {
          "id": "…",
          "status": "COMPLETE",
          "operation": "COMPRA RV CONTADO",
          "marketId": "NYS",
          "detail": {
            "instrumentIsin": "US0000000001",
            "instrumentName": "…",
            "instrumentCurrency": "USD",
            "executionDate": "…",
            "finishDate": "…",
            "executedShares": 10,
            "netAmountCurrency": 4809.72,
            "netAmountEUR": 4122.03
          }
        }
      ],
      "cash": [
        {
          "currency": "EUR",
          "startBalance": 22.88,   // opcional, si la API lo devuelve
          "endBalance": 26.67,     // opcional, si la API lo devuelve
          "flows": [
            {
              "operationDate": "…",
              "valueDate": "…",
              "operationType": "ABONO DE DIVIDENDO",
              "concept": "…",
              "amount": 3.79,
              "flowType": "IN",    // IN u OUT; el signo sale de aquí
              "currency": "EUR",
              "totalBalance": 26.67,
              "operationRef": "…"
            }
          ]
        }
      ],
      "positions": [               // opcional, si el endpoint de posiciones responde 200
        {
          "isin": "LU0000000001",
          "shares": 15.88782,
          "marketValue": 2100.5,
          "currency": "EUR",
          "asOf": "2026-11-01"
        }
      ]
    }
  ],
  "probed": {
    "positions": true,
    "managedPortfolios": false,
    "pensionPlans": false
  }
}
```

Notas de MyInvestor:

- Una orden de fondo en curso (`status !== "COMPLETE"`) puede traer `shares: null` sin invalidar el
  paquete.
- Los movimientos de los últimos 90 días llegan al momento; un rango más largo necesita que el
  titular lo apruebe en la app de MyInvestor (el adaptador comprueba antes de leer órdenes que ya
  tiene el id de dispositivo, envía la solicitud y la espera con soporte de cancelación).
- Los movimientos van del más nuevo al más antiguo y cada `totalBalance` sale del anterior.
  `startBalance` es el saldo antes del más antiguo y `endBalance` el que deja el más nuevo; sin
  movimientos solo se ha visto 0 en los dos, así que no prueban el saldo de la cuenta.
- Los paquetes de la versión 0.2.1 o anterior con exactamente 209 movimientos en una cuenta están
  casi siempre cortados: les faltan los más recientes.
- Las órdenes de un rango largo se piden por ventanas de un año y se deduplican por `reference` /
  `id`, conservando la versión `COMPLETE`.
- El importe del listado de órdenes de fondos es una estimación al dar la orden; el importe
  ejecutado está en `detail.relatedOperations`.
- Los dividendos solo llegan como movimientos de efectivo, netos de retención.
