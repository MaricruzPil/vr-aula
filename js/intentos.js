import apiClient, { ApiError } from './api.js';

export const INTENTO_ESTADOS = Object.freeze({
  SIN_INTENTO: 'sin-intento',
  INICIANDO: 'iniciando',
  EN_CURSO: 'en-curso',
  FINALIZANDO: 'finalizando',
  FINALIZADO: 'finalizado',
  CANCELANDO: 'cancelando',
  CANCELADO: 'cancelado',
  RESULTADO_INCIERTO: 'resultado-incierto',
  ERROR: 'error',
});

const ESTADOS_OFICIALES = Object.freeze({
  EN_CURSO: 'EN_CURSO',
  FINALIZADO: 'FINALIZADO',
  CANCELADO: 'CANCELADO',
});

const SENSITIVE_KEYS = new Set([
  'token',
  'access_token',
  'authorization',
  'bearer_token',
]);

function clonePublicData(value) {
  if (Array.isArray(value)) return value.map((item) => clonePublicData(item));
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !SENSITIVE_KEYS.has(key.toLowerCase()))
      .map(([key, item]) => [key, clonePublicData(item)]),
  );
}

function createManagerError(message, {
  kind = 'manager',
  status = null,
  recoverable = false,
  retryAfterMs = null,
} = {}) {
  return new IntentManagerError(message, {
    kind,
    status,
    recoverable,
    retryAfterMs,
  });
}

function isRecoverableError(error) {
  return error instanceof ApiError && error.recoverable;
}

function publicError(error) {
  if (error instanceof IntentManagerError) {
    return {
      kind: error.kind,
      status: error.status,
      recoverable: error.recoverable,
      retryAfterMs: error.retryAfterMs,
      message: error.message,
    };
  }

  if (error instanceof ApiError) {
    return {
      kind: error.kind,
      status: error.status,
      recoverable: error.recoverable,
      retryAfterMs: error.retryAfterMs,
      message: error.message,
    };
  }

  return {
    kind: 'unknown',
    status: null,
    recoverable: false,
    message: 'La operación del intento falló.',
  };
}

function wrapApiError(error, fallbackMessage, fallbackKind = 'api') {
  if (error instanceof IntentManagerError) return error;
  if (error instanceof ApiError) {
    return createManagerError(error.message, {
      kind: error.kind || fallbackKind,
      status: error.status,
      recoverable: error.recoverable,
      retryAfterMs: error.retryAfterMs,
    });
  }
  return createManagerError(fallbackMessage, {
    kind: fallbackKind,
    recoverable: false,
  });
}

function validateCreateResponse(response) {
  const idIntento = Number(response?.id_intento);
  if (!Number.isInteger(idIntento) || idIntento < 1) {
    throw createManagerError('La API no devolvió un id_intento válido.', {
      kind: 'invalid-create-response',
    });
  }
  if (typeof response?.token !== 'string' || response.token.length === 0) {
    throw createManagerError('La API no devolvió un token válido para el intento.', {
      kind: 'invalid-create-response',
    });
  }
  return { idIntento, token: response.token };
}

function validateDashboard(dashboard, expectedAttemptId = null) {
  if (
    !dashboard
    || typeof dashboard !== 'object'
    || !dashboard.resumen
    || typeof dashboard.resumen !== 'object'
    || !Array.isArray(dashboard.contenedores)
  ) {
    throw createManagerError('La API devolvió un dashboard con formato inválido.', {
      kind: 'invalid-dashboard-response',
    });
  }
  const responseAttemptId = Number(dashboard.resumen.id_intento);
  if (
    expectedAttemptId !== null
    && Number.isInteger(responseAttemptId)
    && responseAttemptId > 0
    && responseAttemptId !== Number(expectedAttemptId)
  ) {
    throw createManagerError(
      'La respuesta del dashboard pertenece a otro intento y fue ignorada.',
      { kind: 'stale-dashboard', recoverable: false },
    );
  }
  return dashboard;
}

