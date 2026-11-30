import { NombreUpstream } from '../config/entorno';

/**
 * Seguridad de una ruta en el borde:
 *
 * - `publica`: el gateway no mira el token. El Authorization (si viene) pasa intacto y el servicio
 *   decide. Un token inválido en una ruta pública NO se rechaza aquí: es el servicio el que sabe
 *   si la ruta lo usa (p. ej. /identity/v1/auth/me lo exige; /graphql lo ignora).
 * - `token`: exige un token válido de identity con todos los `scopes` (vacío: solo un token
 *   válido). Sin él, 401/403/503 en el borde y la petición no llega al servicio.
 * - `contrato`: la seguridad sale del OpenAPI del core (copia en contracts/), operación por
 *   operación: del v1 (/flights/v1) o del v2 (/api/v2). Lo que ese contrato no declara (otro
 *   método, otra ruta) depende de `noDeclarada`: `token` exige un token válido sin scopes (v1,
 *   como hasta ahora); `negar` responde 404 sin llegar al servicio (v2: Booking solo ve lo que el
 *   contrato publica). Ver resolver-ruta.ts.
 */
export type Seguridad =
  | { modo: 'publica' }
  | { modo: 'token'; scopes: readonly string[] }
  | { modo: 'contrato'; contrato: VersionContrato; noDeclarada: 'token' | 'negar' };

/** Los dos contratos del core: v1 (/flights/v1, 1.5.0.0) y v2 (/api/v2, Booking Prototipo). */
export type VersionContrato = 'v1' | 'v2';

export interface ReglaRuta {
  /**
   * Segmentos separados por `/`, comparados en minúsculas. `*` es un segmento cualquiera y `**`
   * (solo al final) cero o más segmentos.
   */
  patron: string;
  /**
   * Los métodos EXACTOS a los que aplica la regla (en mayúsculas; HEAD no cuenta como GET). Con otro
   * método la regla no coincide y la petición sigue a la regla que viene después. Sin este campo,
   * aplica a cualquiera.
   */
  metodos?: readonly string[];
  /** A quién va. `gateway`: lo responde el propio gateway (salud). */
  destino: NombreUpstream | 'gateway';
  seguridad: Seguridad;
  /** Además del global, un contador más estricto por IP y por ruta (fuerza bruta). */
  limiteEstricto?: boolean;
  /**
   * Con `limiteEstricto`, el tope del core para esa ruta, por IP y ventana: el límite efectivo es el
   * menor entre este y RATE_LIMIT_STRICT_MAX, así que el borde nunca es más permisivo que el core.
   */
  limiteEstrictoMax?: number;
  /**
   * La plantilla con nombre para spans, métricas y logs, en lugar de la que sale del patrón (`*` →
   * `{id}`): `/flights/v1/kiosk/bookings/{bookingId}/check-in`. Es siempre un texto fijo de la
   * tabla, nunca la ruta pedida.
   */
  plantilla?: string;
  /** Tope del cuerpo en bytes: el del servicio de destino (más grande, 413 sin llegar a él). */
  cuerpoMaximo: number;
  /**
   * La ÚNICA excepción a "ninguna regla reescribe la ruta": la ruta fija con que llega al
   * upstream (la query pasa igual). Solo para patrones sin comodines: /api/v2/oauth2/token, que
   * el contrato v2 declara (tokenUrl relativo a /api/v2) y que identity sirve en /oauth2/token.
   */
  rutaUpstream?: string;
  /** Por qué la regla es así, para `npm run rutas:listar` y docs/RUTAS.md. */
  nota: string;
}

/** 100 kB, como `LIMITE_CUERPO = '100kb'` del core, el BFF, identity y el notifier. */
export const CUERPO_100KB = 100 * 1024;

const PUBLICA: Seguridad = { modo: 'publica' };
const CONTRATO_V1: Seguridad = { modo: 'contrato', contrato: 'v1', noDeclarada: 'token' };
const CONTRATO_V2: Seguridad = { modo: 'contrato', contrato: 'v2', noDeclarada: 'negar' };

/**
 * Lo que nunca se enruta, se evalúe antes que la tabla y pase lo que pase en ella. Responde 404,
 * igual que una ruta que no existe, sin tocar ningún upstream:
 * - /internal/**: la API interna del notifier (core → notifier).
 * - /metrics: las métricas van en su propio puerto (METRICS_PORT), que el ingress no expone; en el
 *   puerto público no existen, ni las del gateway ni las de ningún servicio.
 */
