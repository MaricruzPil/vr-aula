import { APP_CONFIG } from './config.js';

const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);

const HTTP_STATUS_MESSAGES = new Map([
  [400, 'La solicitud no es válida.'],
  [401, 'La API requiere autorización.'],
  [403, 'La API rechazó la autorización.'],
  [404, 'El recurso solicitado no existe.'],
  [409, 'La operación entra en conflicto con el estado actual.'],
  [422, 'Los datos enviados no son válidos.'],
  [429, 'La API recibió demasiadas solicitudes.'],
  [500, 'La API encontró un error interno.'],
  [502, 'La API recibió una respuesta inválida de un servicio intermedio.'],
  [503, 'La base de datos o la API no están disponibles.'],
  [504, 'La API agotó el tiempo de espera de un servicio dependiente.'],
]);

function createError(message, details = {}) {
  return new ApiError(message, details);
}

function assertPositiveInteger(value, fieldName) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw createError(`${fieldName} debe ser un entero positivo.`, {
      kind: 'validation',
      recoverable: false,
    });
  }
  return String(number);
}

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw createError(`${fieldName} debe ser un texto no vacío.`, {
      kind: 'validation',
      recoverable: false,
    });
  }
  return value;
}

function pickRequestOptions({ signal, timeoutMs, keepalive } = {}) {
  return { signal, timeoutMs, keepalive };
}

function normalizeEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw createError('El evento debe ser un objeto.', {
      kind: 'validation',
      recoverable: false,
    });
  }

  const codigo = assertNonEmptyString(event.codigo, 'codigo');
  const claveEvento = assertNonEmptyString(event.clave_evento, 'clave_evento');
  const idContenedor = Number(event.id_contenedor);

  if (!Number.isInteger(idContenedor) || idContenedor < 1 || idContenedor > 4) {
    throw createError('id_contenedor debe ser un entero entre 1 y 4.', {
      kind: 'validation',
      recoverable: false,
    });
  }

  return {
    codigo,
    id_contenedor: idContenedor,
    clave_evento: claveEvento,
  };
}

function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);

  const date = Date.parse(value);
  if (!Number.isFinite(date)) return null;
  return Math.max(0, date - now);
}

function getHttpErrorMessage(status) {
  return HTTP_STATUS_MESSAGES.get(status) ?? `La API respondió con HTTP ${status}.`;
}

function isRecoverableStatus(status) {
  return RETRYABLE_STATUS_CODES.has(status);
}

function parseJsonText(text) {
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}

async function readBodyAsJsonOrText(response) {
  const text = await response.text();
  if (!text.trim()) return null;

  try {
    return parseJsonText(text);
  } catch {
    return text;
  }
}

async function readSuccessfulJson(response, url) {
  if (response.status === 204) return null;

  const text = await response.text();
  if (!text.trim()) {
    throw createError(`La respuesta JSON de ${url} está vacía.`, {
      kind: 'invalid-json',
      status: response.status,
      recoverable: false,
    });
  }

  try {
    return parseJsonText(text);
  } catch (cause) {
    throw createError(`La respuesta JSON de ${url} no es válida.`, {
      kind: 'invalid-json',
      status: response.status,
      recoverable: false,
      cause,
    });
  }
}

function buildRequestSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let timeoutId = null;
  let removeExternalListener = () => {};

  const abortFromExternalSignal = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', abortFromExternalSignal, { once: true });
      removeExternalListener = () => externalSignal.removeEventListener('abort', abortFromExternalSignal);
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutId = globalThis.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    cleanup: () => {
      if (timeoutId !== null) globalThis.clearTimeout(timeoutId);
      removeExternalListener();
    },
  };
}

export class ApiError extends Error {
  constructor(message, {
    kind = 'unknown',
    status = null,
    payload = null,
    retryAfterMs = null,
    recoverable = false,
    cause = null,
  } = {}) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.payload = payload;
    this.retryAfterMs = retryAfterMs;
    this.recoverable = recoverable;
    if (cause) this.cause = cause;
  }
}

