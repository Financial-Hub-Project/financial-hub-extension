# Privacidad

Qué lee la extensión, qué envía, qué guarda y qué no toca nunca. Son reglas que todo adaptador
debe cumplir (ver [CONTRIBUTING.md](CONTRIBUTING.md)); la extensión comprueba la última antes de
guardar o enviar nada.

## Lee

Solo cuando pulsas **Sincronizar** (o **Descargar el paquete**), solo en la pestaña del bróker en la
que estás y solo con la sesión que esa página ya tiene:

- tus órdenes y sus ejecuciones (instrumento, fecha, cantidad, importes, comisiones, divisa);
- tus movimientos de efectivo del rango que elijas (fechas, tipo, descripción, importe, saldo).

## Envía

- Solo a Financial Hub: a `https://financial-hub.es` o, si le das permiso y empezaste la
  sincronización desde su página de importación, a `https://app.financial-hub.es`. Ese permiso se
  pide una vez, cuando lo pulsas estando en esa página, y se quita en `chrome://extensions`. Una lectura se entrega y se confirma en
  la pestaña desde la que se empezó. Si la has cerrado, en cualquier momento, ninguna otra la recibe
  hasta que lo decidas tú.
- El paquete llega a la página de importación de Financial Hub a través del navegador: se guarda
  en el almacenamiento de sesión del navegador hasta que esa página lo recoge (entonces se borra;
  también se pierde al cerrar el navegador). Financial Hub lo recibe con tu propia sesión iniciada,
  como un fichero que subes, y te enseña una vista previa que tienes que confirmar.
- **Descargar el paquete** lo guarda solo en tu ordenador. Contiene tus datos financieros: no lo
  compartas.
- No se envía nada a ningún otro servidor. La extensión no tiene analítica ni código remoto.

## Guarda en el navegador

- **Mientras lee** (almacenamiento de sesión, que se borra al cerrar el navegador): el estado de la
  lectura y sus mensajes, para que puedas cerrar el popup y ver al reabrirlo en qué va o qué falló;
  el paquete ya validado, hasta que llega a la página de Financial Hub abierta para él o lo descartas
  o, si lo descargas, hasta que el popup lo guarda en tu ordenador; y, si algo falla, el informe sin
  valores de abajo. Un paquete que no pasa la validación no se guarda. También, qué pestaña de
  Financial Hub abriste la última para importar (su número y su sitio, no su contenido), para saber
  a cuál de los dos va la siguiente lectura.
- **Entre usos**: nada de tu cuenta ni de tus lecturas. Desde qué día hay que leer lo dice Financial
  Hub, a partir de lo ya importado en la cartera que eliges. La fecha que guardaban versiones
  anteriores se borra al actualizar la extensión.
- Nunca guarda tu token ni tu sesión del bróker: se quedan en la página del bróker.

## Herramientas para colaborar

- **Explorar este bróker** graba, solo en la pestaña actual y solo tras pulsar el botón (permisos
  `activeTab` y `scripting`), qué llamadas hace la web: rutas, nombres de parámetros y cabeceras,
  códigos HTTP y la forma de las respuestas (campos y tipos), sin sus valores. Lo que en una ruta o
  en un nombre no parece vocabulario de la API (ids, ISIN, correos) se sustituye por `{id}`,
  `{isin}` o `{key}`; un dato que sea una palabra normal, como un nombre propio en una ruta, no se
  distingue y se queda. El mapa se descarga en tu ordenador: **revísalo** antes de adjuntarlo a una
  issue, que es pública.
- **Copiar informe para una issue** copia la versión, el bróker, el paso, el mensaje de error, los
  recuentos, la estructura y las etiquetas fijas del bróker (tipo de operación, divisa…). Nunca
  importes, fechas, nombres ni referencias.

## Nunca

- Nunca lee, guarda ni envía tu contraseña, tu PIN ni códigos de un solo uso.
- Nunca envía tu sesión ni tu token del bróker a Financial Hub ni a terceros: el adaptador los usa en
  la pestaña del bróker y solo contra la API del propio bróker, como hace su web.
- Nunca envía más de lo que Financial Hub necesita: ni números de cuenta, ni DNI, ni dirección.
- Nunca se ejecuta por su cuenta en páginas distintas de las webs de los brókers soportados y las
  de Financial Hub (`financial-hub.es` y, solo si le das permiso, `app.financial-hub.es`; ver
  `manifest.json`); en cualquier otra web solo actúa
  **Explorar**, y solo en la pestaña actual cuando lo pulsas.
- El manifiesto de este repositorio incluye también `http://localhost/*`, para quien desarrolla la
  extensión contra un Financial Hub en su propio ordenador. Ahí solo entrega si esa persona lo
  configura a mano ([CONTRIBUTING.md](CONTRIBUTING.md#probarlo)); el paquete de la tienda no lo lleva.

## Uso limitado

Los datos que lee la extensión solo se usan para la importación que pides. No se venden ni se ceden
a terceros, ni se usan para publicidad o para valorar tu solvencia, y nadie los lee salvo que tú lo
pidas o lo exija la ley.

## Última barrera

La extensión rechaza, antes de guardarlo o enviarlo, cualquier paquete con una clave como `token`,
`authorization`, `password` o `cookie`, o con un valor que parezca un token, para que un fallo de
un adaptador no pueda filtrar una credencial.
