# Publicar en Chrome Web Store

La extensión todavía no está en la tienda. Aquí está cómo se construye el paquete, qué se declara en
el panel de desarrollador y cómo volver atrás.

## Paquete

```sh
bun run check && bun test && bun run scan && bun run package
```

`bun run package` escribe `dist/financial-hub-extension-<versión>.zip` e imprime su SHA-256. Sale del
commit (`HEAD`, o el que se pase: `bun run package v0.2.1`), no de la carpeta: los cambios sin
commit no entran y el mismo commit da siempre los mismos bytes, así que cualquiera puede comprobar
que lo publicado es este código. Lleva solo `manifest.json`, `LICENSE` y `src/`, y el manifiesto no
incluye `http://localhost/*`, que solo sirve para desarrollar.

## Antes de la primera publicación

- Decidir el aviso de versión nueva del popup: hoy lleva a descargar el ZIP de GitHub, que no
  actualiza una instalación de la tienda (Chrome la actualiza solo).
- Cuenta de desarrollador de Chrome Web Store con el correo de contacto verificado.
- Icono de 128 px (`src/icons/icon-128.png`), al menos una captura de 1280×800 y la miniatura de
  440×280, hechas con datos inventados.

## Ficha

| Campo | Valor |
| --- | --- |
| Nombre y resumen | `name` y `description` del manifiesto |
| Categoría e idioma | Productividad, español |
| Sitio web | `https://financial-hub.es` |
| Política de privacidad | `https://github.com/Financial-Hub-Project/financial-hub-extension/blob/main/PRIVACY.md` |
| Visibilidad inicial | No listada, hasta probarla instalada desde la tienda |

Descripción:

> Lleva tu cuenta de MyInvestor a una cartera de Financial Hub sin descargar ficheros. Al pulsar
> **Sincronizar**, la extensión lee tus operaciones y movimientos de efectivo en tu pestaña del
> bróker, con tu sesión, y los entrega a Financial Hub, donde revisas una vista previa antes de
> importar nada. Tu contraseña y tu sesión del bróker nunca llegan a Financial Hub. Sin analítica ni
> código remoto. Código abierto (MIT).
>
> Para colaboradores: **Explorar** graba, solo en la pestaña actual y solo al pulsarlo, la forma de
> las llamadas que hace una web (rutas y nombres de campos, sin sus valores). El mapa se queda en tu
> ordenador.

## Prácticas de privacidad

**Propósito único.** Sincronizar las operaciones de la cuenta de un bróker con una cartera de
Financial Hub cuando el usuario lo pide.

| Permiso | Justificación |
| --- | --- |
| `storage` | Estado de la lectura en curso y paquete validado hasta que llega a la página de Financial Hub abierta para él o el usuario lo descarta (almacenamiento de sesión, que se borra al cerrar el navegador). |
| `activeTab` | **Explorar** actúa solo en la pestaña donde se pulsa, sin acceso permanente a otras webs. |
| `scripting` | Inyecta en esa pestaña el registrador de **Explorar** y lee su resultado. |
| `https://newapp.myinvestor.es/*` | La web del bróker, donde corre el adaptador que lee la cuenta con la sesión de la página. |
| `https://financial-hub.es/*` | Comprueba la sesión y las carteras del usuario, entrega la importación y consulta qué versión de la extensión es la vigente. |
| `https://app.financial-hub.es/*` (opcional) | Lo mismo, salvo la versión, cuando el usuario empieza la sincronización desde ese sitio. Se pide con un clic suyo, estando ya en él; un permiso obligatorio nuevo desactivaría la extensión al actualizar hasta aceptarlo. |

**Código remoto:** no.

**Datos que se declaran**, como explica [PRIVACY.md](../PRIVACY.md):

| Categoría | Motivo |
| --- | --- |
| Información financiera y de pago | Operaciones y movimientos que se entregan a Financial Hub al sincronizar. |
| Información de autenticación | El token de sesión de la web del bróker, usado solo contra la API del propio bróker. |
| Actividad del usuario | **Explorar** anota la forma de las llamadas de red de una pestaña; no sale del ordenador. |

Se certifican las tres declaraciones de uso limitado.

## Subir una versión

1. Sube `version` en `manifest.json` con una PR y fusiónala.
2. Construye el paquete desde `main` y anota el SHA-256.
3. En el [panel](https://chrome.google.com/webstore/devconsole), sube el zip y envíalo a revisión con
   la publicación aplazada.
4. Al aprobarse, publícala y etiqueta el commit (`v<versión>`).
5. Instálala desde la tienda en un perfil limpio y prueba **Sincronizar** hasta la vista previa.

## Volver atrás

- **Sin publicar:** cancela la revisión o no publiques la versión aprobada.
- **Publicada:** la tienda no deja bajar de versión. Revierte en `main`, sube `version`, empaqueta y
  envía; si hay riesgo para los datos, despublícala mientras tanto. La importación por ficheros de
  Financial Hub funciona sin la extensión.
