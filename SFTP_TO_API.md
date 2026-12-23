# SFTP to API

Abre **Integrations → SFTP to API** en `/tequila/integrations/sftp-api`.

## Configuración

Una configuración por marca del catálogo. El asistente selecciona una aplicación API de **Admin → Applications** y una de **Admin → Aplicaciones SFTP**, además del regex de archivos, separador, encabezados, columnas y horarios diarios. La aplicación API debe corresponder al país de la marca; la SFTP debe estar activa y pertenecer a esa marca o no tener marca asignada. La programación se guarda pausada por defecto.

Las credenciales y la **Ruta raíz** se consultan desde las aplicaciones vinculadas al iniciar cada ejecución. El formulario muestra la ruta como dato de consulta, sin pedir ni guardar una carpeta independiente. Para cambiarla, edita **Ruta raíz** en **Aplicaciones SFTP**; el cambio se aplica a las siguientes ejecuciones. Si está vacía, se usa `/upload`, igual que en el resto de los flujos SFTP. La migración `20261008010000_sftp_api_use_application_root` elimina la columna duplicada de las reglas, conservando los metadatos de ejecuciones históricas.

Las columnas usan letras Excel (A, B, …, AA). En cada ejecución manual o programada de Full y Delta se consultan las tiendas de la marca que no estén eliminadas. Si la marca no tiene tiendas, se omite la conexión. Solo se admiten coincidencias exactas con el `appShopId` de su catálogo. Cuando la tienda se identifica por nombre de archivo, los archivos de otras tiendas se excluyen antes de descargarlos y no se registran ni renombran. En archivos compartidos se lee el CSV y se descartan las filas ajenas antes de validar productos. Si todas son ajenas, el archivo queda registrado como excluido, sin envío ni renombrado. Si luego se da de alta la tienda, se necesita un archivo nuevo o borrar el registro para reprocesarlo.

El ID de tienda puede venir de una columna o del primer grupo de captura del regex de nombre de archivo; se conservan ceros iniciales. Por defecto los archivos se leen como UTF-8, con o sin BOM. El check **Convertir archivos que no están en UTF-8** habilita Windows-1252 (ANSI / Latin-1), UTF-16 LE o UTF-16 BE. Se decodifican antes de interpretar las columnas y se envían como JSON UTF-8; no se reescribe el contenido remoto. Se admiten campos entrecomillados y saltos de línea dentro de ellos.

El UPC es un identificador de texto obligatorio: admite letras y números Unicode (incluida Ñ), sin símbolos ni límite de 14 caracteres. Se eliminan espacios al inicio y al final. Para exportaciones especiales, un UPC alfanumérico terminado en `.0` pierde ese sufijo (`000123.0` → `000123`, `00A123.0` → `00A123`), sin convertirlo a número y conservando ceros iniciales. Otros símbolos o formatos como `123.5`, `ABC-123` o `ABC.0.0` producen un error con la fila correspondiente en el reporte del archivo. La misma normalización se aplica a `app_item_id` en Full y Delta y a `item_name` cuando es un código alfanumérico terminado en `.0`. Los nombres descriptivos (por ejemplo, `Leche 1.0`) se conservan. Los duplicados y el límite de productos se calculan con el ID normalizado, que también se utiliza en las referencias de categorías. Delta no envía ni valida UPC.

- **Full**: `/v3/item/item/uploadGrocery`, `merge_policy: 1`. Reemplaza menú e incluye stock. Entre los archivos nuevos elegibles selecciona el más reciente por tienda según modificación SFTP y nombre; los anteriores quedan registrados como sustituidos. Genera el menú Grocery y categorías Despensa, hasta 3,000 productos por categoría y 30,000 por tienda.
- **Delta**: `/v1/item/item/setstockSync`. Envía exclusivamente `app_item_id` y `stock`, en lotes de hasta 2,000. Redis coordina el límite por aplicación y tienda entre archivos, ejecuciones y workers: se espera al menos un minuto después de completar una petición, también si falla. Las demás tiendas tienen límites independientes. Procesa archivos nuevos de más antiguo a más reciente. Al fallar un lote se detienen los lotes restantes de esa tienda en ese archivo y continúan las demás tiendas y archivos.

