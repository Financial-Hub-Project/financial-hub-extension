# MyInvestor

| | |
| --- | --- |
| Estado | Disponible |
| Web | `https://newapp.myinvestor.es` |
| API | `https://api.myinvestor.es` (la misma que usa la web) |
| Adaptador | `src/brokers/myinvestor/` |
| Formato | `financial-hub/myinvestor-api`, versión 2 ([formato](../formato-del-paquete.md)) |
| Importación en Financial Hub | Conexión directa por puente autenticado (o `/carteras/importar` como respaldo) |

## Uso

1. Abre `newapp.myinvestor.es` e inicia sesión (la contraseña la escribes tú). Si además tienes una
   pestaña abierta de Financial Hub con sesión iniciada, la extensión se conecta directamente y te
   permite actualizar en 1 clic sin salir de la pestaña.
2. Pulsa la extensión y elige pestaña:
   - **Actualizar cartera** (por defecto):
     - Si Financial Hub está conectado, elige tu cartera (se preselecciona automáticamente si solo
       tienes una) y lee desde lo último importado que indica Financial Hub, con su margen. Si
       entra en los últimos 90 días, verás el aviso verde **Sin firma en el móvil**.
     - Ese rango sale de lo ya importado en **esa cartera**: una lectura que no llegaste a aplicar
       no lo mueve.
     - Si a la cartera le falta un tipo de dato por importar, el popup lo dice. Sin **efectivo** se
       lee todo el historial. Sin **fondos** o sin **acciones y ETF**, primero se busca en las
       órdenes antiguas (no pide firma): si no hay ninguna ejecutada antes del rango, se sigue con
       él; si la hay, se lee todo el historial, con firma. Esa búsqueda no ve lo que solo consta en
       los movimientos de efectivo (ventas de derechos, traspasos de valores sin orden, dividendos):
       si lo tuviste antes del rango, elige una fecha anterior en **Opciones avanzadas**.
     - Sin conexión con Financial Hub la extensión no sabe desde qué día leer y no lo supone: te
       pide abrir Financial Hub o elegir una fecha en **Opciones avanzadas** (lee además los
       **14 días anteriores**, para cubrir traspasos externos). Lo repetido no se duplica. Si no
       había una cartera elegida, la eliges en la página de importación de Financial Hub.
   - **Importar desde cero**: para una cartera nueva. No pide fecha manual: lee automáticamente
     desde el **01/01/2018** (lanzamiento de MyInvestor) hasta hoy en zona horaria `Europe/Madrid`
     y avisa de que pedirá firma en la app de MyInvestor (norma europea PSD2).
3. Pulsa **Actualizar cartera** (o **Importar cuenta en Financial Hub**).
   - Verás el progreso en tiempo real por fases y puedes pulsar **Cancelar** en cualquier momento
     (aborta al instante las peticiones y la espera de firma).
   - Para más de 90 días, la extensión comprueba al instante si ya detectó el dispositivo y, al
     llegar a efectivo, muestra el aviso fijo arriba del popup y la etiqueta **FIRMA** en el icono
     (tienes 5 minutos; puedes cerrar el popup mientras tanto).
4. Al terminar:
   - En **actualizaciones limpias** con Financial Hub conectado, el popup muestra un resumen inline
     (*+N nuevos, M ya importados*) con **Confirmar y actualizar cartera** (o *Revisar en Financial
     Hub*).
   - En **carteras nuevas** o cuando haya incidencias o enmiendas que revisar, reutiliza y enfoca
     tu pestaña existente de Financial Hub en la vista de revisión sin duplicar pestañas.
   - Si Financial Hub **no está abierto o no tiene la sesión iniciada**, se abre su página de
     importación y la lectura queda **a la espera** hasta que llega a esa página, y solo a esa. Mientras
     tanto no se puede empezar otra, para no perderla: ve a Financial Hub o pulsa **Descartar esta
     lectura**. La página no confirma qué hace con el fichero: comprueba que aparece allí.

## Qué lee

- Varias cuentas separadas por producto (`main`, `managed_portfolio`, `joint`, `savings`, `credit`)
  con identificadores opacos (hash SHA-256 corto, sin IBAN ni números de cuenta).
- Órdenes de fondos (incluyendo pendientes con `shares: null`) y su ejecución real.
- Órdenes de acciones y ETF y su ejecución.
- Movimientos de cada cuenta de efectivo con su saldo acumulado y, cuando la API los devuelve,
  `startBalance` y `endBalance`.
- Sondeo opcional y no destructivo de posiciones actuales (`securities-accounts/{id}/positions`),
  carteras gestionadas y planes de pensiones (nunca falla la lectura si un endpoint no existe o el
  usuario no tiene esos productos).

**Efectivo completo.** MyInvestor corta la lista de movimientos cuando es larga (se han visto 209 como
máximo, los más antiguos del rango) y lo dice solo en el campo `hasMoreResults`. La extensión sigue
desde el último día recibido, que vuelve a leer entero, hasta tenerlos todos, y no quita movimientos
por ser iguales. Comprueba que cada saldo sale del anterior, también entre un tramo y el siguiente.
Si algo no cuadra, o un solo día llega al máximo, la lectura se detiene y pide usar los Excel de
Inversis.

Las órdenes se piden por tramos de un año con deduplicación y reintentos acotados (hasta 2 en
errores de red, `429` o `5xx`). No se conoce un máximo en esas listas, pero la API tampoco lo diría:
si un tramo trae 100 órdenes o más, se lee otra vez en dos mitades. La lectura se detiene sin entregar nada si una respuesta obligatoria
llega vacía, con paginación contradictoria o con conflictos en una misma referencia.

## Colaborar con cuentas complejas (Modo Explorar guiado)

Si tienes carteras gestionadas, planes de pensiones, préstamos/pignoración o cuentas cotitulares y
quieres ayudar a mejorar la cobertura:

1. En `newapp.myinvestor.es`, abre la extensión → **Contribuir / Explorar** → **Empezar a explorar**.
2. Sigue la lista guiada de 6 apartados en el popup: cada apartado se marca en verde a medida que
   navegas por la web sin recargar.
3. Pulsa **Copiar informe técnico (sin datos personales)** o **Descargar mapa de la API** y
   compártelo en una issue de mejora. La herramienta nunca guarda valores personales, solo rutas y
   tipos de campos.

## Limitaciones conocidas

- La API no da el valor liquidativo de las órdenes de fondos (ni el precio de las de acciones):
  Financial Hub lo deriva del importe y los títulos y los reconcilia con los ficheros de Inversis.
- La primera vez tras instalar o recargar la extensión, recarga también la pestaña de MyInvestor
  (y la de Financial Hub si ya estaba abierta).
- La lectura vive en la pestaña de MyInvestor: si la cierras o la recargas antes de que termine,
  se interrumpe y hay que repetirla.
- La firma de más de 90 días necesita que hayas navegado un momento por la web (la extensión
  aprende así el id de dispositivo que exige MyInvestor).
- Se pide una firma por cuenta de efectivo. En las cuentas largas esa firma se prueba también con los
  tramos siguientes; si MyInvestor pide otra, la lectura se detiene sin entregar nada. Falta
  comprobarlo con una cuenta real de más de 209 movimientos.

## Probarlo

Sigue la skill `probar-extension` o, a mano, [CONTRIBUTING.md → Probarlo](../../CONTRIBUTING.md#probarlo).
