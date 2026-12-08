# Recurrente · Versión Móvil Android (APK con Capacitor)

Copia independiente del proyecto original adaptada para compilar como **aplicación Android (.apk)** con **Capacitor**, eliminando todas las funciones PWA y añadiendo:

1. **Sin funciones PWA**: eliminados `manifest.json`, `sw.js`, Service Worker, banners de actualización, botón de instalación web y guía iOS.
2. **Autenticación multiusuario (Login, Registro y Perfil)**:
   - Funciona **100% offline dentro del APK** con cuentas locales cifradas (`PBKDF2 SHA-256`) y bases de datos IndexedDB completamente aisladas por usuario (`RecurrenteData_<userId>`).
   - También incluye **backend Node.js + SQLite multiusuario** (`server.js`) con contraseñas cifradas (`scrypt`), tokens de sesión y sincronización automática si despliegas el servidor (por ejemplo en Render) y colocas su URL en `www/config.js` o en **Ajustes → Servidor**.
3. **Validaciones estrictas por contexto en cada campo**:
   - **Precios y presupuestos**: bloquean letras (`e`, `E`), signos negativos (`-`), `+` y símbolos inválidos en tiempo real; máximo 2 decimales y rangos válidos.
   - **Días de alerta**: solo enteros positivos del `1` al `30`.
   - **Nombre completo**: solo letras y espacios (`2–60` caracteres), sin números ni símbolos.
   - **Correo electrónico**: formato estándar sin espacios.
   - **Contraseña**: mínimo 8 caracteres, 1 mayúscula, 1 minúscula y 1 número + confirmación.
   - **Nombre de servicio personalizado y notas**: sanitización contra `< >` y caracteres de control, límites de longitud y contador en vivo.
   - **Fecha de próximo cobro**: fecha real de calendario (`AAAA-MM-DD`) dentro de rango razonable.
   - **URL de servidor**: validación `http://` / `https://`.
4. **Manejo centralizado de errores** (`www/js/errors.js` + `server.js`):
   - Captura global de errores no controlados y promesas rechazadas.
   - Traducción de errores de red, timeout, sesión expirada (`401`), correo duplicado (`409`), almacenamiento lleno y validación (`400`) a mensajes claros en español.

## Estructura del proyecto

- `www/` — Carpeta web empaquetada dentro del APK por Capacitor (`index.html`, `styles.css`, `config.js`, `js/*`).
- `android/` — Proyecto nativo Android generado por Capacitor para compilar el `.apk`.
- `capacitor.config.json` — Configuración del empaquetado Android (`appId: com.recurrente.app`).
- `server.js` — Backend opcional Node.js + SQLite multiusuario.
- `test-api.js` — Pruebas automatizadas de autenticación, aislamiento, validaciones y manejo de errores.

## Ejecutar pruebas del backend

```bash
node test-api.js
```

## Generar el archivo APK en Android Studio

1. Si modificas algo dentro de `www/`, sincroniza los cambios al proyecto Android:
   ```cmd
   npx.cmd cap sync android
   ```
2. Abre Android Studio y selecciona **Open** → elige la carpeta `android/` dentro de `Subscription-manager-apk` (o ejecuta `npx.cmd cap open android`).
3. Espera a que termine la sincronización de **Gradle**.
4. Para un **APK de prueba (Debug)**:
   - Ve al menú superior: **Build → Build Bundle(s) / APK(s) → Build APK(s)**.
   - El APK se generará en `android\app\build\outputs\apk\debug\app-debug.apk`.
5. Para un **APK firmado para distribución (Release)**:
   - Ve a **Build → Generate Signed Bundle / APK…** → elige **APK** → crea o selecciona tu archivo `.jks` (Keystore) → elige **release** → **Create**.
   - El APK firmado quedará en `android\app\build\outputs\apk\release\app-release.apk`.