También se admiten registros completos envueltos en comillas: si el lector obtiene una sola columna que contiene separadores, vuelve a interpretar ese registro como una fila delimitada. Las filas estándar con varias columnas, incluidas columnas entrecomilladas, conservan su lectura habitual. La opción de encabezado sigue controlando si se omite la primera fila (por ejemplo, `didiformato`).
- En Full se omiten las filas con precio regular cero y se reportan fila, tienda y producto. No se envían menús vacíos: si no queda ningún producto válido, el archivo queda con error. Delta conserva estas filas para actualizar stock.
- Los precios se convierten de pesos a centavos con redondeo decimal; el stock fraccionario se redondea hacia abajo. El precio de oferta es opcional y se incluye cuando el descuento es al menos 1%. El estado por defecto es 1 con stock y 2 sin stock, o se puede mapear una columna.
- Las lecturas de cada marca se calculan en la zona seleccionada en Horarios (CDMX por defecto, Bogotá o San José de Costa Rica), independientemente de la zona horaria del servidor. Tras una interrupción del servicio se recupera una ejecución vencida y se continúa con el próximo horario futuro; no se reproducen todos los horarios perdidos.

La autenticación y las cargas utilizan `https://openapi.didi-food.com`, compartido con los demás flujos DiDi Food.

**Antigüedad máxima del archivo (minutos)** admite de 1 a 525600 minutos. El valor inicial es 30. Tequila calcula la antigüedad de todos los candidatos al seleccionarlos, según la última modificación que informa el SFTP (`mtime`). Si quien sube el archivo conserva su fecha original, esta puede diferir de la hora de carga. Tequila acepta archivos cuya antigüedad sea igual o inferior al límite, incluso durante la recuperación. Tequila omite fechas futuras y nombres fuera del patrón. Al descargar comprueba que el tamaño y la fecha de modificación se mantengan estables.