export const RUTAS_BLOQUEADAS: readonly string[] = ['/internal/**', '/metrics/**'];

/**
 * La tabla de rutas del gateway: la primera regla que coincide decide. Ninguna reescribe la
 * ruta (cada servicio conserva su prefijo), salvo /api/v2/oauth2/token (ver `rutaUpstream`). Lo
 * que no está aquí es 404 (también /api/docs y /api/v2/docs de cada servicio y el gRPC del core,
 * que no se exponen).
 */
export const TABLA_RUTAS: readonly ReglaRuta[] = [
  // --- el propio gateway ---------------------------------------------------------------------
  {
    patron: '/health',
    destino: 'gateway',
    seguridad: PUBLICA,
    cuerpoMaximo: 0,
    nota: 'Vivo',
  },
  {
    patron: '/health/ready',
    destino: 'gateway',
    seguridad: PUBLICA,
    cuerpoMaximo: 0,
    nota: 'Configuración cargada (no depende de los upstreams)',
  },
  {
    patron: '/health/upstreams',
    destino: 'gateway',
    seguridad: PUBLICA,
    cuerpoMaximo: 0,
    nota: 'Informativo: la salud de cada servicio, con 2 s de plazo',
  },

  // --- bff -----------------------------------------------------------------------------------
  {
    patron: '/graphql',
    destino: 'bff',
    seguridad: PUBLICA,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Lecturas públicas (searchFlights, seatMap, flightStatus); el BFF limita por operación',
  },
  {
    patron: '/graphql/mobile',
    destino: 'bff',
    seguridad: PUBLICA,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Superficie GraphQL de la app móvil (BFF 0.3.1): misma configuración que /graphql; segmento exacto',
  },

  // --- notifier ------------------------------------------------------------------------------
  {
    patron: '/flights/v1/webhooks',
    destino: 'notifier',
    seguridad: { modo: 'token', scopes: ['flights:webhooks'] },
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Suscripciones (contrato del core 1.5.0.0); el core con WEBHOOKS_MODE=notifier da 404',
  },
  {
    patron: '/flights/v1/webhooks/*',
    destino: 'notifier',
    seguridad: { modo: 'token', scopes: ['flights:webhooks'] },
    cuerpoMaximo: CUERPO_100KB,
    nota: 'DELETE /webhooks/{id}',
  },

  // --- core ----------------------------------------------------------------------------------
  {
    patron: '/flights/v1/admin/**',
    destino: 'core',
    seguridad: { modo: 'token', scopes: ['flights:admin'] },
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Catálogo y administración: fuera del contrato; el core exige flights:admin',
  },
  {
    patron: '/flights/v1/health',
    destino: 'core',
    seguridad: PUBLICA,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Salud del core (fuera del contrato), la que usa scripts/smoke.sh del core',
  },
  {
    patron: '/flights/v1/auth/**',
    destino: 'core',
    seguridad: PUBLICA,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Login local del core: con AUTH_MODE=external no existe (404 del core)',
  },

  // --- kiosko y salidas: del core, fuera del contrato v1 (fase F1c) ---------------------------
  // Públicas para el borde, con los métodos exactos. En el kiosko el core las protege con su propia
  // sesión (`Authorization: Kiosk <token>`, que NO es un JWT): el gateway no la mira, la reenvía
  // intacta y nunca la registra. El límite estricto cuenta por ruta, con el tope del core.
  {
    patron: '/flights/v1/kiosk/lookup',
    metodos: ['POST'],
    destino: 'core',
    seguridad: PUBLICA,
    limiteEstricto: true,
    limiteEstrictoMax: 10,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Kiosko: busca la reserva por PNR y apellido y abre la sesión. Core: 10 por minuto',
  },
  {
    patron: '/flights/v1/kiosk/bookings/*/check-in',
    metodos: ['POST'],
    plantilla: '/flights/v1/kiosk/bookings/{bookingId}/check-in',
    destino: 'core',
    seguridad: PUBLICA,
    limiteEstricto: true,
    limiteEstrictoMax: 20,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Kiosko: check-in con la sesión `Authorization: Kiosk <token>` (no es JWT). Core: 20 por minuto',
  },
  {
    patron: '/flights/v1/kiosk/bookings/*/boarding-passes',
    metodos: ['GET'],
    plantilla: '/flights/v1/kiosk/bookings/{bookingId}/boarding-passes',
    destino: 'core',
    seguridad: PUBLICA,
    limiteEstricto: true,
    limiteEstrictoMax: 60,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Kiosko: pases de abordar con la sesión `Authorization: Kiosk <token>`. Core: 60 por minuto',
  },
  {
    patron: '/flights/v1/airports/*/departures',
    metodos: ['GET'],
    plantilla: '/flights/v1/airports/{iataCode}/departures',
    destino: 'core',
    seguridad: PUBLICA,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Salidas de un aeropuerto: pública y de solo lectura (límite global)',
  },
  {
    patron: '/flights/v1/**',
    destino: 'core',
    seguridad: CONTRATO_V1,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Scopes del OpenAPI del core; lo que el contrato no declara exige un token válido',
  },

  // --- contrato v2 (/api/v2, Booking Prototipo) ----------------------------------------------
  {
    patron: '/api/v2/vuelos/webhooks',
    destino: 'notifier',
    seguridad: CONTRATO_V2,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Suscripciones v2 (listWebhooks, createWebhook): las sirve el notifier, no el core',
  },
  {
    patron: '/api/v2/vuelos/webhooks/*',
    destino: 'notifier',
    seguridad: CONTRATO_V2,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'deleteWebhook',
  },
  {
    patron: '/api/v2/vuelos/eventos',
    destino: 'notifier',
    seguridad: CONTRATO_V2,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'listOutboxEvents: el feed de eventos lo sirve el notifier',
  },
  {
    patron: '/api/v2/vuelos/**',
    destino: 'core',
    seguridad: CONTRATO_V2,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Scopes del OpenAPI v2 del core; lo que el contrato v2 no declara es 404 en el borde',
  },
  {
    patron: '/api/v2/oauth2/token',
    destino: 'identity',
    seguridad: PUBLICA,
    limiteEstricto: true,
    cuerpoMaximo: CUERPO_100KB,
    rutaUpstream: '/oauth2/token',
    nota: 'tokenUrl del contrato v2 ("/oauth2/token" relativo a /api/v2): va a /oauth2/token',
  },

  // --- identity ------------------------------------------------------------------------------
  {
    patron: '/identity/v1/admin/**',
    destino: 'identity',
    seguridad: { modo: 'token', scopes: ['flights:admin'] },
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Administradores (/admin/users); identity también exige flights:admin',
  },
  {
    patron: '/identity/v1/auth/login',
    destino: 'identity',
    seguridad: PUBLICA,
    limiteEstricto: true,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Adivinar contraseñas: límite estricto en el borde además del de identity',
  },
  {
    patron: '/identity/v1/auth/register',
    destino: 'identity',
    seguridad: PUBLICA,
    limiteEstricto: true,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'Cuentas en masa: límite estricto en el borde además del de identity',
  },
  {
    patron: '/identity/v1/**',
    destino: 'identity',
    seguridad: PUBLICA,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'refresh, logout y me: identity decide (logout y me exigen el token de una persona)',
  },
  {
    patron: '/oauth2/token',
    destino: 'identity',
    seguridad: PUBLICA,
    limiteEstricto: true,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'client_credentials (formulario); límite estricto en el borde',
  },
  {
    patron: '/.well-known/**',
    destino: 'identity',
    seguridad: PUBLICA,
    cuerpoMaximo: CUERPO_100KB,
    nota: 'jwks.json y openid-configuration: el issuer es el origen público de este gateway',
  },
];

/** ¿La clave de la ruta (en minúsculas) coincide con el patrón? */
export function coincide(patron: string, clave: string): boolean {
  const partes = patron === '/' ? [] : patron.slice(1).split('/');
  const segmentos = clave === '/' ? [] : clave.slice(1).split('/');
  for (let i = 0; i < partes.length; i++) {
    const parte = partes[i];
    if (parte === '**') return true;
    const segmento = segmentos[i];
    if (segmento === undefined) return false;
    if (parte !== '*' && parte !== segmento) return false;
  }
  return partes.length === segmentos.length;
}

/**
 * La plantilla de una regla, para nombres de span y etiquetas de métricas: `*` es `{id}` y `**` se
 * deja como está. Siempre de la tabla, nunca de la ruta pedida: la cardinalidad queda acotada.
 */
export function plantillaDePatron(patron: string): string {
  return patron.replace(/\/\*(?=\/|$)/g, '/{id}');
}
