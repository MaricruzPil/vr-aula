const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export const EVENT_QUEUE_STATES = Object.freeze({
  PENDING: 'pendiente',
  SENDING: 'enviando',
  WAITING_RETRY: 'esperando-reintento',
  CONFIRMED: 'confirmado',
  BLOCKED: 'bloqueado-error-no-recuperable',
  MANUAL_RETRY: 'requiere-intervencion',
  DISCARDED: 'descartado',
});

function hasClassificationResult(response) {
  const value = response?.es_correcto;
  return value === true
    || value === false
    || value === 1
    || value === 0
    || value === '1'
    || value === '0';
}

function normalizeCorrectness(value) {
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  return null;
}

function isRecoverableError(error) {
  return Boolean(error?.recoverable)
    || error?.kind === 'network'
    || error?.kind === 'timeout'
    || error?.kind === 'operation-conflict'
    || RETRYABLE_STATUSES.has(Number(error?.status));
}

function createQueueError(message, details = {}) {
  const error = new Error(message);
  Object.assign(error, details);
  return error;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function cloneEvent(event) {
  return {
    codigo: event.codigo,
    id_contenedor: Number(event.id_contenedor),
    clave_evento: event.clave_evento,
  };
}

function clonePublicError(error) {
  if (!error) return null;
  return {
    kind: error.kind ?? 'classification-failed',
    status: Number.isInteger(error.status) ? error.status : null,
    recoverable: Boolean(error.recoverable),
    retryAfterMs: Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : null,
    message: typeof error.message === 'string' ? error.message : 'Error de clasificacion.',
  };
}

function validateEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw createQueueError('La clasificacion debe contener un evento valido.', {
      kind: 'validation',
      recoverable: false,
    });
  }
  if (typeof event.codigo !== 'string' || event.codigo.trim() === '') {
    throw createQueueError('El codigo de la pieza es obligatorio.', {
      kind: 'validation',
      recoverable: false,
    });
  }
  if (typeof event.clave_evento !== 'string' || event.clave_evento.trim() === '') {
    throw createQueueError('La clave_evento es obligatoria.', {
      kind: 'validation',
      recoverable: false,
    });
  }
  const containerId = Number(event.id_contenedor);
  if (!Number.isInteger(containerId) || containerId < 1 || containerId > 4) {
    throw createQueueError('El id_contenedor debe estar entre 1 y 4.', {
      kind: 'validation',
      recoverable: false,
    });
  }
  return {
    codigo: event.codigo,
    id_contenedor: containerId,
    clave_evento: event.clave_evento,
  };
}

export class ClassificationEventQueue {
  #manager;
  #onConfirmed;
  #onMessage;
  #onState;
  #now;
  #setTimeout;
  #clearTimeout;
  #random;
  #eventTarget;
  #offlineHint;
  #initialRetryDelayMs;
  #maxRetryDelayMs;
  #maxAutomaticRetries;
  #recoveryRetryDelayMs;
  #maxRecoveryDelayMs;
  #maxRecoveryRetries;
  #watchdogIntervalMs;
  #records = [];
  #byPiece = new Map();
  #byEventKey = new Map();
  #confirmedCount = 0;
  #workerPromise = null;
  #inFlightPromise = null;
  #retryTimer = null;
  #retryDueAt = null;
  #watchdogTimer = null;
  #offlineProbeDueAt = null;
  #consecutiveRecoverableFailures = 0;
  #paused = false;
  #destroyed = false;
  #onlineListener;
  #offlineListener;
  #onDiagnostic;

