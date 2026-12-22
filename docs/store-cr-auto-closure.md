# Cierre automático por CR de tienda

En **Integraciones → Alertas de CR**, selecciona una marca y abre **Configuración**. Las alertas de marca y los cierres de tienda se activan de forma independiente.

## Reglas de cierre

| Campo de la marca | Valor inicial | Función |
| --- | --- | --- |
| `crAutoClosureEnabled` | Desactivado | Habilita el cierre automático de tiendas. |
| `crAutoClosureMinOrders` | 3 | Mínimo de órdenes computables para la regla de CR bajo. |
| `crAutoClosureThreshold` | 50% | Se solicita el cierre cuando el CR es estrictamente inferior al umbral. |
| `crAutoClosureConsecutiveCancellations` | 0 | Con un entero positivo X, se solicita el cierre si las últimas X órdenes terminadas son cancelaciones computables. El valor 0 desactiva esta regla. |

La racha de cancelaciones puede cerrar la tienda aunque tenga menos órdenes que el mínimo para CR. Con mínimo 5 y racha 3, tres cancelaciones consecutivas bastan. El CR se obtiene dividiendo las completadas entre la suma de completadas y cancelaciones computables. Cuentan las cancelaciones 902, 921, 922, 923, 961, 971 y 981. Una completada o una cancelación excluida (901) interrumpe la racha. Las órdenes en curso quedan fuera. Se ordena por hora de terminación, con desempate por hora de creación y después por el ID de la orden, de mayor a menor.

Por ejemplo, una tienda con 11 órdenes completadas seguidas de 4 cancelaciones computables tiene un CR de 73.33%. Con mínimo 3, umbral 60% y 3 consecutivas, se solicita el cierre por las cancelaciones finales.

Tequila revisa las cancelaciones computables recientes cada minuto. Para esas tiendas compara los pedidos del día con las mismas reglas que usa la conciliación general, que se ejecuta cada 10 minutos. Las alertas por marca conservan ventanas de 15 minutos. El horario de evaluación va de 06:00 a 03:00 del día siguiente, hora de Ciudad de México. El último corte es el de las 03:00 y se permite reintentar su procesamiento hasta las 03:14. Los pedidos que terminan después del último corte y antes del cambio de día operativo quedan fuera de la siguiente jornada. El acumulado comienza a las 04:00 del día operativo de cada marca en Ciudad de México para MX, Bogotá para CO y Costa Rica para CR. Antes de las 04:00 se usa el día operativo anterior. Los intervalos incluyen el inicio y excluyen el final.

El monitor usa los pedidos de cada aplicación y las tiendas de la marca. Consulta las cancelaciones genéricas (170) en DiDi al recibir el webhook y reintenta periódicamente los casos pendientes. El historial los muestra como «En proceso de clasificación». Quedan fuera del CR y no unen dos rachas de cancelaciones. Si las órdenes conocidas ya cumplen el criterio de CR bajo o el de cancelaciones consecutivas, Tequila solicita el cierre aun con pedidos pendientes. Si no se cumple ningún criterio y quedan pedidos por clasificar, registra `incomplete`. El siguiente corte vuelve a evaluar el acumulado.

## Ejecución y protección de Auto Open

El historial conserva el primer resultado con actividad y los cambios en métricas, reglas o IDs de las órdenes utilizadas. Las revisiones rápidas solo guardan las decisiones que solicitan cierre. Las conciliaciones omiten tiendas sin pedidos terminados y agrupan hasta 250 evaluaciones informativas en cada escritura. Solo una posible solicitud de cierre requiere un bloqueo exclusivo de marca durante la decisión. Un reinicio puede registrar otra instantánea de una tienda sin cambios en el siguiente corte. Una solicitud de cierre por tienda y día operativo se persiste antes de llamar a DiDi. El cierre utiliza `/v1/shop/shop/setStatus`, `biz_status: 2` y `auto_switch: 2`, como grocery_tools.

