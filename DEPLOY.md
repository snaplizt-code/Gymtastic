# Despliegue en Easypanel

## Cómo funciona
- `public/`: la app (PWA). Guarda en `localStorage` y sincroniza con el servidor cuando hay internet.
- `server/server.js`: servidor Node 24 sin dependencias. SQLite integrado (`node:sqlite`) en `/data/gymtastic.db`.
- Sin conexión: la app abre desde la caché del service worker y los registros quedan pendientes. Se suben al volver la conexión.
- Tabla `sessions` = estado actual por semana/día. Tabla `sessions_log` = historial de cada guardado (nunca se borra).

## Pasos
1. Sube el proyecto a un repositorio de GitHub (privado está bien si configuraste el token en Easypanel).
2. En Easypanel: **New Service → App**.
3. **Source → GitHub**: `usuario/repositorio`, rama `main`, Build Path `/`.
4. **Build → Dockerfile**, ruta `Dockerfile`.
5. **Environment**:
   ```
   AUTH_USER=tu_usuario
   AUTH_PASSWORD=una_clave_larga
   ```
6. **Storage → Add Mount → Volume**: Mount Path `/data`. Sin esto la base se pierde en cada deploy.
7. **Domains**: puerto de destino `3000`. Easypanel emite el HTTPS (necesario para el service worker).
8. **Deploy**.
9. Opcional: en **Storage** programa un backup del volumen.

## Primer uso
- Abre la URL en el celular, introduce usuario y clave, y "Añadir a pantalla de inicio".
- Abre la app una vez con internet para que se guarde en caché.
- Tus datos actuales del navegador se suben solos en la primera sincronización. Si usas otro navegador, usa Exportar/Importar backup.

## Respaldo manual
`GET /api/export` descarga sesiones e historial completo en JSON.

## Probar en local
```
node server/server.js        # http://localhost:3000, datos en ./data
```
