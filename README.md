# Fabimar · Control de avance de descabezado

Aplicación responsive para administrar personal, asignaciones por empresa, fecha y turno, y registrar pesadas de gavetas durante la jornada. Cada pesada calcula libras netas descontando 5 lb por gaveta; las sesiones se numeran automáticamente, conservan su historial y se pueden exportar a CSV.

## Acceso y permisos

- El registro está limitado al dominio `@favimaravance.com` y queda pendiente de aprobación.
- La cuenta raíz debe verificar su correo para habilitar privilegios administrativos; el personal no necesita verificación.
- La cuenta principal `jefferson@jeffersonapptic.com` aprueba o rechaza registros, aprueba o rechaza solicitudes de recuperación, asigna administradores delegados y es la única que puede suspender o dar de baja usuarios.
- Los administradores delegados pueden consultar información de todas las empresas, pero no gestionar usuarios. Los usuarios aprobados ven sus propios registros.
- La primera empresa disponible es Zhonglian. Las empresas, nóminas, asignaciones, pesadas y solicitudes se guardan en Firestore.
- Las personas y las fotos no se eliminan físicamente. Las fotos se guardan en Firestore como versiones inmutables; quitar una foto la archiva.

## Firebase

- Proyecto: `jeffersonapptic`
- Sitio: `https://fabimaravance.web.app`
- Firestore: base `fabimaravance`, región `southamerica-west1`
- Authentication: correo y contraseña, sin verificación de correo
- Firebase Hosting: contenido estático dentro de `public/`

`public/firebase-config.js` contiene configuración pública del SDK web. La seguridad de los datos depende de Authentication y de `firestore.rules`; no se deben agregar contraseñas, claves privadas ni archivos de nómina al repositorio.

## Funciones del servidor

`functions/` contiene las operaciones privilegiadas para enviar solicitudes de recuperación, emitir contraseñas temporales que obligan a cambiar la contraseña al ingresar y dar de baja cuentas de Authentication conservando sus registros. Estas operaciones usan Firebase Admin SDK y no aceptan decisiones de rol provenientes del navegador.

Cloud Functions requiere que el proyecto tenga el plan Blaze con una cuenta de facturación vinculada; pueden aplicarse cargos por uso. Sin esas funciones desplegadas, recuperación, contraseña temporal y baja segura de cuentas no estarán disponibles. La aprobación y el rechazo de solicitudes de acceso sí quedan protegidos por las reglas de Firestore.

## Desarrollo y despliegue

Sirve `public/` con un servidor HTTP local compatible con módulos ES y Firebase SDK. Con Firebase CLI autenticado, se puede publicar el frontend y las reglas:

```sh
firebase deploy --only firestore,hosting
```

Cuando el proyecto tenga facturación Blaze habilitada, instala las dependencias de servidor desde `functions/` y despliega las funciones:

```sh
cd functions
npm install
cd ..
firebase deploy --only functions
```

Las reglas restringen las lecturas y escrituras por propietario y rol, deniegan borrados físicos y validan la forma de los datos. Revísalas y verifícalas antes de ampliar el acceso o compartir la aplicación ampliamente.

