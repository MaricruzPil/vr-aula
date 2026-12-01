import {
  INTENTO_ESTADOS,
  isCompleteOfficialDashboard,
} from './intentos.js';
import ClassificationEventQueue from './cola-eventos.js';

const TERMINAL_STATES = new Set([
  INTENTO_ESTADOS.FINALIZADO,
  INTENTO_ESTADOS.CANCELADO,
]);

function hasActiveRemoteAttempt(snapshot) {
  return Number.isInteger(snapshot?.idIntento)
    && snapshot.idIntento > 0
    && !TERMINAL_STATES.has(snapshot.estadoLocal);
}

function errorText(error, fallback) {
  return typeof error?.message === 'string' && error.message.length > 0
    ? error.message
    : fallback;
}

function isTransientDashboardError(error) {
  return Boolean(error?.recoverable)
    || error?.kind === 'network'
    || error?.kind === 'timeout'
    || error?.kind === 'operation-conflict'
    || [408, 425, 429, 500, 502, 503, 504].includes(Number(error?.status));
}

export class VrSceneIntegration {
  #manager;
  #game;
  #onMessage;
  #onIntentState;
  #onQueueState;
  #unsubscribe;
  #lifecycleListeners = new Set();
  #queue;
  #startPromise = null;
  #resetPromise = null;
  #resetting = false;
  #dashboardSyncPromise = null;
  #dashboardSyncTimer = null;
  #dashboardSyncQueued = false;
  #dashboardSyncDelayMs;
  #setTimeout;
  #clearTimeout;
  #dashboardRetryCount = 0;
  #dashboardRetryDelayMs = 2000;
  #dashboardRetryMaxDelayMs = 30000;
  #dashboardQueuedDelayMs = null;
  #dashboardRevision = 0;
  #finalizationPromise = null;
  #finalizationPending = false;