function isCompleteSummary(summary) {
  return summary?.estado === ESTADOS_OFICIALES.EN_CURSO
    && Number(summary.total_objetos) === 20
    && Number(summary.aciertos) === 20;
}

function isCompleteContainers(containers) {
  if (!Array.isArray(containers)) return false;
  const byId = new Map(
    containers.map((container) => [Number(container?.id_contenedor), container]),
  );
  return [1, 2, 3, 4].every((id) => {
    const container = byId.get(id);
    return Number(container?.total_esperado) === 5
      && Number(container?.aciertos) === 5;
  });
}

export function isCompleteOfficialDashboard(dashboard) {
  return isCompleteSummary(dashboard?.resumen)
    && isCompleteContainers(dashboard?.contenedores);
}

export class IntentManagerError extends Error {
  constructor(message, {
    kind = 'manager',
    status = null,
    recoverable = false,
    retryAfterMs = null,
  } = {}) {
    super(message);
    this.name = 'IntentManagerError';
    this.kind = kind;
    this.status = status;
    this.recoverable = recoverable;
    this.retryAfterMs = retryAfterMs;
  }
}

export class IntentManager {
  #apiClient;
  #state = INTENTO_ESTADOS.SIN_INTENTO;
  #idIntento = null;
  #token = null;
  #dashboard = null;
  #summary = null;
  #lastError = null;
  #lastChange = 'inicializado';
  #requiresExplicitDecision = false;
  #operation = null;
  #pageExitCancelPromise = null;
  #pageExitCancelRequested = false;
  #listeners = new Set();

  constructor({ api = apiClient } = {}) {
    if (!api || typeof api.createAttempt !== 'function') {
      throw createManagerError('El cliente REST del gestor no es válido.', {
        kind: 'configuration',
      });
    }
    this.#apiClient = api;
  }

  subscribe(listener) {
    if (typeof listener !== 'function') {
      throw createManagerError('El listener del gestor debe ser una función.', {
        kind: 'validation',
      });
    }
    this.#listeners.add(listener);
    listener(this.getSnapshot());
    return () => this.#listeners.delete(listener);
  }

  getSnapshot() {
    return {
      estadoLocal: this.#state,
      estadoOficial: this.#summary?.estado ?? null,
      idIntento: this.#idIntento,
      resumen: clonePublicData(this.#summary),
      dashboard: clonePublicData(this.#dashboard),
      ocupado: this.#operation !== null,
      requiereDecisionExplicita: this.#requiresExplicitDecision,
      ultimoError: clonePublicData(this.#lastError),
      ultimoCambio: this.#lastChange,
    };
  }

  async createAttempt() {
    this.#assertNoOperation();
    if (this.#state !== INTENTO_ESTADOS.SIN_INTENTO) {
      throw createManagerError('Ya existe un estado de intento que debe resolverse antes de crear otro.', {
        kind: 'state-conflict',
      });
    }

    return this.#runOperation('crear-intento', async () => {
      this.#lastError = null;
      this.#requiresExplicitDecision = false;
      this.#pageExitCancelRequested = false;
      this.#setState(INTENTO_ESTADOS.INICIANDO, 'inicio-de-creacion');

      try {
        const response = await this.#apiClient.createAttempt();
        const created = validateCreateResponse(response);
        this.#idIntento = created.idIntento;
        this.#token = created.token;
        this.#dashboard = null;
        this.#summary = null;
        this.#lastError = null;
        this.#setState(INTENTO_ESTADOS.EN_CURSO, 'intento-creado');
        return this.getSnapshot();
      } catch (error) {
        this.#idIntento = null;
        this.#token = null;
        const wrapped = wrapApiError(
          error,
          'No se pudo crear el intento.',
          'creation-failed',
        );
        this.#lastError = publicError(wrapped);
        this.#requiresExplicitDecision = true;
        this.#setState(
          isRecoverableError(error)
            ? INTENTO_ESTADOS.RESULTADO_INCIERTO
            : INTENTO_ESTADOS.ERROR,
          isRecoverableError(error) ? 'creacion-incierta' : 'creacion-fallida',
        );
        throw wrapped;
      }
    });
  }

