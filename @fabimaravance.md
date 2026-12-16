# Memoria del proyecto Fabimar Avance

## Identidad y repositorio

- Aplicación: [Fabimar Avance](https://fabimaravance.web.app/), control de planta para avance de descabezado.
- Repositorio: `jeffdfr87-spec/jeffersonapptic`, rama `main`.
- Proyecto Firebase de destino: `fabimarapp`, en la cuenta personal `jeffersonfigueroarosales@gmail.com`.
- Base Firestore de destino: `(default)`, edición Standard, región `southamerica-west1`, plan Spark.
- Hosting de destino: sitio `fabimarapp`.
- Proyecto anterior de origen: `jeffersonapptic`; base `fabimaravance`, región `southamerica-west1`; hosting `fabimaravance`.
- Cuenta propietaria raíz: `jefferson@jeffersonapptic.com`. La aplicación y las reglas identifican al propietario por este correo.
- No guardar claves, tokens ni secretos en esta memoria.

## Estado de migración

- La app web ya está configurada para `fabimarapp`; Firestore Standard `(default)`, proveedor Email/Password y reglas/índices están preparados en el proyecto destino.
- La copia de cuentas de Auth y documentos de Firestore todavía debe completarse y verificarse antes de cambiar el uso operativo a Hosting `fabimarapp`.
- El proyecto anterior se conserva intacto como origen y respaldo hasta confirmar que Auth, nómina, tarifas, pesadas, empresas, historial y pesajes pendientes estén completos en el destino.
- No habilitar Blaze/facturación. La exportación/importación administrada de Firestore requiere Blaze; planificar la copia documento por documento con la cuota gratuita de Spark.
- Las pesadas pendientes guardadas en el navegador de `fabimaravance.web.app` deben sincronizarse en el origen antes del corte, o transferirse explícitamente desde la cola local.

## Límites acordados

- Mantener las funciones nuevas dentro del plan Spark: no depender de Blaze ni agregar Cloud Functions para estos flujos.
- Usar Firestore del lado del cliente con reglas que limiten las operaciones administrativas al propietario.
- Zhonglian (`companies/zhonglian`) es la empresa base histórica y no se debe eliminar; documentos legados sin `companyId` pertenecen a Zhonglian.
- Conservar el contador global y los consecutivos de pesadas al eliminar una empresa.

## Acceso y empresas

- Se permiten hasta dos empresas registradas sin autorización extra.
- Las empresas adicionales generan una solicitud que solo el propietario puede aprobar o rechazar. El propietario puede autorizar y crear directamente.
- Solo el propietario puede ver y usar «Eliminar empresa…», colocado después de «Crear nueva empresa…» en el selector de empresa.
- La lista de eliminación indica si cada empresa tiene datos o está vacía. Las vacías se eliminan sin confirmación. Las que tienen datos requieren un diálogo explícito con «Aceptar y eliminar» o «Cancelar».
- En el selector de empresa, las empresas activas que tienen datos se distinguen con fondo azul y letras beige.
- El indicador del encabezado representa el estado de internet: rojo sin conexión, amarillo al conectar o comprobar, verde cuando responde una comprobación HTTP al mismo sitio. Se sondea cada 30 s, sin lecturas Firestore.
- La nómina es un padrón global compartido entre empresas. `employees/{employeeId}.companyId` conserva el contexto en el que se creó el perfil, no una empresa definitiva ni una pertenencia exclusiva.
- Al mostrar NOMINA o seleccionar a una persona para pesar, la empresa visible/operativa corresponde a la empresa activa. Los perfiles activos se comparten entre empresas; solo quien creó el perfil y los administradores pueden editarlo.
- Cada sesión de pesada conserva su `companyId`, por lo que el trabajo diario permanece en la empresa donde se hizo. La consulta personal agrupa libras e importes por fecha y empresa.
- Los pagos siguen guardados por persona y fecha, sin empresa. Si una persona trabaja en varias empresas el mismo día, el pago no se duplica en filas por empresa y solo se presenta en el saldo diario/persona.
- La eliminación bloquea nuevas escrituras mientras corre, elimina datos operativos de esa empresa (registros, asignaciones, pesadas y sus entradas/eventos), y libera un espacio del límite de empresas. Conserva los perfiles compartidos, sus fotos y recibos globales de pago.
- Si una eliminación se interrumpe, debe poder reanudarse desde la lista. La cancelación antes de borrar los datos restablece la empresa.
- No eliminar documentos de nómina legados ni datos compartidos/globales al borrar una empresa.

## Flujos de operación ya solicitados

- En el formulario de pesaje, el cuadro azul muestra las libras netas del peso ingresado (balanza menos 5 lb por gaveta). El cuadro beige muestra las libras netas ya acumuladas de esa persona, sin sumar el peso en edición. El peso se añade al acumulado al pulsar «+» o «Guardar este pesaje».
- Junto al buscador de la nómina de la pesada abierta se muestra el total neto guardado de todas las personas. Incluye pesajes pendientes de sincronización una sola vez.
- Los pesajes pendientes permanecen en el dispositivo hasta recibir confirmación de Firestore; se reintentan con el mismo ID para evitar duplicados. Antes de enviarlos se recalculan tara y libras netas a partir del peso de balanza y las gavetas, incluso si fueron guardados por una versión anterior. Los errores de sincronización deben mostrarse con una causa útil y nunca borrar el dato local.
- El primer pesaje positivo y `positiveEntryId` se guardan en la misma transacción. La regla de esa actualización debe evaluarse antes de las reglas de cierre y anulación: con el orden anterior Firestore alcanzaba el límite de 1.000 expresiones y devolvía `permission-denied`. Si se agota la cuota de Firestore, pausar los reintentos progresivamente; nunca descartar la cola local.
- La lista de empresas y solicitudes del propietario tiene caché local y debe permanecer visible cuando Firestore agote la cuota diaria. Mostrar el motivo concreto (`resource-exhausted`) en los avisos y reanudar listeners automáticamente con pausas largas. La aplicación ya usa caché local persistente de Firestore.
- En la tabla de «NOMINA», nombres y apellidos tienen un aumento del 50% respecto al tamaño base de las celdas; cédula, ID y detalles complementarios conservan su tamaño.
- «Recuperación» es solo para el propietario y sus fechas predeterminadas son desde hoy hasta hoy, editables manualmente.
- En «Pesadas», el filtro de fecha inicia desde hoy hasta hoy y se puede cambiar.
- El PDF de una fila contiene solo esa pesada y su botón va con fondo rojo y texto blanco en negrita. El PDF superior genera un solo archivo para el rango seleccionado.
- «Contador» se aplica a todas las pesadas del rango seleccionado; solo administradores pueden ingresar ese valor.
- La consulta de pagos permite leer un QR o buscar por nombre/cédula y, al consultar, cargar los datos de una sola persona para reducir lecturas de Firestore.

## Código y reglas

- Interfaz y flujos generales: `public/index.html`, `public/app.js`, `public/styles.css`.
- Registro de pesadas: `public/workflow.js`.
- Consulta de pagos: `public/weighing-payments.js`.
- Seguridad y validación del cliente: `firestore.rules`.
- Índices de consultas compuestas: `firestore.indexes.json`.
- Desplegar cambios de interfaz y reglas a Hosting y Firestore; no desplegar Functions para estas características.

## Sincronización y cuota diaria de Firestore

- El 15 dic 2026, las lecturas de empresas, nómina, tarifas, pesadas y bitácora devolvieron `resource-exhausted` por agotamiento de las unidades diarias gratuitas de lectura del proyecto. La facturación está deshabilitada. No habilitar facturación ni cambiar de plan sin autorización explícita del propietario.
- Las lecturas de pesadas deben limitarse al día de trabajo o al rango que el usuario seleccionó. Para usuarios no administradores, incluir también `companyId`; el índice compuesto de `weighingSessions(companyId ASC, fecha ASC)` ya está creado y listo.
- La consulta personal de pagos debe resolver primero a una persona y consultar sus entradas por `employeeId` y rango de fechas. Evitar leer las entradas completas de todas las pesadas.
- Todos los listeners de tarifas, pagos, nómina, pesadas y empresas deben reintentar cuando el error sea temporal. Para `resource-exhausted`, `public/firestore-retry.js` espera el restablecimiento diario de Firestore en horario del Pacífico y hace reintentos espaciados al inicio de ese período.
- Conservar la caché persistente y la bandeja local de pesajes. Nunca borrar pesajes locales hasta recibir confirmación del servidor. Mostrar el error de cuota junto a las listas cuando no haya datos en caché para que la pantalla no sugiera que los datos están vacíos.
- El cliente y las reglas actuales requieren lecturas autorizadas del servidor para verificar los datos antes de sincronizar pesajes. Mientras la cuota esté agotada, no afirmar que las escrituras pendientes ya se sincronizaron. Reanudar automáticamente al restablecerse la cuota.

