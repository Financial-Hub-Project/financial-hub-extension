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

## A qué sitio va una lectura

Hay dos sitios de Financial Hub, con la misma cuenta y las mismas carteras. Los dos reciben el mismo
paquete con los mismos mensajes; solo cambia el origen.

`https://app.financial-hub.es` es un permiso opcional (`src/access.js`). Sin él la extensión ni ve sus
pestañas, y todo va a `https://financial-hub.es`. Se pide con el botón del popup, que solo aparece
estando en ese sitio o cuando Financial Hub redirige a él la pestaña que abrió la extensión. Al
concederlo se registra allí el mismo script y se arranca en las pestañas ya abiertas. Si se retira a
media lectura, el paquete se queda guardado hasta que se vuelva a permitir o se descarte.

| Se empezó… | Va a |
| --- | --- |
| Desde la página de importación de `https://app.financial-hub.es`, que sigue abierta | `https://app.financial-hub.es` |
| Desde la pestaña que abrió el botón del popup, si esa misma apertura acabó allí | `https://app.financial-hub.es` |
| De cualquier otra manera | `https://financial-hub.es` |

Si hay páginas de importación de los dos, cuenta la última que se abrió. El sitio se fija al empezar
la lectura (`origin`) y no cambia, y con él la pestaña desde la que se empezó: subir el paquete y
confirmar ocurren solo en ella.

Si la subida directa no se puede hacer o falla, la extensión vuelve a mirar esa pestaña:

- Si sigue ahí, carga en ella la página de importación, que recoge el paquete.
- Si se ha cerrado, ya no está en ese sitio o tiene una importación abierta (podría tener ficheros
  elegidos), el paquete se queda guardado y no se abre nada. El icono avisa (`ABRE`) y el usuario
  elige en el popup entre abrir una página nueva de ese sitio o descartar la lectura.
- Si al empezar no había ninguna pestaña de ese sitio, abre una nueva.

La revisión de un paquete ya subido se abre en esa pestaña o, si tiene una importación abierta, en
otra.

Mensajes con la página, siempre de la ventana a sí misma y en su propio origen:

| Mensaje | De → a | Qué es |
| --- | --- | --- |
| `financial-hub:import-ready` | página → extensión | La importación de ese `broker` está abierta y puede recibir un paquete |
| `financial-hub:extension-here` | extensión → página | Respuesta a lo anterior: la extensión está y funciona, con su `version` (desde la 0.4.0) |
| `financial-hub:myinvestor-api-bundle` | extensión → página | El paquete, como texto JSON, y el `runId` de su lectura |
| `financial-hub:ext-request` y `ext-response` | extensión ↔ página | Con la sesión del usuario: `status`, `upload-import` y `apply-import`. Lleva la `version` de la extensión (desde la 0.4.0): sin ella, la página no sube ni confirma |

Una página de `app.financial-hub.es` que no recibe `extension-here` no tiene extensión, o tiene una
anterior a la 0.4.0, que solo entrega en `financial-hub.es`, o aún no le ha dado permiso.

Confirmar desde el popup (`apply-import`) dice qué se confirma: la revisión (`sessionId`), la cartera
(`portfolioId`) y la vista previa que se enseñó (`compilationHash`). Si algo no coincide, no se
importa nada y hay que revisarlo en la página. Si se pierde la respuesta, la página pregunta
por la importación hasta que la API ya no puede escribirla (hasta 75 segundos). Si ni así se sabe,
contesta `OUTCOME_UNKNOWN`: el popup no dice que ha fallado, manda a mirar la cartera y deja confirmar
otra vez, que no importa dos veces.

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
- Las órdenes de un rango largo se piden por ventanas de un año y se deduplican por `reference` /
  `id`, conservando la versión `COMPLETE`.
- El importe del listado de órdenes de fondos es una estimación al dar la orden; el importe
  ejecutado está en `detail.relatedOperations`.
- Los dividendos solo llegan como movimientos de efectivo, netos de retención.