export class ApiClient {
  constructor({
    baseUrl = APP_CONFIG.api.baseUrl,
    timeoutMs = APP_CONFIG.api.timeoutMs,
    fetchImpl = globalThis.fetch,
  } = {}) {
    if (
      typeof baseUrl !== 'string'
      || (!/^https:\/\//i.test(baseUrl) && !/^\/api\/?$/i.test(baseUrl))
    ) {
      throw createError('La URL base de la API debe usar HTTPS o ser /api.', {
        kind: 'configuration',
        recoverable: false,
      });
    }
    if (typeof fetchImpl !== 'function') {
      throw createError('Fetch API no está disponible en este entorno.', {
        kind: 'configuration',
        recoverable: false,
      });
    }

    this.baseUrl = baseUrl.replace(/\/+$/, '') || '/';
    this.timeoutMs = timeoutMs;
    // Window.fetch exige que la llamada conserve globalThis como `this`.
    // Los mocks inyectados se conservan sin bind para no alterar su contrato.
    this.fetchImpl = fetchImpl === globalThis.fetch
      ? fetchImpl.bind(globalThis)
      : fetchImpl;
  }

  buildUrl(path) {
    let normalizedPath = String(path).replace(/^\/+/, '');
    if (/\/api$/i.test(this.baseUrl)) {
      normalizedPath = normalizedPath.replace(/^api(?:\/|(?=\?|$))/i, '');
    }
    return `${this.baseUrl}/${normalizedPath}`;
  }

  async request(path, {
    method = 'GET',
    body,
    token,
    signal,
    timeoutMs = this.timeoutMs,
    keepalive = false,
  } = {}) {
    const url = this.buildUrl(path);
    const headers = {
      Accept: 'application/json',
    };

    if (token !== undefined) {
      assertNonEmptyString(token, 'token');
      headers.Authorization = `Bearer ${token}`;
    }

    let serializedBody;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(body);
    }

    const requestSignal = buildRequestSignal(signal, timeoutMs);

    try {
      let response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: serializedBody,
          signal: requestSignal.signal,
          cache: 'no-store',
          credentials: 'omit',
          keepalive: Boolean(keepalive),
        });
      } catch (cause) {
        if (requestSignal.wasTimedOut()) {
          throw createError(`La solicitud a ${url} agotó el tiempo de espera.`, {
            kind: 'timeout',
            recoverable: true,
            cause,
          });
        }
        if (cause?.name === 'AbortError') {
          throw createError(`La solicitud a ${url} fue cancelada.`, {
            kind: 'aborted',
            recoverable: false,
            cause,
          });
        }
        throw createError(`No se pudo conectar con la API en ${url}.`, {
          kind: 'network',
          recoverable: true,
          cause,
        });
      }

      if (!response.ok) {
        let payload = null;
        try {
          payload = await readBodyAsJsonOrText(response);
        } catch (cause) {
          payload = null;
          throw createError(`No se pudo leer el error HTTP ${response.status} de ${url}.`, {
            kind: 'network',
            status: response.status,
            recoverable: true,
            cause,
          });
        }

        throw createError(getHttpErrorMessage(response.status), {
          kind: 'http',
          status: response.status,
          payload,
          retryAfterMs: parseRetryAfter(response.headers.get('Retry-After')),
          recoverable: isRecoverableStatus(response.status),
        });
      }

      try {
        return await readSuccessfulJson(response, url);
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw createError(`No se pudo leer la respuesta de ${url}.`, {
          kind: 'network',
          recoverable: true,
          cause: error,
        });
      }
    } finally {
      requestSignal.cleanup();
    }
  }

  getHealth(options = {}) {
    return this.request('health', pickRequestOptions(options));
  }

  getReady(options = {}) {
    return this.request('ready', pickRequestOptions(options));
  }

  getRecentAttempts(options = {}) {
    return this.request('intentos/ultimos', pickRequestOptions(options));
  }

  getDashboard(idIntento, options = {}) {
    const id = assertPositiveInteger(idIntento, 'id_intento');
    return this.request(`intentos/${encodeURIComponent(id)}/dashboard`, pickRequestOptions(options));
  }

  getEvents(idIntento, options = {}) {
    const id = assertPositiveInteger(idIntento, 'id_intento');
    return this.request(`intentos/${encodeURIComponent(id)}/eventos`, pickRequestOptions(options));
  }

  createAttempt(options = {}) {
    return this.request('intentos', {
      ...pickRequestOptions(options),
      method: 'POST',
    });
  }

  registerEvent(idIntento, token, event, options = {}) {
    const id = assertPositiveInteger(idIntento, 'id_intento');
    return this.request(`intentos/${encodeURIComponent(id)}/eventos`, {
      ...pickRequestOptions(options),
      method: 'POST',
      token,
      body: normalizeEvent(event),
    });
  }

  finalizeAttempt(idIntento, token, options = {}) {
    const id = assertPositiveInteger(idIntento, 'id_intento');
    return this.request(`intentos/${encodeURIComponent(id)}/finalizar`, {
      ...pickRequestOptions(options),
      method: 'PUT',
      token,
    });
  }

  cancelAttempt(idIntento, token, options = {}) {
    const id = assertPositiveInteger(idIntento, 'id_intento');
    return this.request(`intentos/${encodeURIComponent(id)}/cancelar`, {
      ...pickRequestOptions(options),
      method: 'PUT',
      token,
    });
  }
}

export const apiClient = new ApiClient();
export default apiClient;