  constructor({
    manager,
    onConfirmed = () => {},
    onMessage = () => {},
    onState = () => {},
    now = () => Date.now(),
    setTimeoutImpl = globalThis.setTimeout?.bind(globalThis),
    clearTimeoutImpl = globalThis.clearTimeout?.bind(globalThis),
    random = Math.random,
    eventTarget = globalThis,
    initialRetryDelayMs = 1000,
    maxRetryDelayMs = 30000,
    maxAutomaticRetries = 3,
    recoveryRetryDelayMs = 10000,
    maxRecoveryDelayMs = 60000,
    maxRecoveryRetries = 5,
    watchdogIntervalMs = 2000,
    onDiagnostic = null,
  } = {}) {
    if (!manager || typeof manager.registerClassification !== 'function') {
      throw new Error('El gestor de intentos no es valido para la cola de eventos.');
    }
    if (typeof setTimeoutImpl !== 'function' || typeof clearTimeoutImpl !== 'function') {
      throw new Error('La cola de eventos necesita temporizadores validos.');
    }
    this.#manager = manager;
    this.#onConfirmed = onConfirmed;
    this.#onMessage = onMessage;
    this.#onState = onState;
    this.#now = now;
    this.#setTimeout = setTimeoutImpl;
    this.#clearTimeout = clearTimeoutImpl;
    this.#random = random;
    this.#eventTarget = eventTarget;
    this.#initialRetryDelayMs = Math.max(1, Number(initialRetryDelayMs) || 1000);
    this.#maxRetryDelayMs = Math.max(this.#initialRetryDelayMs, Number(maxRetryDelayMs) || 30000);
    this.#maxAutomaticRetries = Math.max(0, Number(maxAutomaticRetries) || 0);
    this.#recoveryRetryDelayMs = Math.max(1000, Number(recoveryRetryDelayMs) || 10000);
    this.#maxRecoveryDelayMs = Math.max(
      this.#recoveryRetryDelayMs,
      Number(maxRecoveryDelayMs) || 60000,
    );
    this.#maxRecoveryRetries = Math.max(0, Number(maxRecoveryRetries) || 0);
    this.#watchdogIntervalMs = Math.max(250, Number(watchdogIntervalMs) || 2000);
    this.#onDiagnostic = typeof onDiagnostic === 'function' ? onDiagnostic : null;
    this.#offlineHint = false;