La solicitud se reclama mediante actualización condicional, con hasta tres intentos. Antes de enviar, se verifica de nuevo que la aplicación y su webhook estén activos, que la tienda siga asociada a la marca/aplicación, que la función siga activada y que aún se cumpla alguna de las dos reglas de cierre. Un cierre cancelado por revalidación puede volver a solicitarse en una evaluación posterior si vuelve a cumplir la regla. Un cierre confirmado nunca se repite durante ese día operativo. Una respuesta explícita de error se registra como `failed`; un timeout o un fallo de persistencia después del envío se registra como `unknown`, no como éxito.

Auto Open omite tiendas con solicitudes pendientes, en proceso, confirmadas o de resultado incierto hasta terminar su día operativo. Comprueba la protección al preparar cada lote, también en dry-run, y de nuevo inmediatamente antes de llamar a DiDi. El permiso final y la creación/ejecución del cierre comparten el bloqueo de marca de PostgreSQL, para evitar que una apertura simultánea deshaga un cierre. El resumen de Auto Open, las tarjetas de cada país y el desglose por marca muestran **Protegidas por CR hoy**. Estas tiendas se descuentan de las incluidas y se pueden filtrar en **Ver tiendas**. Las categorías son excluyentes. Si coinciden varias causas, primero se cuenta la falta de aplicación activa, luego la emergencia vigente y por último la protección de CR. La vista se actualiza cada minuto.

La protección termina a las siguientes 04:00 locales aunque la configuración se desactive después de un cierre. Esta integración no envía reaperturas: Auto Open podrá abrir la tienda en su próxima ejecución elegible, respetando las demás protecciones, como Store Emergencies. Las operaciones manuales de Forced Open conservan su comportamiento; la regla solicitada protege específicamente Auto Open. Una petición de cierre caducada no se ejecuta durante otro día operativo.

## Consulta de órdenes

En **Cierres** y **Evaluaciones** se puede buscar por nombre o ID de tienda y consultar páginas de 100 registros. **Ver IDs** permite copiar los `order_id` por categoría. La racha final es un subconjunto de las canceladas. En un cierre confirmado se guardan los datos de la revalidación anterior al envío, aunque difieran de la evaluación inicial. Los registros de cierre anteriores a la migración muestran **Sin IDs** porque solo las evaluaciones guardaban ese detalle.

## D-Chat y despliegue

Configurar `DCHAT_URL` y **`DCHAT_STORE_CLOSURE_GROUP_ID`** con el grupo específico de cierres de grocery_tools. No se usa `DCHAT_GROUP_ID` como alternativa. Docker Compose de producción pasa la nueva variable al backend.

El historial distingue estado del cierre y estado de su notificación. D-Chat recibe mensajes claramente distintos para cierre confirmado, fallido o incierto. Se reintenta la notificación hasta tres veces sin volver a cerrar la tienda. Como el contrato D-Chat no tiene clave de idempotencia, una caída tras aceptar el mensaje puede provocar una notificación duplicada.

Aplicar las migraciones, incluida `20261215010000_store_cr_consecutive_cancellations`, regenerar Prisma y desplegar backend y frontend. Las marcas existentes mantienen sus reglas hasta que se configure un número de cancelaciones consecutivas mayor que cero.

El coordinador separa el cálculo, los cierres, la clasificación y las notificaciones. Cada minuto intenta tramitar hasta 20 solicitudes pendientes, con dos cierres simultáneos como máximo. La consulta de cancelaciones y la entrega a D-Chat no forman parte de la ruta de cierre. Una restricción de unicidad impide registrar dos decisiones para la misma tienda y el mismo instante de corte. Tras una caída prolongada se usa el acumulado vigente en el siguiente corte.

## Verificación

Las pruebas de `store-cr.test.ts` cubren reglas, día operativo, duplicados, aislamiento por tienda/aplicación, revalidación, respuestas de DiDi, fallos de confirmación, grupo específico, notificaciones y bloqueo/expiración de Auto Open. `auto-open-release.test.ts` prueba las omisiones por CR en dry-run y live, y el bloqueo que aparece entre la selección y la apertura. No realizan cierres ni envíos reales.