En **Archivos registrados**, Tequila identifica cada archivo por la regla y el nombre exacto, tanto para Full como para Delta. Guarda fecha de modificación, huella del contenido, ejecución, resultado y error. Un archivo ya procesado queda protegido contra envíos duplicados, incluso si cambia su contenido. Para una actualización nueva, usa un nombre nuevo. Si hubo una interrupción antes del primer intento de envío, consulta [Procesamiento y recuperación](#procesamiento-y-recuperación).

**Antes de eliminar registros**, verifica el resultado en DiDi por tienda y revisa si ya hubo una recuperación. Eliminar un registro habilita otra lectura del archivo si sigue vigente y coincide con la regla. Esto puede repetir cambios en todas las tiendas del archivo, incluso en las que ya recibieron la actualización. El permiso de configuración permite eliminar un registro o todos los de la ejecución cuando no hay ejecuciones pendientes o en curso. El archivo remoto y los reportes históricos de envíos se conservan.


### Opciones de archivo

- **Cambiar nombre del archivo**: configura **Reemplazar (regex)** y **Nuevo texto**. Se sustituye la primera coincidencia por texto literal; las demás partes se conservan. Por ejemplo, ^DJ_PVP_DIDI → Procesed produce Procesed_02112026_174910_0103.csv. Se renombra en la misma carpeta SFTP después de que todos los envíos aplicables del archivo sean aceptados, nunca ante rechazos o respuestas inciertas. Los archivos completamente sustituidos por otros más recientes no se renombran. Un regex sin coincidencia deja el nombre intacto. No se permiten rutas ni sobrescrituras. Se conserva el registro original y se reserva un marcador del nuevo nombre antes del renombrado para evitar repetir envíos, incluso si la conexión se interrumpe. Un fallo al renombrar queda en el reporte, sin repetir los envíos ya aceptados.
- **Varias tiendas en un mismo archivo**: corresponde a shopSource: column, por lo que las configuraciones existentes conservan su comportamiento. Se agrupa por la columna app_shop_id y cada tienda recibe su propio menú o stock. Sin marcar, se extrae la tienda del nombre original, antes del renombrado.
- **Usar formato preciosdidi**: configura separador |, encabezados, Windows-1252 y varias tiendas. Mapea tienda A, ID/UPC/nombre B, oferta C, precio regular D y stock F; la columna E no se utiliza. Conserva códigos como FALPAÑ009 y tiendas como 01.

Antes de desplegar, aplicar la migración 20261103010000_sftp_api_file_options y regenerar Prisma Client. Las opciones nuevas quedan desactivadas en reglas existentes; no se cambia su programación. La conversión, separación y payloads se verifican localmente; la aceptación de los códigos por la API real requiere una ejecución con la aplicación configurada.

## Historial y credenciales

La limpieza automática se ejecuta diariamente a las 03:00, hora de Ciudad de México (`America/Mexico_City`) y elimina las ejecuciones finalizadas hace más de 72 horas junto con sus envíos, JSON, respuestas y reportes de archivos. No elimina ejecuciones pendientes o en curso ni modifica las configuraciones, horarios o archivos remotos. Se conservan marcadores internos de nombre de archivo por regla, desvinculados del historial y sin hash ni reporte, para no repetir envíos después de la limpieza. Estos marcadores no aparecen en el historial; la acción explícita de eliminar registros de la regla también puede borrarlos. Requiere aplicar la migración `20261022010000_integration_logs_retention` antes de desplegar el backend. Consulta [INTEGRATION_LOG_RETENTION.md](INTEGRATION_LOG_RETENTION.md) para detalles operativos.

La base guarda por ejecución el modo, origen (manual, programada o recuperación automática), responsable, configuración utilizada, archivos leídos, archivos omitidos, estado y tiempos. Cada intento de envío tiene tienda, nombre y SHA-256 del archivo, endpoint, cantidad de productos, JSON, HTTP, respuesta API, taskID y duración.

En **Historial de lecturas y cargas**, seleccionar una fila o pulsar **Ver envíos** abre un modal con los archivos registrados de esa ejecución, incluidos los errores de lectura, y sus envíos a la API. Ambos listados tienen paginación. **Ver JSON** despliega el detalle justo debajo del envío seleccionado, con opciones para ocultarlo y descargarlo. Puede cerrarse el modal con el botón Cerrar, Escape o al pulsar fuera del modal.

Los timestamps se guardan como `TIMESTAMPTZ` y se muestran en horario MX en el historial de ejecuciones. La próxima lectura usa la zona elegida para la marca. Cada envío también conserva `sent_at_mx` con su zona horaria. `lastUploadAt` indica aceptación de un envío, no finalización de toda la ejecución.

El cuerpo JSON exacto enviado se cifra con AES-256-GCM, usando `APP_SECRET_ENCRYPTION_KEY`, igual que las credenciales de los catálogos centrales. Las ejecuciones guardan las relaciones, sin copiar secretos, y consultan las credenciales vigentes al iniciar el procesamiento. Si una aplicación se elimina, se desactiva o deja de ser compatible, la ejecución falla antes de conectarse. La consulta/descarga expone el JSON con `auth_token` oculto. Las respuestas se depuran de tokens, contraseñas y secretos. No se publican archivos de auditoría en carpetas estáticas.

**Aceptado por API** significa que uploadGrocery recibió el menú. Este módulo conserva el taskID, pero no consulta el estado posterior de publicación. Stock completado corresponde a `errno: 0` del endpoint síncrono.

## Procesamiento y recuperación

La cola BullMQ `sftp-api` usa ejecuciones persistidas primero en PostgreSQL. Cada minuto se reconcilian ejecuciones pendientes con Redis. Hay exclusión por marca mediante bloqueo transaccional y un índice único parcial de ejecuciones activas.

### Fallas temporales de conexión

Si se interrumpe la conexión al SFTP o falla el listado por un problema temporal, Tequila hace hasta tres intentos en total. Cierra cada conexión fallida e inicia otra tras una espera de 2 a 3 segundos y luego de 4 a 5 segundos. Si faltan permisos, las credenciales son incorrectas o la carpeta no existe, detiene la lectura. Estos reintentos solo cubren la conexión y el listado inicial.

### Archivos sin enviar tras una interrupción

Cada minuto, Tequila revisa las lecturas programadas que terminaron con **Error** o **Requiere revisión** hace entre 1 y 10 minutos. Si la regla sigue activa, la lectura interrumpida es la última y quedan archivos vigentes con huella registrada y sin intentos de envío de menú o stock, Tequila puede iniciar una sola **Recuperación automática** (`recovery`). Puedes identificarla en **Historial de lecturas y cargas**. La siguiente lectura programada tiene prioridad y mantiene su horario. Si quedan pendientes, las lecturas posteriores del mismo modo pueden volver a evaluarlos mientras sigan vigentes.

Para recuperar un archivo, Tequila verifica que siga disponible y vigente, que coincidan su contenido y la configuración de la regla, que el modo de carga sea el original (Full o Delta) y que no exista un intento de envío previo de menú o stock. Una consulta de autenticación por sí sola no cuenta como envío de datos. El reporte del archivo recuperado indica la ejecución de origen. Los archivos sustituidos por información más reciente se muestran como **Sustituido por archivo reciente**.

Si el canal se corta durante la descarga inicial, **Lectura pendiente** conserva el nombre y la hora de modificación. En la próxima lectura del mismo modo se exige esa misma fecha, se comprueban el tamaño y la fecha durante la descarga y se valida el contenido completo antes de enviarlo. Si la tienda ya recibió un envío posterior, se omite el archivo. Cuando un archivo incluye varias tiendas, basta con que una haya recibido datos más recientes para omitir el archivo completo.

### Cómo interpretar el historial

- Un archivo **sin intento de envío** quedó pendiente antes de preparar la primera carga de menú o stock. Si reúne las condiciones anteriores, Tequila puede recuperarlo sin que tengas que eliminar su registro.
- **Por confirmar** significa que falta una respuesta verificable. DiDi pudo recibir los datos. Verifica el estado en DiDi por tienda antes de repetir la operación. Tequila excluye de la recuperación automática los archivos con intentos en curso, resultados inciertos o envíos parciales.
- **Requiere revisión** indica que debes revisar los archivos y los intentos por separado. Por ejemplo, si el archivo A llegó a DiDi, el B quedó sin respuesta y el C quedó pendiente antes de preparar su envío, solo el C puede recuperarse automáticamente.
- **Con errores** puede incluir fallas de autenticación de una tienda, rechazos de la API o respuestas sin confirmar. Los demás envíos continúan y la programación se mantiene activa.

Se conservan los primeros 30,000 IDs de producto únicos por tienda y archivo, tanto en Full como en Delta. Las filas de IDs adicionales se descartan y se reporta su cantidad. Si se repite un ID seleccionado, incluso después del límite, se conserva la fila con menor precio efectivo (oferta válida o precio regular), incluido su stock. En empate se conserva la primera; si Delta no tiene precios comparables, también se conserva la primera y se informa. Delta sigue enviando solo ID y stock. Los duplicados, sus filas y la selección quedan en el detalle del archivo registrado, sin convertir la ejecución en error.

Se valida la selección antes del primer envío. Los productos y reportes de cada archivo se guardan temporalmente cifrados en disco; durante los envíos se carga un archivo a la vez, sin acumular todos los menús en memoria. Full conserva el menú completo más reciente por tienda y Delta mantiene el orden de los archivos y sus lotes de stock. Los temporales se eliminan al finalizar o al manejar un error; una terminación forzada del proceso puede dejar temporales cifrados en el directorio temporal del sistema. Las filas con datos de producto inválidos (precio regular o de oferta, stock, UPC, nombre, estado o identificadores) se omiten y se reportan con fila, tienda, producto y motivo. Se envían los productos válidos de cada tienda; los reportes de omisiones permanecen visibles en el archivo procesado. Delta solo valida los campos que necesita para enviar stock. Una tienda sin productos válidos no genera un envío ni un menú vacío. Si todo el archivo queda sin productos válidos, queda con error y no se autentica ni se envía a la API. Los errores de configuración, CSV ilegible o modificaciones durante la descarga siguen deteniendo el archivo; los demás archivos continúan. Límites por lectura: 500 archivos nuevos, 500 MiB en total y 25 MiB por archivo. Los errores de volumen indican la cantidad o el tamaño que excedió su límite. Las expresiones regulares tienen un límite de ejecución de un segundo.

## Instalación

Requiere PostgreSQL, Redis y la clave de cifrado ya utilizada por el proyecto. Antes de iniciar el backend actualizado:

```powershell
cd backend
npx prisma migrate deploy --schema ../prisma/schema.prisma
npm run prisma:generate
npm run build
```

La migración `20261007010000_sftp_to_api` crea tres tablas e incorpora los permisos de consulta, configuración y ejecución para Admin. Super Admin los obtiene del catálogo. Otros roles pueden recibirlos desde Roles y permisos. Recargar la sesión actualiza los permisos del frontend.

La migración `20261007020000_sftp_api_application_relations` enlaza configuraciones existentes por App ID y por conexión SFTP compatible única; si falta una entrada, importa su credencial cifrada al catálogo. Elimina las copias de secretos en reglas y snapshots. Las configuraciones migradas quedan pausadas y las ejecuciones pendientes requieren iniciarse de nuevo, para revisar las relaciones antes de usar el destino DiDi Food. No debe haber ejecuciones en curso durante la migración.

La migración `20261008020000_sftp_api_file_tracking` agrega el límite de antigüedad y los registros de archivos. Recupera los nombres de archivos que ya tienen reportes de envío, vinculándolos con su última ejecución, para no repetirlos tras actualizar. Los reportes de autenticación fallida se muestran con endpoint de autenticación e `itemCount: 0`, porque no se envió una carga de productos.

No se incluyen credenciales ni marcas de ejemplo en la base. La primera conexión real debe realizarse con los datos de una marca configurada desde la interfaz.

## Verificación

```powershell
cd backend
node --test --require ts-node/register --require tsconfig-paths/register test/sftp-api.test.ts test/sftp-api-processor.test.ts test/sftp-api-service.test.ts test/sftp-api-stock-limiter.test.ts
npm run build
cd ../frontend
npm run build
```

Las pruebas de procesamiento simulan SFTP y la API: no modifican tiendas reales. Cubren Full, Delta, mapeo, dinero, CSV, horarios MX, auditoría cifrada, aislamiento de fallos por tienda, límites de antigüedad, interrupciones, deduplicación por nombre y reprocesamiento después de borrar registros.

## Revisión de CodeQL

El buscador valida que `q` sea un texto antes de truncarlo: parámetros repetidos o estructurados reciben HTTP 400. Los regex son configurables de forma intencional; se limitan a 500 caracteres y tanto su compilación como sus coincidencias pasan por el mismo límite de ejecución de un segundo, sin interpolar patrones en código. Escapar los metacaracteres impediría configurar filtros y grupos de captura.

La alerta de MD5 en `didi-header-sign` se conserva visible para revisión: corresponde al esquema de firma que utiliza la integración DiDi Grocery, sobre HTTPS. Sustituirlo por SHA-256 sin soporte del proveedor cambiaría la firma enviada. No se ha desactivado la regla de CodeQL ni descartado la alerta; cualquier excepción de compatibilidad requiere revisión. El cifrado de auditorías usa AES-256-GCM y los hashes de archivos usan SHA-256.

## Productos adicionales

En **Integrations → Productos adicionales SFTP** se selecciona una marca y su aplicación API entre las configuraciones existentes de SFTP to API. Cada configuración guarda una lista JSON de hasta 3,000 productos con `app_item_id` (texto alfanumérico de hasta 50 caracteres), `price` (pesos, positivo) y `stock` (entero no negativo). Guardar reemplaza la lista; `[]` la vacía. Se usan los permisos de consulta y configuración de SFTP to API.

En los siguientes Full manuales o programados, los productos se incorporan a las tiendas del archivo seleccionado registradas en la marca. `app_item_id` conserva ceros iniciales y también se usa como UPC/EAN y `item_name`; `price` se convierte a centavos con la misma función decimal del CSV. Un ID ya presente en el SFTP conserva los datos del archivo y deja un reporte. Delta no incorpora ni actualiza estos productos. Guardar la lista no inicia envíos y las ejecuciones ya creadas conservan su snapshot.

Se utilizan las categorías Despensa del menú generado por el SFTP, con hasta 3,000 productos por categoría y 30,000 por tienda. Si los adicionales no caben en esas categorías, el archivo falla antes de enviarse; no se crea una categoría extra para ellos. Un archivo sin productos válidos conserva el comportamiento de error existente.

Antes de desplegar, aplicar `20261124010000_sftp_api_additional_products` y regenerar Prisma Client. Las configuraciones existentes comienzan con una lista vacía.