    this.#onlineListener = () => {
      this.#offlineHint = false;
      this.#offlineProbeDueAt = null;
      this.#message('Conexion disponible. Se reanudara la cola de clasificaciones.', 'success');
      this.#emitState('conexion-disponible');
      this.#kick();
    };
    this.#offlineListener = () => {
      this.#offlineHint = true;
      this.#offlineProbeDueAt = this.#now() + this.#watchdogIntervalMs;
      this.#message('Sin conexion. Las clasificaciones se conservaran en memoria.', 'warning');
      this.#emitState('sin-conexion');
    };
    this.#eventTarget?.addEventListener?.('online', this.#onlineListener);
    this.#eventTarget?.addEventListener?.('offline', this.#offlineListener);
    this.#emitState('inicializada');
  }

  getPending() {
    return this.#records
      .filter((record) => !record.settled && !record.discarded)
      .map((record) => this.#publicRecord(record));
  }

  getSnapshot() {
    const pending = this.#records.filter((record) => !record.settled && !record.discarded);
    const sending = pending.filter((record) => record.state === EVENT_QUEUE_STATES.SENDING).length;
    return {
      conexion: this.#offlineHint ? 'sin-conexion' : 'disponible',
      pendientes: pending.length,
      enviando: sending,
      confirmados: this.#confirmedCount,
      procesadorActivo: Boolean(this.#workerPromise),
      solicitudEnVuelo: Boolean(this.#inFlightPromise),
      reintentoProgramado: this.#retryTimer !== null,
      watchdogActivo: this.#watchdogTimer !== null,
      fallosRecuperablesConsecutivos: this.#consecutiveRecoverableFailures,
      estadoRecuperacion: this.#recoveryState(pending),
      eventos: pending.map((record) => this.#publicRecord(record)),
    };
  }

  getDiagnostics() {
    return this.getSnapshot();
  }

  enqueue({ pieceId, piece, bin, event, attemptId }) {
    if (this.#destroyed) {
      return Promise.reject(createQueueError('La cola de clasificaciones ya fue destruida.', {
        kind: 'queue-destroyed',
      }));
    }
    if (!pieceId || !Number.isInteger(Number(attemptId)) || Number(attemptId) < 1) {
      return Promise.reject(createQueueError('La clasificacion no esta asociada a un intento valido.', {
        kind: 'attempt-required',
      }));
    }

    let normalizedEvent;
    try {
      normalizedEvent = validateEvent(event);
    } catch (error) {
      return Promise.reject(error);
    }

    const existingPiece = this.#byPiece.get(pieceId);
    if (existingPiece) return existingPiece.promise;

    const existingEvent = this.#byEventKey.get(normalizedEvent.clave_evento);
    if (existingEvent) {
      if (
        existingEvent.attemptId === Number(attemptId)
        && JSON.stringify(existingEvent.event) === JSON.stringify(normalizedEvent)
      ) return existingEvent.promise;
      return Promise.reject(createQueueError('La clave_evento ya esta asociada a otro deposito.', {
        kind: 'event-key-collision',
      }));
    }

    const deferred = createDeferred();
    const timestamp = this.#now();
    const record = {
      pieceId,
      piece,
      bin,
      attemptId: Number(attemptId),
      event: normalizedEvent,
      state: EVENT_QUEUE_STATES.PENDING,
      sendAttempts: 0,
      automaticRetries: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      nextRetryAt: null,
      lastError: null,
      recoveryMode: false,
      recoveryRetries: 0,
      promise: deferred.promise,
      deferred,
      promiseSettled: false,
      manualRecovery: false,
      discarded: false,
      settled: false,
    };
    this.#records.push(record);
    this.#byPiece.set(pieceId, record);
    this.#byEventKey.set(normalizedEvent.clave_evento, record);
    this.#message(
      `Clasificacion pendiente: ${normalizedEvent.codigo}. Eventos pendientes: ${this.#pendingCount()}.`,
      'warning',
    );
    this.#emitState('evento-encolado');
    this.#ensureWatchdog();
    this.#kick();
    return record.promise;
  }

  retry(pieceId) {
    const record = this.#byPiece.get(pieceId);
    if (!record || record.settled || record.discarded) {
      return Promise.reject(createQueueError('No existe una clasificacion pendiente para esa pieza.', {
        kind: 'not-pending',
      }));
    }

    if (record.state === EVENT_QUEUE_STATES.SENDING) return record.promise;
    if (
      record.state === EVENT_QUEUE_STATES.WAITING_RETRY
      && record.nextRetryAt !== null
      && record.nextRetryAt > this.#now()
    ) {
      this.#message(
        `El servidor solicito esperar antes de reintentar ${record.event.codigo}.`,
        'warning',
      );
      return record.promise;
    }
    if (
      !record.promiseSettled
      && (
        record.state === EVENT_QUEUE_STATES.PENDING
        || record.state === EVENT_QUEUE_STATES.WAITING_RETRY
      )
    ) {
      this.#clearRetryTimer();
      record.automaticRetries = 0;
      record.recoveryRetries = 0;
      record.recoveryMode = false;
      record.nextRetryAt = null;
      record.lastError = null;
      record.manualRecovery = false;
      this.#setRecordState(record, EVENT_QUEUE_STATES.PENDING, 'reintento-manual');
      this.#kick();
      return record.promise;
    }

    this.#clearRetryTimer();
    record.deferred = createDeferred();
    record.promise = record.deferred.promise;
    record.promiseSettled = false;
    record.manualRecovery = true;
    record.automaticRetries = 0;
    record.recoveryRetries = 0;
    record.recoveryMode = false;
    record.nextRetryAt = null;
    record.lastError = null;
    this.#setRecordState(record, EVENT_QUEUE_STATES.PENDING, 'reintento-manual');
    this.#message(`Reintentando manualmente ${record.event.codigo}.`, 'info');
    this.#kick();
    return record.promise;
  }

  retryAll() {
    const pending = this.getPending()
      .filter(({ state }) => (
        state === EVENT_QUEUE_STATES.BLOCKED
        || state === EVENT_QUEUE_STATES.MANUAL_RETRY
      ));
    return Promise.allSettled(pending.map(({ pieceId }) => this.retry(pieceId)));
  }

  async waitForInFlight() {
    while (this.#inFlightPromise) {
      try {
        await this.#inFlightPromise;
      } catch {
        // El resultado se transforma en estado de cola dentro del procesador.
      }
    }
  }

  pause() {
    this.#paused = true;
    this.#clearRetryTimer();
    this.#clearWatchdogTimer();
    this.#emitState('procesador-pausado');
  }

  resume() {
    this.#paused = false;
    this.#emitState('procesador-reanudado');
    this.#ensureWatchdog();
    this.#kick();
  }

  discardPending(reason = 'descartado-explicitamente') {
    this.#clearRetryTimer();
    this.#clearWatchdogTimer();
    for (const record of this.#records) {
      if (record.settled || record.discarded) continue;
      record.discarded = true;
      record.nextRetryAt = null;
      record.lastError = createQueueError('La clasificacion fue descartada antes del reinicio.', {
        kind: 'discarded',
        recoverable: false,
      });
      this.#setRecordState(record, EVENT_QUEUE_STATES.DISCARDED, reason);
      this.#rejectRecord(record, record.lastError);
      this.#byPiece.delete(record.pieceId);
    }
    this.#records = this.#records.filter((record) => !record.discarded);
    this.#emitState(reason);
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#clearRetryTimer();
    this.#clearWatchdogTimer();
    this.#eventTarget?.removeEventListener?.('online', this.#onlineListener);
    this.#eventTarget?.removeEventListener?.('offline', this.#offlineListener);
    this.discardPending('cola-destruida');
  }

  #kick() {
    if (this.#workerPromise || this.#paused || this.#destroyed || this.#offlineHint) return;
    this.#workerPromise = this.#runWorker()
      .catch((error) => {
        this.#message(`Error interno de la cola: ${error.message}.`, 'error');
      })
      .finally(() => {
        this.#workerPromise = null;
        if (!this.#paused && !this.#destroyed) {
          this.#emitState('procesador-disponible');
          const next = this.#nextRecord();
          if (next?.state === EVENT_QUEUE_STATES.PENDING) this.#kick();
        }
      });
  }

  async #runWorker() {
    while (!this.#paused && !this.#destroyed) {
      const record = this.#nextRecord();
      if (!record) return;
      if (this.#offlineHint) return;

      if (record.state === EVENT_QUEUE_STATES.WAITING_RETRY) {
        const remaining = Math.max(0, record.nextRetryAt - this.#now());
        if (remaining > 0) {
          this.#scheduleRetry(remaining);
          return;
        }
        record.nextRetryAt = null;
        this.#setRecordState(record, EVENT_QUEUE_STATES.PENDING, 'reintento-programado');
      }

      if (
        record.state === EVENT_QUEUE_STATES.BLOCKED
        || record.state === EVENT_QUEUE_STATES.MANUAL_RETRY
      ) return;

      await this.#processRecord(record);
    }
  }

  #nextRecord() {
    return this.#records.find((record) => !record.settled && !record.discarded) ?? null;
  }

  async #processRecord(record) {
    const currentAttempt = this.#manager.getSnapshot?.();
    if (
      currentAttempt
      && (
        Number(currentAttempt.idIntento) !== record.attemptId
        || currentAttempt.estadoLocal !== 'en-curso'
      )
    ) {
      this.#block(record, createQueueError(
        'El intento asociado ya no esta activo; la clasificacion no se enviara a otro intento.',
        { kind: 'attempt-changed', recoverable: false },
      ));
      return;
    }

    record.sendAttempts += 1;
    record.updatedAt = this.#now();
    this.#setRecordState(record, EVENT_QUEUE_STATES.SENDING, 'envio-iniciado');
    this.#message(`Enviando clasificacion ${record.event.codigo}.`, 'info');

    const request = Promise.resolve().then(() => (
      this.#manager.registerClassification(record.event)
    ));
    this.#inFlightPromise = request;
    let response;
    try {
      response = await request;
    } catch (error) {
      if (this.#inFlightPromise === request) this.#inFlightPromise = null;
      await this.#handleError(record, error);
      return;
    }
    if (this.#inFlightPromise === request) this.#inFlightPromise = null;

    if (record.discarded || this.#destroyed) return;
    if (!hasClassificationResult(response)) {
      this.#block(record, createQueueError(
        'La respuesta confirmada no contiene es_correcto valido.',
        { kind: 'invalid-classification-response', recoverable: false },
      ));
      return;
    }

    if (!this.#isCurrentAttempt(record)) {
      this.#block(record, createQueueError(
        'La respuesta pertenece a un intento anterior y no se aplicara a la partida actual.',
        { kind: 'stale-attempt-response', recoverable: false },
      ));
      return;
    }
    this.#confirm(record, response, 'respuesta-confirmada');
  }

  async #handleError(record, error) {
    if (record.discarded || this.#destroyed) return;
    if (this.#paused) {
      record.lastError = error;
      record.nextRetryAt = null;
      this.#setRecordState(record, EVENT_QUEUE_STATES.PENDING, 'error-durante-pausa');
      return;
    }

    if (Number(error?.status) === 409) {
      await this.#resolveConflict(record, error);
      return;
    }

    if (!isRecoverableError(error)) {
      this.#block(record, error);
      return;
    }

    let delay;
    if (record.automaticRetries < this.#maxAutomaticRetries) {
      record.automaticRetries += 1;
      record.recoveryMode = false;
      delay = this.#retryDelay(record, error);
    } else {
      if (record.recoveryRetries >= this.#maxRecoveryRetries) {
        record.lastError = error;
        this.#setRecordState(record, EVENT_QUEUE_STATES.MANUAL_RETRY, 'reintentos-recuperacion-agotados');
        this.#rejectRecord(record, error);
        this.#message(
          `La recuperacion automatica de ${record.event.codigo} se agoto. Requiere intervencion manual.`,
          'error',
        );
        return;
      }

      record.recoveryRetries += 1;
      record.recoveryMode = true;
      delay = this.#recoveryRetryDelay(record, error);
      this.#message(
        `La recuperacion automatica de ${record.event.codigo} continuara en ${Math.ceil(delay / 1000)} s.`,
        'warning',
      );
    }

    this.#consecutiveRecoverableFailures += 1;
    record.nextRetryAt = this.#now() + delay;
    record.lastError = error;
    this.#setRecordState(record, EVENT_QUEUE_STATES.WAITING_RETRY, 'reintento-programado');
    this.#message(
      `Reintentando ${record.event.codigo} en ${Math.ceil(delay / 1000)} s.`,
      'warning',
    );
    this.#scheduleRetry(delay);
  }

  async #resolveConflict(record, conflictError) {
    this.#message(
      `Conflicto 409 para ${record.event.codigo}; verificando el historico antes de resolverlo.`,
      'warning',
    );
    if (typeof this.#manager.findClassificationEvent !== 'function') {
      this.#block(record, createQueueError(
        'El conflicto 409 no puede resolverse sin consultar el historico del intento.',
        { kind: 'conflict-unresolved', status: 409, recoverable: false, cause: conflictError },
      ));
      return;
    }

    let historicalEvent;
    const historyRequest = Promise.resolve().then(() => (
      this.#manager.findClassificationEvent(record.event)
    ));
    this.#inFlightPromise = historyRequest;
    try {
      historicalEvent = await historyRequest;
    } catch (error) {
      if (this.#inFlightPromise === historyRequest) this.#inFlightPromise = null;
      this.#block(record, createQueueError(
        'No se pudo consultar el historico para resolver el conflicto 409.',
        {
          kind: 'conflict-history-failed',
          status: error?.status ?? 409,
          recoverable: false,
          cause: error,
        },
      ));
      return;
    }
    if (this.#inFlightPromise === historyRequest) this.#inFlightPromise = null;

    if (
      historicalEvent
      && historicalEvent.codigo === record.event.codigo
      && Number(historicalEvent.id_contenedor) === record.event.id_contenedor
      && historicalEvent.clave_evento === record.event.clave_evento
      && hasClassificationResult(historicalEvent)
      && this.#isCurrentAttempt(record)
    ) {
      this.#confirm(record, historicalEvent, 'conflicto-confirmado-por-historico');
      return;
    }

    this.#block(record, createQueueError(
      'El historico no confirma exactamente el UUID, codigo y contenedor del conflicto 409.',
      { kind: 'conflict-unresolved', status: 409, recoverable: false, cause: conflictError },
    ));
  }

  #retryDelay(record, error) {
    const retryAfterMs = error?.retryAfterMs;
    if (
      retryAfterMs !== null
      && retryAfterMs !== undefined
      && Number.isFinite(Number(retryAfterMs))
      && Number(retryAfterMs) >= 0
    ) {
      // Retry-After is an instruction from the server. The 30 s ceiling only
      // applies to our exponential backoff, never to an explicit server wait.
      return Math.max(0, Math.round(Number(retryAfterMs)));
    }
    const base = Math.min(
      this.#maxRetryDelayMs,
      this.#initialRetryDelayMs * (2 ** Math.max(0, record.automaticRetries - 1)),
    );
    const variation = 0.8 + Math.min(1, Math.max(0, Number(this.#random()) || 0)) * 0.4;
    return Math.min(this.#maxRetryDelayMs, Math.max(1, Math.round(base * variation)));
  }

  #recoveryRetryDelay(record, error) {
    const retryAfterMs = error?.retryAfterMs;
    if (
      retryAfterMs !== null
      && retryAfterMs !== undefined
      && Number.isFinite(Number(retryAfterMs))
      && Number(retryAfterMs) >= 0
    ) {
      return Math.max(0, Math.round(Number(retryAfterMs)));
    }
    const base = Math.min(
      this.#maxRecoveryDelayMs,
      this.#recoveryRetryDelayMs * (2 ** Math.max(0, record.recoveryRetries - 1)),
    );
    return Math.min(this.#maxRecoveryDelayMs, Math.max(1, Math.round(base)));
  }

  #scheduleRetry(delay) {
    if (this.#paused || this.#destroyed || this.#offlineHint) return;
    const dueAt = this.#now() + Math.max(0, delay);
    if (this.#retryTimer !== null && this.#retryDueAt !== null && this.#retryDueAt <= dueAt) return;
    this.#clearRetryTimer();
    this.#retryDueAt = dueAt;
    this.#retryTimer = this.#setTimeout(() => {
      this.#retryTimer = null;
      this.#retryDueAt = null;
      this.#kick();
    }, Math.max(0, delay));
    this.#ensureWatchdog();
  }

  #clearRetryTimer() {
    if (this.#retryTimer !== null) this.#clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#retryDueAt = null;
  }

  #ensureWatchdog() {
    if (
      this.#paused
      || this.#destroyed
      || this.#pendingCount() === 0
      || !this.#hasActiveAttempt()
    ) {
      this.#clearWatchdogTimer();
      return;
    }
    if (this.#watchdogTimer !== null) return;

    const next = this.#nextRecord();
    if (
      !next
      || next.state === EVENT_QUEUE_STATES.BLOCKED
      || next.state === EVENT_QUEUE_STATES.MANUAL_RETRY
    ) return;

    this.#watchdogTimer = this.#setTimeout(() => {
      this.#watchdogTimer = null;
      this.#watchdogTick();
    }, this.#watchdogIntervalMs);
  }

  #clearWatchdogTimer() {
    if (this.#watchdogTimer !== null) this.#clearTimeout(this.#watchdogTimer);
    this.#watchdogTimer = null;
  }

  #watchdogTick() {
    if (
      this.#paused
      || this.#destroyed
      || this.#pendingCount() === 0
      || !this.#hasActiveAttempt()
    ) return;

    if (this.#offlineHint) {
      if (this.#offlineProbeDueAt !== null && this.#now() < this.#offlineProbeDueAt) {
        this.#ensureWatchdog();
        return;
      }
      this.#offlineHint = false;
      this.#offlineProbeDueAt = null;
      this.#emitState('watchdog-sondeo-red');
    }

    const next = this.#nextRecord();
    const idle = !this.#workerPromise && !this.#inFlightPromise;
    if (idle && next?.state === EVENT_QUEUE_STATES.PENDING) {
      this.#diagnostic({ change: 'watchdog-reactivado', record: next });
      this.#kick();
    } else if (idle && next?.state === EVENT_QUEUE_STATES.WAITING_RETRY) {
      const dueAt = next.nextRetryAt;
      if (dueAt === null || dueAt <= this.#now()) {
        next.nextRetryAt = null;
        this.#setRecordState(next, EVENT_QUEUE_STATES.PENDING, 'watchdog-reintento');
        this.#kick();
      } else if (this.#retryTimer === null) {
        this.#scheduleRetry(dueAt - this.#now());
      }
    }

    this.#diagnostic({
      change: 'watchdog-comprobacion',
      next,
      snapshot: this.getSnapshot(),
    });
    this.#ensureWatchdog();
  }

  #hasActiveAttempt() {
    const snapshot = this.#manager.getSnapshot?.();
    if (!snapshot) return true;
    return Number.isInteger(Number(snapshot.idIntento))
      && Number(snapshot.idIntento) > 0
      && snapshot.estadoLocal === 'en-curso';
  }

  #recoveryState(pending) {
    if (pending.length === 0) return 'sin-pendientes';
    if (pending.some((record) => (
      record.state === EVENT_QUEUE_STATES.BLOCKED
      || record.state === EVENT_QUEUE_STATES.MANUAL_RETRY
    ))) return 'requiere-intervencion';
    if (this.#offlineHint) return 'sin-conexion';
    if (pending.some((record) => record.recoveryMode || record.state === EVENT_QUEUE_STATES.WAITING_RETRY)) {
      return 'recuperando';
    }
    if (pending.some((record) => record.state === EVENT_QUEUE_STATES.SENDING)) return 'enviando';
    return 'activa';
  }

  #confirm(record, response, change) {
    if (record.settled || record.discarded) return;
    record.state = EVENT_QUEUE_STATES.CONFIRMED;
    record.updatedAt = this.#now();
    record.nextRetryAt = null;
    record.lastError = null;
    record.recoveryMode = false;
    record.settled = true;
    this.#confirmedCount += 1;
    this.#consecutiveRecoverableFailures = 0;
    this.#removeActiveRecord(record);

    try {
      this.#onConfirmed({
        pieceId: record.pieceId,
        piece: record.piece,
        bin: record.bin,
        event: cloneEvent(record.event),
        attemptId: record.attemptId,
        response,
      });
    } catch (error) {
      this.#message(`La aplicacion local de ${record.event.codigo} fallo despues de confirmar el evento.`, 'error');
    }
    this.#resolveRecord(record, response);
    this.#emitState(change);
    this.#message(
      `Clasificacion confirmada: ${record.event.codigo}. Eventos pendientes: ${this.#pendingCount()}.`,
      'success',
    );
  }

  #block(record, error) {
    if (record.settled || record.discarded) return;
    record.lastError = error;
    record.nextRetryAt = null;
    this.#setRecordState(record, EVENT_QUEUE_STATES.BLOCKED, 'error-no-recuperable');
    this.#rejectRecord(record, error);
    this.#message(
      `La clasificacion ${record.event.codigo} requiere intervencion. El evento se conserva.`,
      'error',
    );
  }

  #setRecordState(record, state, change) {
    record.state = state;
    record.updatedAt = this.#now();
    this.#emitState(change);
  }

  #resolveRecord(record, response) {
    if (record.promiseSettled) return;
    record.promiseSettled = true;
    record.deferred.resolve(response);
  }

  #rejectRecord(record, error) {
    if (record.promiseSettled) return;
    record.promiseSettled = true;
    record.deferred.reject(error);
  }

  #removeActiveRecord(record) {
    this.#byPiece.delete(record.pieceId);
    const index = this.#records.indexOf(record);
    if (index >= 0) this.#records.splice(index, 1);
  }

  #isCurrentAttempt(record) {
    const snapshot = this.#manager.getSnapshot?.();
    return !snapshot
      || (
        Number(snapshot.idIntento) === record.attemptId
        && snapshot.estadoLocal === 'en-curso'
      );
  }

  #pendingCount() {
    return this.#records.filter((record) => !record.settled && !record.discarded).length;
  }

  #publicRecord(record) {
    return {
      pieceId: record.pieceId,
      attemptId: record.attemptId,
      event: cloneEvent(record.event),
      state: record.state,
      sendAttempts: record.sendAttempts,
      automaticRetries: record.automaticRetries,
      recoveryRetries: record.recoveryRetries,
      recoveryMode: record.recoveryMode,
      recoveryFailureStreak: this.#consecutiveRecoverableFailures,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      nextRetryAt: record.nextRetryAt,
      lastError: clonePublicError(record.lastError),
    };
  }

  #emitState(change) {
    const snapshot = this.getSnapshot();
    try {
      this.#onState(snapshot, { change });
    } catch {
      // La interfaz no debe detener el procesador de eventos.
    }
    this.#diagnostic({ change, snapshot });
    this.#ensureWatchdog();
  }

  #diagnostic({ change, record = null, next = null, snapshot = this.getSnapshot() }) {
    if (!this.#onDiagnostic) return;
    const safeRecord = record ? this.#publicRecord(record) : null;
    try {
      this.#onDiagnostic({
        change,
        timestamp: this.#now(),
        watchdogActivo: snapshot.watchdogActivo,
        solicitudEnVuelo: snapshot.solicitudEnVuelo,
        estadoCola: snapshot.estadoRecuperacion,
        pendientes: snapshot.pendientes,
        evento: safeRecord ?? (next ? this.#publicRecord(next) : null),
      });
    } catch {
      // El diagnostico opcional no debe interrumpir la cola.
    }
  }

  #message(text, type) {
    try {
      this.#onMessage({ text, type });
    } catch {
      // Los mensajes de interfaz son auxiliares.
    }
  }
}

export default ClassificationEventQueue;