  constructor({
    manager,
    game,
    onMessage = () => {},
    onIntentState = () => {},
    onQueueState = () => {},
    queueOptions = {},
    dashboardSyncDelayMs = 150,
  }) {
    if (!manager || typeof manager.getSnapshot !== 'function') {
      throw new Error('El gestor de intentos no es valido.');
    }
    if (!game || typeof game.start !== 'function' || typeof game.reset !== 'function') {
      throw new Error('La instancia del juego no es valida.');
    }
    this.#manager = manager;
    this.#game = game;
    this.#onMessage = onMessage;
    this.#onIntentState = onIntentState;
    this.#onQueueState = onQueueState;
    this.#dashboardSyncDelayMs = Math.max(0, Number(dashboardSyncDelayMs) || 0);
    this.#setTimeout = queueOptions.setTimeoutImpl
      ?? globalThis.setTimeout?.bind(globalThis);
    this.#clearTimeout = queueOptions.clearTimeoutImpl
      ?? globalThis.clearTimeout?.bind(globalThis);
    this.#queue = new ClassificationEventQueue({
      manager,
      ...queueOptions,
      onConfirmed: (record) => this.#applyConfirmedClassification(record),
      onMessage: (message) => this.#message(message.text, message.type),
      onState: (snapshot, change) => {
        this.#onQueueState(snapshot, change);
        this.#handleQueueState(snapshot, change);
        this.#emitLifecycle();
      },
    });
    this.#unsubscribe = typeof manager.subscribe === 'function'
      ? manager.subscribe((snapshot) => {
        this.#onIntentState(snapshot);
        this.#emitLifecycle();
      })
      : null;
  }

  subscribeLifecycle(listener) {
    if (typeof listener !== 'function') {
      throw new Error('El listener de ciclo de vida debe ser una funcion.');
    }
    this.#lifecycleListeners.add(listener);
    listener(this.getPageExitSnapshot());
    return () => this.#lifecycleListeners.delete(listener);
  }

  getPageExitSnapshot() {
    const manager = this.#manager.getSnapshot();
    const queue = this.#queue.getSnapshot();
    const activeAttempt = hasActiveRemoteAttempt(manager);
    const queuePending = queue.pendientes > 0
      || queue.enviando > 0
      || queue.procesadorActivo
      || queue.solicitudEnVuelo
      || queue.reintentoProgramado
      || queue.watchdogActivo;
    const pendingOperation = Boolean(
      manager.ocupado
      || this.#startPromise
      || this.#resetPromise
      || this.#resetting
      || this.#dashboardSyncPromise
      || this.#dashboardSyncTimer !== null
      || this.#finalizationPending
      || this.#finalizationPromise,
    );
    const canAutoCancel = manager.estadoLocal === INTENTO_ESTADOS.EN_CURSO
      && activeAttempt
      && !queuePending
      && !pendingOperation;

    return {
      activeAttempt,
      attemptId: manager.idIntento,
      estadoLocal: manager.estadoLocal,
      pendingClassifications: queue.pendientes,
      pendingOperation: queuePending || pendingOperation,
      warnOnExit: activeAttempt || queuePending || pendingOperation,
      canAutoCancel,
    };
  }

  requestCancelOnPageExit(options = {}) {
    const lifecycle = this.getPageExitSnapshot();
    if (!lifecycle.canAutoCancel) {
      return {
        solicitudEnviada: false,
        confirmada: false,
        razon: 'operacion-pendiente-o-estado-no-seguro',
      };
    }
    if (typeof this.#manager.requestCancelOnPageExit !== 'function') {
      return {
        solicitudEnviada: false,
        confirmada: false,
        razon: 'gestor-sin-cancelacion-de-cierre',
      };
    }
    return this.#manager.requestCancelOnPageExit(options);
  }

  getPendingClassifications() {
    return this.#queue.getPending().map(({ pieceId, event, state, lastError }) => ({
      pieceId,
      event: { ...event },
      state,
      lastError,
    }));
  }

  getQueueSnapshot() {
    return this.#queue.getSnapshot();
  }

  getQueueDiagnostics() {
    return this.#queue.getDiagnostics();
  }

  hasPendingClassifications() {
    return this.#queue.getSnapshot().pendientes > 0;
  }

  async start() {
    if (this.#startPromise) return this.#startPromise;
    if (this.#resetting) return undefined;
    if (this.#game.phase === 'running') return this.#manager.getSnapshot();

    this.#startPromise = this.#start()
      .finally(() => {
        this.#startPromise = null;
      });
    return this.#startPromise;
  }

  async #start() {
    let snapshot = this.#manager.getSnapshot();
    this.#message('Conectando con AWS para iniciar la partida.', 'info');

    try {
      if (snapshot.estadoLocal === INTENTO_ESTADOS.SIN_INTENTO) {
        snapshot = await this.#manager.createAttempt();
      } else if (
        snapshot.estadoLocal === INTENTO_ESTADOS.CANCELADO
        || snapshot.estadoLocal === INTENTO_ESTADOS.FINALIZADO
      ) {
        snapshot = await this.#manager.restart();
      } else if (snapshot.estadoLocal !== INTENTO_ESTADOS.EN_CURSO) {
        throw new Error(
          snapshot.estadoLocal === INTENTO_ESTADOS.RESULTADO_INCIERTO
            ? 'El resultado anterior es incierto; no se repetira el inicio automaticamente.'
            : 'El intento no esta listo para iniciar una partida.',
        );
      }

      const dashboard = await this.synchronizeDashboard({
        reason: 'inicio-confirmado',
        immediate: true,
        expectedAttemptId: snapshot.idIntento,
      });
      const current = this.#manager.getSnapshot();
      if (
        !dashboard
        || Number(current.idIntento) !== Number(snapshot.idIntento)
        || current.estadoLocal !== INTENTO_ESTADOS.EN_CURSO
      ) {
        throw new Error('No se pudo confirmar el dashboard inicial del intento.');
      }

      this.#game.start({
        dashboard,
        attemptId: Number(snapshot.idIntento),
      });
      this.#message('Partida activa. La puntuacion oficial la controla AWS.', 'success');
      return this.#manager.getSnapshot();
    } catch (error) {
      const current = this.#manager.getSnapshot();
      if (current.estadoLocal === INTENTO_ESTADOS.RESULTADO_INCIERTO) {
        this.#message('Resultado incierto al iniciar. No se repetira el POST automaticamente.', 'warning');
      } else {
        this.#message(`Error de conexion al iniciar: ${errorText(error, 'operacion fallida')}.`, 'error');
      }
      throw error;
    }
  }

  async reset({ discardPending = false } = {}) {
    if (this.#resetPromise) return this.#resetPromise;
    if (this.#startPromise) {
      this.#message('Espera a que termine la conexion con AWS antes de reiniciar.', 'warning');
      return undefined;
    }

    this.#resetting = true;
    this.#emitLifecycle();
    this.#resetPromise = this.#reset({ discardPending })
      .finally(() => {
        this.#resetPromise = null;
        this.#resetting = false;
        this.#emitLifecycle();
      });
    return this.#resetPromise;
  }

  async #reset({ discardPending }) {
    this.#message('Preparando un reinicio seguro de la partida.', 'info');
    this.#queue.pause();
    try {
      await this.#queue.waitForInFlight();
      if (this.#dashboardSyncPromise) {
        await this.#dashboardSyncPromise.catch(() => {});
      }
      if (this.#finalizationPromise) {
        await this.#finalizationPromise.catch(() => {});
      }
      const pendingCount = this.#queue.getSnapshot().pendientes;
      if (pendingCount > 0 && !discardPending) {
        const error = new Error(
          `Hay ${pendingCount} clasificacion(es) pendiente(s). Resuelvelas o confirma su descarte antes de reiniciar.`,
        );
        error.kind = 'pending-classifications';
        error.recoverable = true;
        this.#message(error.message, 'warning');
        throw error;
      }

      let snapshot = this.#manager.getSnapshot();
      if (
        snapshot.estadoLocal === INTENTO_ESTADOS.RESULTADO_INCIERTO
        && !hasActiveRemoteAttempt(snapshot)
      ) {
        throw new Error('No se puede reiniciar: el resultado de la creacion remota es incierto.');
      }

      if (hasActiveRemoteAttempt(snapshot)) {
        try {
          snapshot = await this.#manager.cancelAttempt();
        } catch (error) {
          this.#message(
            `No se reinicio la escena porque no se confirmo la cancelacion remota: ${errorText(error, 'operacion fallida')}.`,
            'warning',
          );
          throw error;
        }
      } else if (
        snapshot.estadoLocal === INTENTO_ESTADOS.ERROR
        && !hasActiveRemoteAttempt(snapshot)
      ) {
        this.#manager.acknowledgeError();
      }

      if (pendingCount > 0) {
        this.#queue.discardPending();
        this.#message(
          `Se descartaron explicitamente ${pendingCount} clasificacion(es) del intento cancelado.`,
          'warning',
        );
      }
      this.#game.reset();
      this.#queue.resume();
      this.#message('Escenario reiniciado. El siguiente intento se creara al pulsar COMENZAR.', 'info');
      return snapshot;
    } catch (error) {
      this.#queue.resume();
      throw error;
    }
  }

  registerClassification({ piece, bin, event }) {
    if (this.#resetting) {
      return Promise.reject(new Error('El reinicio esta cancelando la partida actual.'));
    }
    if (!piece?.id || !event?.codigo || !event?.clave_evento) {
      return Promise.reject(new Error('La clasificacion no contiene una pieza o UUID valido.'));
    }
    const snapshot = this.#manager.getSnapshot();
    if (
      snapshot.estadoLocal !== INTENTO_ESTADOS.EN_CURSO
      || !Number.isInteger(Number(snapshot.idIntento))
      || Number(snapshot.idIntento) < 1
    ) {
      return Promise.reject(new Error('No hay un intento remoto en curso para registrar la clasificacion.'));
    }

    return this.#queue.enqueue({
      pieceId: piece.id,
      piece,
      bin,
      event,
      attemptId: Number(snapshot.idIntento),
    });
  }

  retryPendingClassification(pieceId) {
    return this.#queue.retry(pieceId);
  }

  async recoverPendingClassifications() {
    const pending = this.#queue.getSnapshot().pendientes;
    if (pending === 0) {
      await this.synchronizeDashboard({ reason: 'recuperacion-manual', immediate: true }).catch(() => {});
      this.#message('No hay clasificaciones pendientes para recuperar.', 'info');
      return [];
    }
    this.#message(`Recuperando ${pending} clasificacion(es) pendiente(s).`, 'info');
    const results = await this.#queue.retryAll();
    await this.#queue.waitForInFlight();
    await this.synchronizeDashboard({ reason: 'recuperacion-manual', immediate: true }).catch(() => {});
    return results;
  }

  async waitForClassifications() {
    await this.#queue.waitForInFlight();
  }

  async waitForFinalization() {
    if (this.#finalizationPromise) return this.#finalizationPromise;
    return null;
  }

  async reconcileAttempt() {
    return this.synchronizeDashboard({
      reason: 'reconciliacion-manual',
      immediate: true,
    });
  }

  async synchronizeDashboard({ reason = 'manual', immediate = true, expectedAttemptId = null } = {}) {
    if (!immediate) {
      this.#queueDashboardSync(reason);
      return this.#dashboardSyncPromise;
    }
    if (this.#dashboardSyncTimer !== null) {
      this.#clearTimeout?.(this.#dashboardSyncTimer);
      this.#dashboardSyncTimer = null;
    }
    this.#dashboardSyncQueued = false;
    this.#dashboardQueuedDelayMs = null;
    this.#dashboardRetryCount = 0;
    this.#emitLifecycle();
    return this.#runDashboardSync(reason, expectedAttemptId);
  }

  destroy() {
    if (this.#dashboardSyncTimer !== null) this.#clearTimeout?.(this.#dashboardSyncTimer);
    this.#dashboardSyncTimer = null;
    this.#dashboardQueuedDelayMs = null;
    this.#queue.destroy();
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#lifecycleListeners.clear();
  }

  #handleQueueState(snapshot, change) {
    const changeName = change?.change ?? change;
    this.#game.setQueueState?.(snapshot);
    if (snapshot.conexion === 'sin-conexion') {
      this.#game.setConnectionState?.('sin-conexion');
    } else if (snapshot.estadoRecuperacion === 'requiere-intervencion') {
      this.#game.setConnectionState?.('requiere-intervencion');
    } else if (snapshot.estadoRecuperacion === 'recuperando') {
      this.#game.setConnectionState?.('sincronizando');
    }
    if (changeName === 'conexion-disponible') {
      this.#game.setConnectionState?.('disponible');
      this.#queueDashboardSync('reconexion');
    }
    if (
      snapshot.pendientes === 0
      && (
        changeName === 'respuesta-confirmada'
        || changeName === 'conflicto-confirmado-por-historico'
      )
    ) {
      this.#queueDashboardSync('clasificacion-confirmada');
    }
    if (snapshot.pendientes === 0 && snapshot.confirmados > 0) {
      this.#queueDashboardSync('cola-vacia');
    }
  }

  #queueDashboardSync(reason, delay = this.#dashboardSyncDelayMs) {
    this.#dashboardSyncQueued = true;
    if (this.#dashboardSyncPromise || this.#dashboardSyncTimer !== null) return;
    if (typeof this.#setTimeout !== 'function') {
      void this.#runDashboardSync(reason).catch(() => {});
      return;
    }
    this.#dashboardSyncTimer = this.#setTimeout(() => {
      this.#dashboardSyncTimer = null;
      this.#emitLifecycle();
      void this.#runDashboardSync(reason).catch(() => {});
    }, Math.max(0, Number(delay) || 0));
    this.#emitLifecycle();
  }

  #runDashboardSync(reason, expectedAttemptId = null) {
    if (this.#dashboardSyncPromise) {
      this.#dashboardSyncQueued = true;
      return this.#dashboardSyncPromise;
    }

    const current = this.#manager.getSnapshot();
    const attemptId = expectedAttemptId ?? current.idIntento;
    if (!Number.isInteger(Number(attemptId)) || Number(attemptId) < 1) {
      this.#dashboardSyncQueued = false;
      return Promise.resolve(null);
    }
    if (
      current.estadoLocal !== INTENTO_ESTADOS.EN_CURSO
      && current.estadoLocal !== INTENTO_ESTADOS.RESULTADO_INCIERTO
      && current.estadoLocal !== INTENTO_ESTADOS.FINALIZANDO
    ) {
      this.#dashboardSyncQueued = false;
      return Promise.resolve(null);
    }

    this.#dashboardSyncQueued = false;
    const revision = ++this.#dashboardRevision;
    const syncMethod = typeof this.#manager.synchronizeDashboard === 'function'
      ? this.#manager.synchronizeDashboard.bind(this.#manager)
      : this.#manager.refreshDashboard?.bind(this.#manager);
    if (!syncMethod) return Promise.resolve(null);

    let readyToFinalize = null;
    this.#dashboardSyncPromise = Promise.resolve()
      .then(() => syncMethod({
        expectedAttemptId: attemptId,
        background: true,
      }))
      .then((dashboard) => {
        this.#dashboardRetryCount = 0;
        const after = this.#manager.getSnapshot();
        const responseAttemptId = Number(dashboard?.resumen?.id_intento ?? attemptId);
        if (
          Number(after.idIntento) !== Number(attemptId)
          || responseAttemptId !== Number(attemptId)
        ) return null;

        this.#game.applyOfficialDashboard?.(dashboard, {
          attemptId: Number(attemptId),
          revision,
          connection: 'disponible',
        });
        this.#game.setConnectionState?.('disponible');
        if (
          after.estadoLocal === INTENTO_ESTADOS.EN_CURSO
          && isCompleteOfficialDashboard(dashboard)
          && this.#queue.getSnapshot().pendientes === 0
        ) {
          readyToFinalize = { dashboard, attemptId: Number(attemptId) };
        }
        return dashboard;
      })
      .catch((error) => {
        this.#game.setConnectionState?.('sin-conexion');
        this.#message(
          `No se pudo sincronizar el dashboard (${reason}). Se conserva el ultimo resultado oficial.`,
          'warning',
        );
        if (isTransientDashboardError(error) && hasActiveRemoteAttempt(this.#manager.getSnapshot())) {
          this.#dashboardRetryCount += 1;
          this.#dashboardQueuedDelayMs = Math.min(
            this.#dashboardRetryMaxDelayMs,
            this.#dashboardRetryDelayMs * (2 ** Math.max(0, this.#dashboardRetryCount - 1)),
          );
          this.#dashboardSyncQueued = true;
        }
        throw error;
      })
      .finally(() => {
        this.#dashboardSyncPromise = null;
        this.#emitLifecycle();
        if (readyToFinalize) {
          this.#finalizationPending = true;
          this.#emitLifecycle();
          void this.#finalizeWhenReady(
            readyToFinalize.dashboard,
            readyToFinalize.attemptId,
          ).catch((error) => {
            this.#message(`No se pudo completar el cierre remoto: ${errorText(error, 'operacion fallida')}.`, 'error');
          });
        }
        if (this.#dashboardSyncQueued && !this.#resetting) {
          const retryDelay = this.#dashboardQueuedDelayMs;
          this.#dashboardQueuedDelayMs = null;
          this.#queueDashboardSync('sincronizacion-pendiente', retryDelay ?? this.#dashboardSyncDelayMs);
        }
      });
    return this.#dashboardSyncPromise;
  }

  async #finalizeWhenReady(dashboard, attemptId) {
    try {
      // Let the dashboard request that triggered this check settle first. The
      // pending flag closes the cancellation race during this microtask gap.
      await Promise.resolve();
      if (this.#finalizationPromise) return this.#finalizationPromise;
      if (this.#queue.getSnapshot().pendientes > 0) return null;
      const current = this.#manager.getSnapshot();
      if (
        Number(current.idIntento) !== Number(attemptId)
        || current.estadoLocal !== INTENTO_ESTADOS.EN_CURSO
        || !isCompleteOfficialDashboard(dashboard)
      ) return null;

      this.#finalizationPromise = (async () => {
        this.#message('20 aciertos oficiales confirmados. Preparando la finalizacion remota.', 'success');
        try {
          const result = await this.#manager.finalizeAttempt({
            requireCompleteContainers: true,
          });
          const finalDashboard = result?.dashboard;
          if (finalDashboard) {
            this.#game.applyOfficialDashboard?.(finalDashboard, {
              attemptId,
              revision: ++this.#dashboardRevision,
              connection: 'disponible',
            });
          }
          const finalSnapshot = this.#manager.getSnapshot();
          if (finalSnapshot.estadoLocal !== INTENTO_ESTADOS.FINALIZADO) {
            throw new Error('La finalizacion no quedo confirmada en estado terminal.');
          }
          this.#message('Simulacion completada. El resultado oficial quedo finalizado en AWS.', 'success');
          return finalSnapshot;
        } catch (error) {
          const afterFailure = this.#manager.getSnapshot();
          if (
            Number(afterFailure.idIntento) === Number(attemptId)
            && hasActiveRemoteAttempt(afterFailure)
          ) {
            try {
              const reconciled = await this.#runDashboardSync('reconciliacion-finalizacion', attemptId);
              const reconciledState = this.#manager.getSnapshot();
              if (reconciledState.estadoLocal === INTENTO_ESTADOS.FINALIZADO) {
                this.#message('AWS confirmo la finalizacion durante la reconciliacion.', 'success');
                return reconciledState;
              }
              if (reconciledState.estadoLocal === INTENTO_ESTADOS.EN_CURSO) {
                this.#message(
                  'La finalizacion no quedo confirmada. El mismo intento permanece EN_CURSO para una recuperacion controlada.',
                  'warning',
                );
              } else if (reconciled === null) {
                this.#message('No se pudo reconciliar el resultado de la finalizacion.', 'warning');
              }
            } catch {
              this.#message('La finalizacion quedo en resultado incierto; conserva el mismo intento para reconciliarlo.', 'warning');
            }
          }
          throw error;
        } finally {
          this.#finalizationPromise = null;
          this.#finalizationPending = false;
          this.#emitLifecycle();
        }
      })();
      this.#emitLifecycle();
      return this.#finalizationPromise;
    } finally {
      if (!this.#finalizationPromise) {
        this.#finalizationPending = false;
        this.#emitLifecycle();
      }
    }
  }

  #applyConfirmedClassification({ piece, bin, event, response, attemptId }) {
    const snapshot = this.#manager.getSnapshot();
    if (Number(snapshot.idIntento) !== Number(attemptId)) return;
    if (snapshot.estadoLocal !== INTENTO_ESTADOS.EN_CURSO) return;
    this.#game.confirmClassification?.(piece, bin, event, response);
  }

  #message(text, type) {
    if (typeof this.#game.message === 'function') {
      this.#game.message(text, type);
      return;
    }
    this.#onMessage({ text, type });
  }

  #emitLifecycle() {
    if (this.#lifecycleListeners.size === 0) return;
    const snapshot = this.getPageExitSnapshot();
    this.#lifecycleListeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch {
        // A lifecycle observer must not interrupt the VR/API integration.
      }
    });
  }
}

export default VrSceneIntegration;
