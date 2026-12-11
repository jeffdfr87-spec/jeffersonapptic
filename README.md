# Fabimar · Avance de descabezado

Aplicación web para registrar los kg recibidos y descabezados por lote, turno y responsable. El resumen se actualiza en tiempo real y permite exportar la bitácora a CSV.

## Firebase

- Proyecto: `jeffersonapptic`
- Web app alias: `jeffersonapptic`
- Hosting: `https://fabimaravance.web.app`
- Firestore Enterprise database: `fabimaravance`
- Región: `southamerica-west1` (Santiago)
- Colección: `registros`
- Inicio de sesión: Firebase Authentication con correo y contraseña

La configuración web está en `public/firebase-config.js`; contiene identificadores públicos del SDK. Las reglas de Firestore restringen los datos al usuario administrador configurado en `firestore.rules`. No guardes contraseñas en este repositorio.

## Ejecución y despliegue

La interfaz es una SPA estática que importa el SDK modular de Firebase desde el CDN oficial. Se puede abrir desde un servidor estático local. Con Firebase CLI autenticado y el proyecto seleccionado, publica Hosting, Auth y reglas con:

```sh
firebase deploy --only auth,firestore,hosting
```

Las reglas son un prototipo con validaciones de campos, límites de tamaño y control de administrador. Revísalas antes de agregar más usuarios o compartir ampliamente la app.