  async refreshDashboard({ expectedAttemptId = null, background = false } = {}) {
    this.#assertNoOperation();
    this.#assertActiveAttempt();
    if (
      expectedAttemptId !== null
      && Number(expectedAttemptId) !== Number(this.#idIntento)
    ) {
      throw createManagerError(
        'La sincronizacion solicitada ya no corresponde al intento activo.',
        { kind: 'stale-dashboard', recoverable: false },
      );
    }

    return this.#runOperation('consultar-dashboard', async () => {
      try {
        const dashboard = await this.#loadDashboard(expectedAttemptId);
        this.#lastError = null;
        this.#requiresExplicitDecision = false;
        this.#syncLocalStateWithOfficialSummary();
        this.#notify('dashboard-actualizado');
        return clonePublicData(dashboard);
      } catch (error) {
        const wrapped = wrapApiError(
          error,
          'No se pudo consultar el dashboard del intento.',
          'dashboard-failed',
        );
        this.#lastError = publicError(wrapped);
        if (!background) {
          this.#setState(
            isRecoverableError(error)
              ? INTENTO_ESTADOS.RESULTADO_INCIERTO
              : INTENTO_ESTADOS.ERROR,
            isRecoverableError(error) ? 'dashboard-incierto' : 'dashboard-fallido',
          );
        } else {
          this.#notify('dashboard-background-fallido');
        }
        throw wrapped;
      }
    });
  }

  async synchronizeDashboard(options = {}) {
    return this.refreshDashboard({ ...options, background: true });
  }

  async cancelAttempt() {
    this.#assertNoOperation();
    this.#assertActiveAttempt();
    this.#assertNotTerminal();

    return this.#runOperation('cancelar-intento', async () => {
      this.#lastError = null;
      this.#setState(INTENTO_ESTADOS.CANCELANDO, 'inicio-de-cancelacion');

      try {
        const currentDashboard = await this.#loadDashboard();
        if (currentDashboard.resumen.estado === ESTADOS_OFICIALES.FINALIZADO) {
          this.#completeWithOfficialState(INTENTO_ESTADOS.FINALIZADO, 'dashboard-finalizado');
          return this.getSnapshot();
        }
        if (currentDashboard.resumen.estado === ESTADOS_OFICIALES.CANCELADO) {
          this.#completeWithOfficialState(INTENTO_ESTADOS.CANCELADO, 'dashboard-cancelado');
          return this.getSnapshot();
        }

        await this.#apiClient.cancelAttempt(this.#idIntento, this.#token);
        const confirmedDashboard = await this.#loadDashboard();
        if (confirmedDashboard.resumen.estado !== ESTADOS_OFICIALES.CANCELADO) {
          throw createManagerError('La cancelación no pudo confirmarse en el dashboard.', {
            kind: 'result-uncertain',
            recoverable: true,
          });
        }

        this.#completeWithOfficialState(INTENTO_ESTADOS.CANCELADO, 'intento-cancelado');
        return this.getSnapshot();
      } catch (error) {
        const wrapped = wrapApiError(error, 'No se pudo cancelar el intento.', 'cancel-failed');
        if (this.#state !== INTENTO_ESTADOS.RESULTADO_INCIERTO) {
          this.#lastError = publicError(wrapped);
          this.#setState(
            isRecoverableError(error) || wrapped.recoverable
              ? INTENTO_ESTADOS.RESULTADO_INCIERTO
              : INTENTO_ESTADOS.ERROR,
            isRecoverableError(error) || wrapped.recoverable
              ? 'cancelacion-incierta'
              : 'cancelacion-fallida',
          );
        }
        throw wrapped;
      }
    });
  }

  requestCancelOnPageExit({ keepalive = true } = {}) {
    if (this.#pageExitCancelPromise) return this.#pageExitCancelPromise;
    if (this.#pageExitCancelRequested) {
      return Promise.resolve({
        idIntento: this.#idIntento,
        solicitudEnviada: false,
        confirmada: false,
        duplicada: true,
      });
    }

    this.#assertNoOperation();
    this.#assertActiveAttempt();
    if (this.#state !== INTENTO_ESTADOS.EN_CURSO) {
      throw createManagerError(
        'La cancelacion al salir solo se permite mientras el intento esta EN_CURSO.',
        { kind: 'state-conflict' },
      );
    }

    const attemptId = this.#idIntento;
    const token = this.#token;
    this.#pageExitCancelRequested = true;
    this.#operation = 'cancelar-intento-en-cierre';
    this.#lastError = null;
    this.#notify('cancelacion-en-cierre-iniciada');

    let request;
    try {
      // This path intentionally sends only the authenticated PUT. There is
      // no time for a dashboard read/confirmation during page teardown.
      request = this.#apiClient.cancelAttempt(attemptId, token, { keepalive });
    } catch (error) {
      request = Promise.reject(error);
    }

    this.#pageExitCancelPromise = Promise.resolve(request)
      .then(() => {
        // A completed fetch is not treated as an official local state
        // transition: no dashboard confirmation was received here.
        this.#lastChange = 'cancelacion-en-cierre-solicitada';
        this.#notify('cancelacion-en-cierre-solicitada');
        return {
          idIntento: attemptId,
          solicitudEnviada: true,
          confirmada: false,
        };
      })
      .catch((error) => {
        const wrapped = wrapApiError(
          error,
          'No se pudo enviar la cancelacion al cerrar la pagina.',
          'cancel-on-exit-failed',
        );
        this.#lastError = publicError(wrapped);
        this.#notify('cancelacion-en-cierre-no-confirmada');
        throw wrapped;
      })
      .finally(() => {
        this.#pageExitCancelPromise = null;
        this.#operation = null;
        this.#notify('operacion-disponible');
      });

    return this.#pageExitCancelPromise;
  }

  async finalizeAttempt({ requireCompleteContainers = false } = {}) {
    this.#assertNoOperation();
    this.#assertActiveAttempt();
    this.#assertNotTerminal();

    return this.#runOperation('finalizar-intento', async () => {
      this.#lastError = null;
      this.#setState(INTENTO_ESTADOS.FINALIZANDO, 'inicio-de-finalizacion');

      try {
        const currentDashboard = await this.#loadDashboard();
        const currentState = currentDashboard.resumen.estado;

        if (currentState === ESTADOS_OFICIALES.FINALIZADO) {
          this.#completeWithOfficialState(INTENTO_ESTADOS.FINALIZADO, 'dashboard-finalizado');
          return this.getSnapshot();
        }
        if (currentState === ESTADOS_OFICIALES.CANCELADO) {
          this.#completeWithOfficialState(INTENTO_ESTADOS.CANCELADO, 'dashboard-cancelado');
          return this.getSnapshot();
        }
        if (
          !isCompleteSummary(currentDashboard.resumen)
          || (requireCompleteContainers && !isCompleteContainers(currentDashboard.contenedores))
        ) {
          const preconditionError = createManagerError(
            'No se puede finalizar: el dashboard confirmado todavía no contiene 20 aciertos.',
            { kind: 'precondition', recoverable: false },
          );
          this.#lastError = publicError(preconditionError);
          this.#setState(INTENTO_ESTADOS.EN_CURSO, 'finalizacion-rechazada');
          throw preconditionError;
        }

        await this.#apiClient.finalizeAttempt(this.#idIntento, this.#token);
        const confirmedDashboard = await this.#loadDashboard();
        if (confirmedDashboard.resumen.estado !== ESTADOS_OFICIALES.FINALIZADO) {
          throw createManagerError('La finalización no pudo confirmarse en el dashboard.', {
            kind: 'result-uncertain',
            recoverable: true,
          });
        }

        this.#completeWithOfficialState(INTENTO_ESTADOS.FINALIZADO, 'intento-finalizado');
        return this.getSnapshot();
      } catch (error) {
        const wrapped = wrapApiError(error, 'No se pudo finalizar el intento.', 'finalize-failed');
        if (wrapped.kind === 'precondition') throw wrapped;
        if (this.#state !== INTENTO_ESTADOS.RESULTADO_INCIERTO) {
          this.#lastError = publicError(wrapped);
          this.#setState(
            isRecoverableError(error) || wrapped.recoverable
              ? INTENTO_ESTADOS.RESULTADO_INCIERTO
              : INTENTO_ESTADOS.ERROR,
            isRecoverableError(error) || wrapped.recoverable
              ? 'finalizacion-incierta'
              : 'finalizacion-fallida',
          );
        }
        throw wrapped;
      }
    });
  }

  async restart() {
    this.#assertNoOperation();

    if (this.#state === INTENTO_ESTADOS.SIN_INTENTO) return this.createAttempt();
    if (
      (this.#state === INTENTO_ESTADOS.RESULTADO_INCIERTO || this.#state === INTENTO_ESTADOS.ERROR)
      && !this.#hasActiveAttempt()
    ) {
      throw createManagerError(
        'La creación anterior requiere una decisión explícita antes de iniciar otro intento.',
        { kind: 'explicit-decision-required' },
      );
    }

    if (this.#state === INTENTO_ESTADOS.FINALIZADO || this.#state === INTENTO_ESTADOS.CANCELADO) {
      this.#clearForNewAttempt();
      return this.createAttempt();
    }

    await this.cancelAttempt();
    if (this.#state !== INTENTO_ESTADOS.CANCELADO) {
      throw createManagerError('No se creó un nuevo intento porque la cancelación no fue confirmada.', {
        kind: 'restart-blocked',
        recoverable: true,
      });
    }
    this.#clearForNewAttempt();
    return this.createAttempt();
  }

  async registerClassification(event) {
    this.#assertNoOperation();
    this.#assertActiveAttempt();
    if (this.#state !== INTENTO_ESTADOS.EN_CURSO) {
      throw createManagerError('No se puede registrar una clasificación en el estado actual.', {
        kind: 'state-conflict',
      });
    }

    return this.#runOperation('registrar-clasificacion', async () => {
      try {
        const response = await this.#apiClient.registerEvent(this.#idIntento, this.#token, event);
        this.#lastError = null;
        this.#notify('clasificacion-registrada');
        return clonePublicData(response);
      } catch (error) {
        const wrapped = wrapApiError(
          error,
          'No se pudo registrar la clasificación.',
          'classification-failed',
        );
        this.#lastError = publicError(wrapped);
        this.#notify('clasificacion-fallida');
        throw wrapped;
      }
    });
  }

  async findClassificationEvent(event) {
    this.#assertNoOperation();
    this.#assertActiveAttempt();
    if (!event || typeof event !== 'object') {
      throw createManagerError('El evento a buscar no es valido.', {
        kind: 'validation',
      });
    }

    return this.#runOperation('consultar-historico-clasificacion', async () => {
      try {
        const response = await this.#apiClient.getEvents(this.#idIntento);
        const events = Array.isArray(response)
          ? response
          : (Array.isArray(response?.eventos) ? response.eventos : []);
        const match = events.find((candidate) => (
          Number(candidate?.id_intento ?? this.#idIntento) === this.#idIntento
          && candidate?.codigo === event.codigo
          && Number(candidate?.id_contenedor) === Number(event.id_contenedor)
          && candidate?.clave_evento === event.clave_evento
        ));
        return match ? clonePublicData(match) : null;
      } catch (error) {
        throw wrapApiError(
          error,
          'No se pudo consultar el historico de clasificaciones.',
          'classification-history-failed',
        );
      }
    });
  }

  acknowledgeError() {
    this.#assertNoOperation();
    if (this.#hasActiveAttempt()) {
      throw createManagerError(
        'No se puede borrar el error mientras el intento conserve un ID y un token activos.',
        { kind: 'state-conflict' },
      );
    }
    if (
      this.#state !== INTENTO_ESTADOS.ERROR
      && this.#state !== INTENTO_ESTADOS.RESULTADO_INCIERTO
    ) {
      throw createManagerError('No hay un error de creación pendiente de reconocer.', {
        kind: 'state-conflict',
      });
    }

    this.#lastError = null;
    this.#requiresExplicitDecision = false;
    this.#setState(INTENTO_ESTADOS.SIN_INTENTO, 'error-reconocido');
    return this.getSnapshot();
  }

  #hasActiveAttempt() {
    return this.#idIntento !== null && this.#token !== null;
  }

  #assertActiveAttempt() {
    if (!this.#hasActiveAttempt()) {
      throw createManagerError('No hay un intento activo en memoria.', {
        kind: 'state-conflict',
      });
    }
  }

  #assertNotTerminal() {
    if (
      this.#state === INTENTO_ESTADOS.FINALIZADO
      || this.#state === INTENTO_ESTADOS.CANCELADO
    ) {
      throw createManagerError('El intento ya tiene un estado terminal.', {
        kind: 'state-conflict',
      });
    }
  }

  #assertNoOperation() {
    if (this.#operation) {
      throw createManagerError(`No se puede iniciar otra operación mientras está activa: ${this.#operation}.`, {
        kind: 'operation-conflict',
      });
    }
  }

  async #runOperation(name, operation) {
    this.#operation = name;
    this.#notify('operacion-iniciada');
    try {
      return await operation();
    } finally {
      this.#operation = null;
      this.#notify('operacion-disponible');
    }
  }

  async #loadDashboard(expectedAttemptId = null) {
    const dashboard = validateDashboard(
      await this.#apiClient.getDashboard(this.#idIntento),
      expectedAttemptId ?? this.#idIntento,
    );
    this.#dashboard = clonePublicData(dashboard);
    this.#summary = clonePublicData(dashboard.resumen);
    return dashboard;
  }

  #syncLocalStateWithOfficialSummary() {
    if (this.#summary?.estado === ESTADOS_OFICIALES.FINALIZADO) {
      this.#completeWithOfficialState(INTENTO_ESTADOS.FINALIZADO, 'estado-final-confirmado');
    } else if (this.#summary?.estado === ESTADOS_OFICIALES.CANCELADO) {
      this.#completeWithOfficialState(INTENTO_ESTADOS.CANCELADO, 'estado-cancelado-confirmado');
    } else if (this.#summary?.estado === ESTADOS_OFICIALES.EN_CURSO) {
      this.#setState(INTENTO_ESTADOS.EN_CURSO, 'estado-en-curso-confirmado');
    }
  }

  #completeWithOfficialState(localState, change) {
    this.#token = null;
    this.#lastError = null;
    this.#requiresExplicitDecision = false;
    this.#setState(localState, change);
  }

  #clearForNewAttempt() {
    this.#idIntento = null;
    this.#token = null;
    this.#pageExitCancelRequested = false;
    this.#dashboard = null;
    this.#summary = null;
    this.#lastError = null;
    this.#requiresExplicitDecision = false;
    this.#setState(INTENTO_ESTADOS.SIN_INTENTO, 'preparado-para-nuevo-intento');
  }

  #setState(state, change) {
    this.#state = state;
    this.#notify(change);
  }

  #notify(change) {
    this.#lastChange = change;
    const snapshot = this.getSnapshot();
    this.#listeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch {
        // Un listener de interfaz no debe interrumpir el ciclo del intento.
      }
    });
  }
}

export default IntentManager;
