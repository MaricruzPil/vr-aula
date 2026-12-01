function hasExitWarning(snapshot) {
  return Boolean(snapshot?.warnOnExit);
}

export class VrPageLifecycleGuard {
  #integration;
  #eventTarget;
  #unsubscribe;
  #beforeUnloadBound = false;
  #pageExitCancelSent = false;
  #handleBeforeUnload = (event) => {
    const snapshot = this.#integration.getPageExitSnapshot();
    if (!hasExitWarning(snapshot)) return;

    // Modern browsers ignore custom text and show a native generic dialog.
    // No cancellation is sent here: the user may choose to remain.
    event.preventDefault?.();
    event.returnValue = '';
  };
  #handlePageHide = (event) => {
    // A persisted page is entering bfcache and may be restored. It is not a
    // confirmed abandonment and must not cancel the remote attempt.
    if (event?.persisted) return;
    if (this.#pageExitCancelSent) return;

    const snapshot = this.#integration.getPageExitSnapshot();
    if (!snapshot.canAutoCancel) return;

    this.#pageExitCancelSent = true;
    try {
      // The integration sends only PUT /intentos/{id}/cancelar with the
      // in-memory token and keepalive. A response is never promoted to a
      // confirmed local terminal state during teardown.
      Promise.resolve(this.#integration.requestCancelOnPageExit({ keepalive: true }))
        .catch(() => {});
    } catch {
      // The page is leaving. The explicit/manual recovery path remains the
      // source of truth when the browser cannot start the request.
    }
  };
  #handlePageShow = (event) => {
    if (!event?.persisted) return;

    // bfcache restoration keeps the session alive and allows a future real
    // pagehide to make a fresh, guarded decision.
    this.#pageExitCancelSent = false;
    this.#syncBeforeUnload(this.#integration.getPageExitSnapshot());
  };

  constructor({ integration, eventTarget = globalThis } = {}) {
    if (!integration || typeof integration.getPageExitSnapshot !== 'function') {
      throw new Error('La integracion VR no es valida para el ciclo de vida.');
    }
    if (!eventTarget || typeof eventTarget.addEventListener !== 'function') {
      throw new Error('El destino de eventos no es valido para el ciclo de vida.');
    }

    this.#integration = integration;
    this.#eventTarget = eventTarget;
    this.#eventTarget.addEventListener('pagehide', this.#handlePageHide);
    this.#eventTarget.addEventListener('pageshow', this.#handlePageShow);
    this.#unsubscribe = typeof integration.subscribeLifecycle === 'function'
      ? integration.subscribeLifecycle((snapshot) => this.#syncBeforeUnload(snapshot))
      : null;
    this.#syncBeforeUnload(integration.getPageExitSnapshot());
  }

  dispose() {
    this.#removeBeforeUnload();
    this.#eventTarget.removeEventListener('pagehide', this.#handlePageHide);
    this.#eventTarget.removeEventListener('pageshow', this.#handlePageShow);
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  #syncBeforeUnload(snapshot) {
    if (hasExitWarning(snapshot)) {
      if (this.#beforeUnloadBound) return;
      this.#eventTarget.addEventListener('beforeunload', this.#handleBeforeUnload);
      this.#beforeUnloadBound = true;
      return;
    }
    this.#removeBeforeUnload();
  }

  #removeBeforeUnload() {
    if (!this.#beforeUnloadBound) return;
    this.#eventTarget.removeEventListener('beforeunload', this.#handleBeforeUnload);
    this.#beforeUnloadBound = false;
  }
}

export default VrPageLifecycleGuard;
