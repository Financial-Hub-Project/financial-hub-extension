# MyInvestor

| | |
| --- | --- |
| Estado | Disponible |
| Web | `https://newapp.myinvestor.es` |
| API | `https://api.myinvestor.es` (la misma que usa la web) |
| Adaptador | `src/brokers/myinvestor/` |
| Formato | `financial-hub/myinvestor-api`, versión 1 ([formato](../formato-del-paquete.md)) |
| Importación en Financial Hub | Importar → MyInvestor (la misma que los ficheros de Inversis) |

## Uso

1. Abre `newapp.myinvestor.es` e inicia sesión (la contraseña la escribes tú).
2. Pulsa la extensión y elige qué quieres hacer:
   - **Actualizar una cartera** (por defecto): trae los **últimos 90 días**, sin pasos extra, a una
     cartera que ya tienes. Puedes elegir **Desde** el último día que ya tiene tu cartera. La
     lectura siempre empieza **7 días antes** del borde de lo que ya tiene la cartera: el día que
     elijas en **Desde** o, con los últimos 90 días, la última entrega a Financial Hub desde este
     navegador (el día elegido manda: esa entrega puede no haberse importado, o la cartera haberse
     actualizado después con un Excel). Así la actualización solapa con lo importado aunque un
     traspaso entre fondos quede partido o la cuenta no dé saldo, y lo repetido no se duplica. Si
     ese margen pasa de 90 días, pedirá la firma (y la opción lo dice). Sin entregas previas ni
     fecha elegida, la extensión avisa de que puede quedar un hueco. Los días son los de Madrid,
     los del bróker.
   - **Importar desde cero**: para una cartera nueva. Pon la fecha de apertura de tu cuenta (o una
     anterior) para no dejar nada fuera.
3. Pulsa **Sincronizar con Financial Hub**. Para más de 90 días, MyInvestor manda una solicitud de
   firma a la app de tu móvil (norma europea PSD2): abre la app y apruébala, porque MyInvestor no
   siempre te avisa. La extensión sí: un aviso en color fijo arriba del popup y la etiqueta
   **FIRMA** en su icono, hasta que la apruebes (tienes 5 minutos). Puedes cerrar el popup mientras
   tanto; la lectura sigue en la pestaña de MyInvestor (no la cierres ni la recargues) y, al
   reabrir el popup, ves en qué va o qué falló.
4. Se abre Financial Hub: con *Importar desde cero*, para crear la cartera nueva; con *Actualizar*,
   para elegir la que actualizas. Revisa la vista previa. Solo se añade lo que la cartera aún no
   tiene, aunque la importaras antes con los ficheros de Inversis.

## Qué lee

- Órdenes de fondos y su ejecución real (número de operación, día del valor liquidativo,
  participaciones, importe ejecutado, comisiones).
- Órdenes de acciones y ETF y su ejecución (fecha, liquidación, títulos, importe neto en la divisa
  del valor y en euros).
- Movimientos de cada cuenta de efectivo con su saldo acumulado.

Las órdenes se piden por tramos de un año y sin duplicados; los movimientos de efectivo, en una
sola petición por cuenta, así que un rango de más de 90 días pide una firma por cada cuenta de
efectivo.

La lectura se detiene, sin entregar nada, si una respuesta llega vacía o con paginación
contradictoria, o si una misma referencia trae datos incompatibles. Si una orden aparece en dos
tramos, se conserva su versión completada.

## Pendiente (se buscan colaboradores)

- [ ] **Saldo inicial de los movimientos:** la respuesta de `flows` trae `startBalance` y
      `endBalance`, pero el paquete no los lleva. Con el saldo inicial, Financial Hub probaría la
      apertura de la cuenta; hoy una importación desde cero pide el historial desde la apertura.
- [ ] **Varias cuentas:** el paquete no distingue cuentas. Con más de una cuenta de valores, o dos
      de efectivo en la misma divisa, la extensión se detiene antes de leer órdenes o pedir firmas
      para no mezclarlas; importa cada cuenta con sus ficheros de Inversis. Separarlas exige una
      versión nueva del paquete que Financial Hub acepte.
- [ ] **Posiciones actuales:** leer `securities-accounts/{id}/positions` para que Financial Hub
      contraste con ellas el resultado de la importación y explique o pregunte cada diferencia.
- [ ] **Carteras gestionadas (roboadvisor):** carteras indexadas, cartera metal, cartera red y el
      resto. Tienen su propia cuenta de efectivo; no se han probado.
- [ ] **Planes de pensiones:** aportaciones, traspasos entre planes y posiciones.
- [ ] **Traspasos de fondos desde o hacia otra entidad:** solo se han visto traspasos internos.
- [ ] **Traspasos de acciones a otra entidad** (`TRASPASO RV LIBRE DE PAGO`): se leen, pero
      Financial Hub los bloquea para que el usuario los resuelva.
- [ ] **Operaciones corporativas:** OPA, splits y contrasplits, derechos, dividendos en acciones.
- [ ] **Dividendos en bruto:** la API solo da el neto; el bruto y la retención en origen se estiman.
- [ ] **Otros productos:** depósitos a plazo, cuenta en dólares, inversión en facturas (Sego),
      Urbanitae, capital privado y préstamos.
- [ ] **Más mercados de acciones:** hoy se reconocen NYSE (`NYS`), NASDAQ (`NDQ`), XETRA (`XTR`),
      Mercado Continuo (`BMA`) y Toronto (`TOR`); otro código bloquea la operación.

Para cualquiera de ellos: abre la parte de la web que lo muestra, pulsa la extensión → **Empezar a
explorar**, recórrela y adjunta el mapa a una issue **Mejora de un bróker**.

## Limitaciones conocidas

- La API no da el valor liquidativo de las órdenes de fondos (ni el precio de las de acciones): el
  paquete lo deriva del importe y los títulos. Financial Hub reconoce igualmente como la misma
  operación la que importaste antes con los ficheros de Inversis (con el valor liquidativo
  publicado) y viceversa, por su número de operación, fechas, títulos e importe.
- La primera vez tras instalar o recargar la extensión, recarga también la pestaña de MyInvestor
  (el popup te lo pide).
- La lectura vive en la pestaña de MyInvestor: si la cierras o la recargas antes de que termine,
  se interrumpe y hay que repetirla.
- El aviso de hueco solo conoce las entregas hechas desde este navegador; Financial Hub hace su
  propia comprobación al importar.
- Los rangos de varios años por tramos aún no se han comprobado con una cuenta real: faltan la
  paginación de órdenes y movimientos, los movimientos de varios años y las órdenes antiguas.
- La firma de más de 90 días necesita que hayas navegado un momento por la web (la extensión
  aprende así el id de dispositivo que exige MyInvestor).

## Probarlo

Sigue la skill `probar-extension` o, a mano, [CONTRIBUTING.md → Probarlo](../../CONTRIBUTING.md#probarlo).
