import * as THREE from 'three';
import {
  APP_CONFIG,
  COLORS,
  PIECE_STATES,
  SHAPE_DEFINITIONS,
  getShapeHorizontalExtent,
} from './config.js';
import {
  setBodyDynamic,
  setBodyKinematic,
} from './physics.js';
import {
  setActionButtonLabel,
  setActionButtonVisibility,
  updateVisualTransforms,
} from './scene.js';

const PHASE_LABELS = {
  idle: 'en espera',
  running: 'en curso',
  paused: 'pausada',
  finished: 'finalizada',
  cancelled: 'cancelada',
};

const OFFICIAL_STATES = Object.freeze({
  EN_CURSO: 'EN_CURSO',
  FINALIZADO: 'FINALIZADO',
  CANCELADO: 'CANCELADO',
});

const CONTAINER_CATEGORIES = Object.freeze({
  1: 'esfera',
  2: 'cubo',
  3: 'piramide',
  4: 'prisma',
});

function numericValue(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function officialDateMs(value) {
  const date = Date.parse(value ?? '');
  return Number.isFinite(date) ? date : null;
}

function createClassificationKey() {
  if (typeof globalThis.crypto?.randomUUID !== 'function') {
    throw new Error('El navegador no proporciona crypto.randomUUID().');
  }
  return globalThis.crypto.randomUUID();
}

function parseServerCorrectness(response) {
  const value = response?.es_correcto;
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  return null;
}

export class ClassificationGame {
  constructor({
    sceneData,
    audio,
    onUpdate = () => {},
    onMessage = () => {},
    onStartRequested = null,
    onResetRequested = null,
    onRetryRequested = null,
    onClassificationRequested = null,
    createEventKey = createClassificationKey,
  }) {
    this.sceneData = sceneData;
    this.audio = audio;
    this.onUpdate = onUpdate;
    this.onMessage = onMessage;
    this.onStartRequested = onStartRequested;
    this.onResetRequested = onResetRequested;
    this.onRetryRequested = onRetryRequested;
    this.onClassificationRequested = onClassificationRequested;
    this.createEventKey = createEventKey;
    this.phase = 'idle';
    this.startedAt = null;
    this.finishedAt = null;
    this.pauseStartedAt = null;
    this.pausedDuration = 0;
    this.lastHudUpdate = 0;
    this.lastFloorMessageAt = 0;
    this.heldPieces = new Set();
    this.grabScratch = {
      pointerPosition: new THREE.Vector3(),
      pointerQuaternion: new THREE.Quaternion(),
      previousPointerQuaternion: new THREE.Quaternion(),
      pointerDeltaQuaternion: new THREE.Quaternion(),
      rotationAxis: new THREE.Vector3(),
      target: new THREE.Vector3(),
      currentPosition: new THREE.Vector3(),
      displacement: new THREE.Vector3(),
      smoothedTarget: new THREE.Vector3(),
      handVelocity: new THREE.Vector3(),
    };
    this.metrics = this.createMetrics();
    this.queueStatus = {
      pendientes: 0,
      enviando: 0,
      solicitudEnVuelo: false,
      reintentoProgramado: false,
      watchdogActivo: false,
      estadoRecuperacion: 'sin-pendientes',
    };
    this.clearOfficialScore();
    setActionButtonVisibility(this.sceneData.startButton, true);
    setActionButtonVisibility(this.sceneData.resetButton, true);
    this.refreshHud(true);
  }

  createMetrics() {
    return {
      correct: 0,
      errors: 0,
      attempts: 0,
      categoryCounts: Object.fromEntries(SHAPE_DEFINITIONS.map((shape) => [shape.id, 0])),
      binTimes: Object.fromEntries(this.sceneData.bins.map((bin) => [bin.id, null])),
    };
  }

  reset() {
    this.releaseAll();
    this.sceneData.resetPieces();
    this.phase = 'idle';
    this.startedAt = null;
    this.finishedAt = null;
    this.pauseStartedAt = null;
    this.pausedDuration = 0;
    this.metrics = this.createMetrics();
    this.clearOfficialScore();
    setActionButtonLabel(this.sceneData.startButton, 'COMENZAR', COLORS.mint);
    setActionButtonVisibility(this.sceneData.startButton, true);
    setActionButtonVisibility(this.sceneData.resetButton, true);
    this.message('Escenario reiniciado. Pulsa COMENZAR dentro del laboratorio.', 'info');
    this.refreshHud(true);
  }

  start({ dashboard = null, attemptId = null } = {}) {
    if (this.phase === 'running') return;
    if (this.phase === 'paused') {
      this.resume();
      return;
    }

    this.releaseAll();
    this.sceneData.resetPieces();
    this.phase = 'running';
    this.startedAt = performance.now();
    this.finishedAt = null;
    this.pauseStartedAt = null;
    this.pausedDuration = 0;
    this.metrics = this.createMetrics();
    this.clearOfficialScore();
    if (dashboard) {
      this.applyOfficialDashboard(dashboard, {
        attemptId,
        revision: 0,
        connection: 'disponible',
      });
    }
    setActionButtonLabel(this.sceneData.startButton, 'EN CURSO', COLORS.mint);
    setActionButtonVisibility(this.sceneData.startButton, false);
    setActionButtonVisibility(this.sceneData.resetButton, true);
    this.message('Partida iniciada. Clasifica las veinte piezas.', 'info');
    this.audio?.start();
    this.refreshHud(true);
  }

  pause(reason = 'La sesión VR terminó; el cronómetro quedó pausado.') {
    if (this.phase !== 'running') return;
    this.phase = 'paused';
    this.pauseStartedAt = performance.now();
    this.releaseAll();
    setActionButtonLabel(this.sceneData.startButton, 'CONTINUAR', COLORS.yellow);
    setActionButtonVisibility(this.sceneData.startButton, true);
    setActionButtonVisibility(this.sceneData.resetButton, true);
    this.message(reason, 'warning');
    this.refreshHud(true);
  }

  resume() {
    if (this.phase !== 'paused') return;
    this.pausedDuration += performance.now() - this.pauseStartedAt;
    this.pauseStartedAt = null;
    this.phase = 'running';
    setActionButtonLabel(this.sceneData.startButton, 'EN CURSO', COLORS.mint);
    setActionButtonVisibility(this.sceneData.startButton, false);
    this.message('Cronómetro reanudado.', 'info');
    this.refreshHud(true);
  }

  finish() {
    if (this.phase === 'finished') return;
    this.phase = 'finished';
    this.finishedAt = performance.now();
    this.releaseAll();
    setActionButtonLabel(this.sceneData.startButton, 'COMPLETADA', COLORS.success);
    setActionButtonVisibility(this.sceneData.startButton, false);
    setActionButtonVisibility(this.sceneData.resetButton, true);
    this.message(
      `Laboratorio completo: 20/20, precisión ${this.getAccuracy()} %, errores ${this.metrics.errors}.`,
      'success',
    );
    this.audio?.finish();
    this.refreshHud(true);
  }

  handleAction(action) {
    if (action === 'reset') return this.onResetRequested?.() ?? this.reset();
    if (action === 'start') return this.onStartRequested?.() ?? this.start();
    if (action === 'recover') return this.onRetryRequested?.() ?? undefined;
    return undefined;
  }

  beginGrab(piece, pointer, grabPoint = null) {
    if (
      this.phase !== 'running'
      || (this.officialSummary && this.officialSummary.estado !== OFFICIAL_STATES.EN_CURSO)
      || !piece
      || piece.state === PIECE_STATES.CLASSIFIED
      || piece.state === PIECE_STATES.PENDING
    ) return false;
    if (piece.heldBy || this.heldPieces.has(piece)) return false;
    if (!pointer?.pointerObject) return false;

    const pointerPosition = new THREE.Vector3();
    pointer.pointerObject.getWorldPosition(pointerPosition);
    const pointerToPiece = new THREE.Vector3().subVectors(piece.body.position, pointerPosition);
    const pointerDistance = pointerToPiece.length();
    const carryDistance = Math.max(
      pointerDistance,
      APP_CONFIG.interaction.grabCarryDistance,
    );
    if (pointerDistance > 1e-5) {
      pointerToPiece.multiplyScalar(carryDistance / pointerDistance);
    } else if (grabPoint?.isVector3) {
      pointerToPiece.subVectors(grabPoint, pointerPosition).normalize()
        .multiplyScalar(carryDistance);
    } else {
      pointerToPiece.set(0, 0, -carryDistance);
    }
    piece.grabMode = 'near';
    piece.grabDistance = carryDistance;
    const pointerQuaternion = new THREE.Quaternion();
    pointer.pointerObject.getWorldQuaternion(pointerQuaternion);
    piece.grabOffset.copy(pointerToPiece).applyQuaternion(pointerQuaternion.invert());
    piece.grabQuaternion.set(
      piece.body.quaternion.x,
      piece.body.quaternion.y,
      piece.body.quaternion.z,
      piece.body.quaternion.w,
    );
    piece.heldBy = pointer;
    piece.errorReported = false;
    piece.stabilityTime = 0;
    piece.lastHandVelocity.set(0, 0, 0);
    piece.lastHandAngularVelocity.set(0, 0, 0);
    piece.lastPointerQuaternion.copy(pointerQuaternion);
    piece.state = PIECE_STATES.HELD;
    setBodyKinematic(piece.body);
    pointer.setAttached(true);
    this.heldPieces.add(piece);
    this.audio?.grab();
    return true;
  }

  updateHeldPiece(piece, delta) {
    const pointer = piece.heldBy;
    if (!pointer?.pointerObject) {
      this.releaseGrab(piece);
      return;
    }

    const {
      pointerPosition,
      pointerQuaternion,
      previousPointerQuaternion,
      pointerDeltaQuaternion,
      rotationAxis,
      target,
      currentPosition,
      displacement,
      smoothedTarget,
      handVelocity,
    } = this.grabScratch;
    pointer.pointerObject.getWorldPosition(pointerPosition);
    pointer.pointerObject.getWorldQuaternion(pointerQuaternion);
    const safeDelta = Math.max(delta, 1 / 120);
    pointerDeltaQuaternion.copy(pointerQuaternion).multiply(
      previousPointerQuaternion.copy(piece.lastPointerQuaternion).invert(),
    );
    if (pointerDeltaQuaternion.w < 0) {
      pointerDeltaQuaternion.set(
        -pointerDeltaQuaternion.x,
        -pointerDeltaQuaternion.y,
        -pointerDeltaQuaternion.z,
        -pointerDeltaQuaternion.w,
      );
    }
    const rotationW = THREE.MathUtils.clamp(pointerDeltaQuaternion.w, -1, 1);
    const rotationAngle = 2 * Math.acos(rotationW);
    if (rotationAngle > 0.0001) {
      rotationAxis.set(
        pointerDeltaQuaternion.x,
        pointerDeltaQuaternion.y,
        pointerDeltaQuaternion.z,
      ).normalize();
      piece.lastHandAngularVelocity.copy(rotationAxis).multiplyScalar(rotationAngle / safeDelta);
    } else {
      piece.lastHandAngularVelocity.multiplyScalar(Math.exp(-safeDelta * 10));
    }
    piece.lastPointerQuaternion.copy(pointerQuaternion);
    target.copy(piece.grabOffset).applyQuaternion(pointerQuaternion).add(pointerPosition);
    const horizontalMargin = Math.max(piece.clearance + 0.025, 0.14);
    const halfWidth = APP_CONFIG.room.width / 2 - horizontalMargin;
    const halfDepth = APP_CONFIG.room.depth / 2 - horizontalMargin;
    target.x = THREE.MathUtils.clamp(target.x, -halfWidth, halfWidth);
    target.y = THREE.MathUtils.clamp(
      target.y,
      piece.clearance + 0.12,
      APP_CONFIG.room.height - piece.clearance - 0.08,
    );
    target.z = THREE.MathUtils.clamp(target.z, -halfDepth, halfDepth);

    // Al sacar una pieza de una mesa, mantenla apenas por encima del tablero
    // hasta que sus coordenadas horizontales estén fuera de la mesa. Así la
    // mano no tiene que luchar contra el guardia de colisión para llevarla al
    // contenedor vecino.
    const supportingTable = this.sceneData.tables?.find((table) => {
      const insideX = Math.abs(piece.body.position.x - table.x)
        <= table.width / 2 - piece.clearance * 0.25;
      const insideZ = Math.abs(piece.body.position.z - table.z)
        <= table.depth / 2 - piece.clearance * 0.25;
      return insideX && insideZ
        && piece.body.position.y >= table.topY + piece.shape.height / 2 - 0.04;
    });
    if (supportingTable) {
      const leavesTable = Math.abs(target.x - supportingTable.x)
        > supportingTable.width / 2 - piece.clearance * 0.25
        || Math.abs(target.z - supportingTable.z)
        > supportingTable.depth / 2 - piece.clearance * 0.25;
      if (leavesTable) {
        target.y = Math.max(
          target.y,
          supportingTable.topY + piece.shape.height / 2 + 0.04,
        );
      }
    }

    // Entra primero por encima del borde y baja después de quedar dentro del
    // hueco. Esto evita que el guardia de colisión detenga la pieza contra una
    // pared del contenedor cuando se intenta arrastrarla de lado.
    const targetBin = this.sceneData.bins?.find((bin) => {
      const insideX = Math.abs(target.x - bin.x)
        <= bin.innerWidth / 2 - piece.clearance * 0.25;
      const insideZ = Math.abs(target.z - bin.z)
        <= bin.innerDepth / 2 - piece.clearance * 0.25;
      return insideX && insideZ;
    });
    if (targetBin) {
      const alreadyInside = Math.abs(piece.body.position.x - targetBin.x)
        <= targetBin.innerWidth / 2 - piece.clearance * 0.25
        && Math.abs(piece.body.position.z - targetBin.z)
          <= targetBin.innerDepth / 2 - piece.clearance * 0.25;
      if (!alreadyInside) {
        target.y = Math.max(
          target.y,
          targetBin.topY + piece.shape.height / 2 + 0.04,
        );
      }
    }

    currentPosition.set(
      piece.body.position.x,
      piece.body.position.y,
      piece.body.position.z,
    );
    displacement.copy(target).sub(currentPosition);
    const maximumHandMove = APP_CONFIG.interaction.maxHandMove;
    if (displacement.length() > maximumHandMove) {
      target.copy(currentPosition).add(displacement.normalize().multiplyScalar(maximumHandMove));
    }
    smoothedTarget.copy(currentPosition).lerp(target, APP_CONFIG.interaction.grabSmoothing);
    const guardedTarget = this.sceneData.clampKinematicTarget?.(
      piece,
      currentPosition,
      smoothedTarget,
    ) ?? smoothedTarget;
    handVelocity.set(
      (guardedTarget.x - piece.body.position.x) / safeDelta,
      (guardedTarget.y - piece.body.position.y) / safeDelta,
      (guardedTarget.z - piece.body.position.z) / safeDelta,
    );
    const velocityLength = handVelocity.length();
    if (velocityLength > APP_CONFIG.interaction.maxGrabVelocity) {
      handVelocity.multiplyScalar(
        APP_CONFIG.interaction.maxGrabVelocity / velocityLength,
      );
    }
    piece.lastHandVelocity.copy(handVelocity);
    piece.body.velocity.setZero();
    piece.body.position.set(guardedTarget.x, guardedTarget.y, guardedTarget.z);
    piece.body.quaternion.set(
      piece.grabQuaternion.x,
      piece.grabQuaternion.y,
      piece.grabQuaternion.z,
      piece.grabQuaternion.w,
    );
    piece.body.aabbNeedsUpdate = true;
  }

  releaseGrab(piece) {
    if (!piece || piece.state !== PIECE_STATES.HELD) return;
    const pointer = piece.heldBy;
    if (pointer) pointer.setAttached(false);
    piece.heldBy = null;
    this.heldPieces.delete(piece);
    piece.grabMode = 'near';
    piece.grabDistance = 0;
    setBodyDynamic(piece.body, piece.shape.mass);

    const horizontalMargin = getShapeHorizontalExtent(piece.shape) + 0.025;
    const verticalMargin = piece.shape.height / 2 + 0.012;
    piece.body.position.x = THREE.MathUtils.clamp(
      piece.body.position.x,
      -APP_CONFIG.room.width / 2 + horizontalMargin,
      APP_CONFIG.room.width / 2 - horizontalMargin,
    );
    piece.body.position.y = THREE.MathUtils.clamp(
      piece.body.position.y,
      verticalMargin,
      APP_CONFIG.room.height - verticalMargin,
    );
    piece.body.position.z = THREE.MathUtils.clamp(
      piece.body.position.z,
      -APP_CONFIG.room.depth / 2 + horizontalMargin,
      APP_CONFIG.room.depth / 2 - horizontalMargin,
    );
    piece.body.aabbNeedsUpdate = true;

    piece.body.velocity.set(
      piece.lastHandVelocity.x,
      piece.lastHandVelocity.y,
      piece.lastHandVelocity.z,
    );
    const speed = piece.body.velocity.length();
    if (speed > APP_CONFIG.interaction.maxReleaseVelocity) {
      piece.body.velocity.scale(
        APP_CONFIG.interaction.maxReleaseVelocity / speed,
        piece.body.velocity,
      );
    }
    const angularVelocity = piece.lastHandAngularVelocity.clone();
    const angularSpeed = angularVelocity.length();
    if (angularSpeed > APP_CONFIG.interaction.maxReleaseAngularVelocity) {
      angularVelocity.multiplyScalar(
        APP_CONFIG.interaction.maxReleaseAngularVelocity / angularSpeed,
      );
    }
    piece.body.angularVelocity.set(
      angularVelocity.x,
      angularVelocity.y,
      angularVelocity.z,
    );
    piece.body.wakeUp();
    piece.attempt += 1;
    piece.errorReported = false;
    piece.stabilityTime = 0;
    piece.state = PIECE_STATES.FLIGHT;

    const releasedBin = this.findContainingBin(piece);
    piece.enteredBinId = releasedBin?.id ?? null;
    this.audio?.release();
  }

  releaseAll() {
    [...this.heldPieces].forEach((piece) => this.releaseGrab(piece));
  }

  getHoldingPiece(pointer) {
    return [...this.heldPieces].find((piece) => piece.heldBy === pointer) ?? null;
  }

  beforePhysics(delta) {
    this.sceneData.pieces.forEach((piece) => {
      piece.lastPosition.set(piece.body.position.x, piece.body.position.y, piece.body.position.z);
      if (piece.state === PIECE_STATES.HELD) this.updateHeldPiece(piece, delta);
    });
  }

  afterPhysics(simulatedSeconds) {
    this.sceneData.pieces.forEach((piece) => {
      this.sceneData.resolvePiecePenetration?.(piece);
      this.recoverInvalidPiece(piece);
    });
    updateVisualTransforms(this.sceneData.pieces);
    if (this.phase === 'running') {
      this.sceneData.pieces.forEach((piece) => this.updatePieceState(piece, simulatedSeconds));
    }
    this.refreshHud();
  }

  recoverInvalidPiece(piece) {
    if (
      piece.state === PIECE_STATES.CLASSIFIED
      || piece.state === PIECE_STATES.HELD
      || piece.state === PIECE_STATES.PENDING
    ) return;
    const values = [
      piece.body.position.x,
      piece.body.position.y,
      piece.body.position.z,
      piece.body.velocity.x,
      piece.body.velocity.y,
      piece.body.velocity.z,
    ];
    const invalid = values.some((value) => !Number.isFinite(value));
    const outside = Math.abs(piece.body.position.x) > APP_CONFIG.room.width / 2 + 0.4
      || Math.abs(piece.body.position.z) > APP_CONFIG.room.depth / 2 + 0.4
      || piece.body.position.y < -0.45;
    if (!invalid && !outside) return;
    this.sceneData.recoverPiece?.(piece);
    this.message('Una pieza salió del área y volvió a su mesa.', 'warning');
  }

  updatePieceState(piece, delta) {
    if (
      piece.state === PIECE_STATES.HELD
      || piece.state === PIECE_STATES.CLASSIFIED
      || piece.state === PIECE_STATES.PENDING
    ) return;

    const containingBin = this.findContainingBin(piece);
    if (containingBin && containingBin.id !== piece.enteredBinId) {
      piece.enteredBinId = containingBin.id;
      piece.stabilityTime = 0;
      piece.state = PIECE_STATES.FLIGHT;
    }

    if (containingBin && piece.enteredBinId === containingBin.id) {
      const linearSpeed = piece.body.velocity.length();
      const angularSpeed = piece.body.angularVelocity.length();
      const isStable = linearSpeed <= APP_CONFIG.physics.stableLinearSpeed
        && angularSpeed <= APP_CONFIG.physics.stableAngularSpeed;
      if (!isStable) {
        piece.state = PIECE_STATES.FLIGHT;
        piece.stabilityTime = 0;
        return;
      }

      if (piece.state !== PIECE_STATES.STABILIZING) {
        piece.state = PIECE_STATES.STABILIZING;
        piece.stabilityTime = 0;
      }

      // La confirmación depende de permanecer dentro del bote, no de que la
      // pieza deje de girar por completo. La física sigue activa mientras tanto.
      piece.stabilityTime += delta;
      const confirmationTime = APP_CONFIG.physics.containmentConfirmSeconds
        ?? APP_CONFIG.physics.stabilitySeconds;
      if (piece.stabilityTime >= confirmationTime) {
        this.requestClassification(piece, containingBin);
      }
      return;
    }

    piece.enteredBinId = null;
    if (piece.state === PIECE_STATES.STABILIZING || piece.state === PIECE_STATES.ERROR) {
      piece.state = PIECE_STATES.FLIGHT;
      piece.stabilityTime = 0;
    }

    const onFloor = piece.body.position.y <= piece.clearance + 0.015
      && piece.body.velocity.length() <= 0.24;
    if (onFloor) {
      const notifyFloor = performance.now() - this.lastFloorMessageAt > 1200;
      this.sceneData.recoverPiece?.(piece);
      if (notifyFloor) {
        this.lastFloorMessageAt = performance.now();
        this.message('Una pieza cayó al piso y volvió a su mesa.', 'warning');
      }
    }
  }

  findContainingBin(piece) {
    piece.body.updateAABB();
    return this.sceneData.bins.find((bin) => {
      const tolerance = 0.02;
      const { lowerBound } = piece.body.aabb;
      // El centro debe quedar dentro del hueco, pero no exigimos que toda la
      // figura quede por debajo del borde: las piezas pueden apilarse y
      // sobresalir sin perder el reconocimiento.
      const openingMargin = 0.04;
      const insideX = Math.abs(piece.body.position.x - bin.x)
        <= bin.innerWidth / 2 - openingMargin;
      const insideZ = Math.abs(piece.body.position.z - bin.z)
        <= bin.innerDepth / 2 - openingMargin;
      const insideBase = lowerBound.y >= bin.baseY - tolerance;
      const upperEntryAllowance = Math.max(0.32, piece.shape.height * 1.25);
      const insideHeight = lowerBound.y <= bin.topY + upperEntryAllowance;
      return insideX && insideZ && insideBase && insideHeight;
    }) ?? null;
  }

  requestClassification(piece, bin) {
    if (
      !piece
      || !bin
      || (this.officialSummary && this.officialSummary.estado !== OFFICIAL_STATES.EN_CURSO)
      || piece.state === PIECE_STATES.CLASSIFIED
      || piece.state === PIECE_STATES.PENDING
      || piece.pendingClassification
    ) return;

    let claveEvento;
    try {
      claveEvento = this.createEventKey();
    } catch (error) {
      this.classificationFailed(piece, null, error);
      return;
    }

    const event = {
      codigo: piece.codigo,
      id_contenedor: Number(bin.id),
      clave_evento: claveEvento,
    };
    piece.pendingClassification = { event, binId: bin.id };
    piece.classificationError = null;
    piece.state = PIECE_STATES.PENDING;
    piece.stabilityTime = 0;
    this.message(`Clasificacion pendiente: ${piece.codigo}.`, 'warning');

    const request = Promise.resolve()
      .then(() => this.onClassificationRequested?.({ piece, bin, event }))
      .then(
        (response) => this.confirmClassification(piece, bin, event, response),
        (error) => this.classificationFailed(piece, event, error),
      );
    piece.classificationPromise = request;
  }

  classificationFailed(piece, event, error) {
    const pending = piece?.pendingClassification;
    if (event && (!pending || pending.event.clave_evento !== event.clave_evento)) return;
    if (pending) piece.classificationError = {
      kind: error?.kind ?? 'classification-failed',
      recoverable: Boolean(error?.recoverable),
    };
    if (piece) piece.classificationPromise = null;
    this.message(
      `Clasificacion pendiente para ${piece?.codigo ?? 'la pieza'}. No se generara otra solicitud automaticamente.`,
      'warning',
    );
  }

  confirmClassification(piece, bin, event, response) {
    const pending = piece?.pendingClassification;
    if (!pending || pending.event.clave_evento !== event.clave_evento) return;

    const isCorrect = parseServerCorrectness(response);
    if (isCorrect === null) {
      this.classificationFailed(
        piece,
        event,
        new Error('La respuesta de clasificacion no contiene es_correcto valido.'),
      );
      return;
    }

    piece.pendingClassification = null;
    piece.classificationPromise = null;
    piece.classificationError = null;
    piece.lastClassification = {
      codigo: event.codigo,
      id_contenedor: event.id_contenedor,
      clave_evento: event.clave_evento,
      es_correcto: isCorrect ? 1 : 0,
    };

    if (isCorrect) this.classify(piece, bin, response);
    else this.confirmError(piece, bin, response);
  }

  classify(piece, bin, serverResponse = null) {
    if (this.officialSummary && this.officialSummary.estado !== OFFICIAL_STATES.EN_CURSO) return;
    if (parseServerCorrectness(serverResponse) !== true) {
      this.requestClassification(piece, bin);
      return;
    }
    piece.state = PIECE_STATES.CLASSIFIED;
    piece.assignedBinId = bin.id;
    setBodyDynamic(piece.body, piece.shape.mass);
    this.metrics.correct += 1;
    this.metrics.attempts += 1;
    this.metrics.categoryCounts[piece.categoryId] += 1;
    if (this.metrics.categoryCounts[piece.categoryId] === 5) {
      this.metrics.binTimes[bin.id] = this.getElapsedSeconds();
    }
    this.audio?.correct();
    this.message(`Acierto: ${piece.shape.singular} en ${piece.shape.label.toLowerCase()}.`, 'success');
    this.refreshHud(true);
    if (this.metrics.correct === 20) {
      this.message('20/20 aciertos confirmados por el servidor. El cierre remoto queda pendiente.', 'success');
    }
  }

  confirmError(piece, bin, serverResponse = null) {
    if (this.officialSummary && this.officialSummary.estado !== OFFICIAL_STATES.EN_CURSO) return;
    if (parseServerCorrectness(serverResponse) !== false) {
      this.requestClassification(piece, bin);
      return;
    }
    if (piece.errorReported) return;
    piece.errorReported = true;
    piece.state = PIECE_STATES.ERROR;
    this.metrics.errors += 1;
    this.metrics.attempts += 1;
    this.audio?.error();
    this.message(`Error: ${piece.shape.singular} no corresponde a este bote. Volvió a su mesa.`, 'error');
    this.sceneData.recoverPiece?.(piece, { state: PIECE_STATES.RECOVERABLE });
    this.refreshHud(true);
  }

  getElapsedSeconds() {
    if (this.officialSummary) {
      return Math.max(0, Math.round(this.getOfficialElapsedMilliseconds() / 100) / 10);
    }
    if (!this.startedAt) return 0;
    const end = this.finishedAt ?? (this.phase === 'paused' ? this.pauseStartedAt : performance.now());
    const elapsed = end - this.startedAt - this.pausedDuration;
    return Math.max(0, Math.round(elapsed / 100) / 10);
  }

  getAccuracy() {
    if (this.metrics.attempts === 0) return 0;
    return Math.round((this.metrics.correct / this.metrics.attempts) * 1000) / 10;
  }

  clearOfficialScore() {
    this.officialAttemptId = null;
    this.officialDashboard = null;
    this.officialSummary = null;
    this.officialContainers = [];
    this.officialRevision = -1;
    this.officialTimer = null;
    this.connection = 'sin-intento';
  }

  setConnectionState(connection) {
    this.connection = connection;
    this.refreshHud(true);
  }

  setQueueState(snapshot = {}) {
    this.queueStatus = {
      pendientes: Number.isInteger(Number(snapshot.pendientes))
        ? Math.max(0, Number(snapshot.pendientes))
        : 0,
      enviando: Number.isInteger(Number(snapshot.enviando))
        ? Math.max(0, Number(snapshot.enviando))
        : 0,
      solicitudEnVuelo: Boolean(snapshot.solicitudEnVuelo),
      reintentoProgramado: Boolean(snapshot.reintentoProgramado),
      watchdogActivo: Boolean(snapshot.watchdogActivo),
      estadoRecuperacion: typeof snapshot.estadoRecuperacion === 'string'
        ? snapshot.estadoRecuperacion
        : 'sin-pendientes',
    };
    this.refreshHud(true);
  }

  applyOfficialDashboard(dashboard, {
    attemptId = null,
    revision = 0,
    connection = this.connection,
  } = {}) {
    const summary = dashboard?.resumen;
    if (!summary || typeof summary !== 'object') return false;

    const dashboardAttemptId = Number(summary.id_intento ?? attemptId);
    if (!Number.isInteger(dashboardAttemptId) || dashboardAttemptId < 1) return false;
    if (attemptId !== null && Number(attemptId) !== dashboardAttemptId) return false;
    if (
      this.officialAttemptId !== null
      && this.officialAttemptId !== dashboardAttemptId
    ) return false;
    if (Number(revision) < this.officialRevision) return false;

    const containers = Array.isArray(dashboard.contenedores)
      ? dashboard.contenedores.map((container) => ({ ...container }))
      : [];
    const elapsedMs = numericValue(
      summary.tiempo_transcurrido_ms,
      (() => {
        const start = officialDateMs(summary.fecha_hora_inicio);
        const end = officialDateMs(summary.fecha_hora_fin);
        return start !== null && end !== null ? Math.max(0, end - start) : 0;
      })(),
    );

    this.officialAttemptId = dashboardAttemptId;
    this.officialDashboard = {
      resumen: { ...summary },
      contenedores: containers,
    };
    this.officialSummary = { ...summary };
    this.officialContainers = containers;
    this.officialRevision = Number(revision);
    this.connection = connection;
    this.officialTimer = {
      elapsedMs: Math.max(0, elapsedMs),
      syncedAt: performance.now(),
      startMs: officialDateMs(summary.fecha_hora_inicio),
      endMs: officialDateMs(summary.fecha_hora_fin),
      terminal: summary.estado !== OFFICIAL_STATES.EN_CURSO,
    };

    if (summary.estado === OFFICIAL_STATES.FINALIZADO) {
      this.phase = 'finished';
      setActionButtonLabel(this.sceneData.startButton, 'COMPLETADA', COLORS.success);
      setActionButtonVisibility(this.sceneData.startButton, false);
      this.releaseAll();
    } else if (summary.estado === OFFICIAL_STATES.CANCELADO) {
      this.phase = 'cancelled';
      this.releaseAll();
    }

    this.refreshHud(true);
    return true;
  }

  getOfficialElapsedMilliseconds() {
    if (!this.officialTimer) return 0;
    if (this.officialTimer.terminal) return this.officialTimer.elapsedMs;
    return this.officialTimer.elapsedMs + Math.max(0, performance.now() - this.officialTimer.syncedAt);
  }

  getOfficialMetrics() {
    if (!this.officialSummary) return null;
    const categoryCounts = Object.fromEntries(
      SHAPE_DEFINITIONS.map((shape) => [shape.id, 0]),
    );
    const binTimes = Object.fromEntries(
      [1, 2, 3, 4].map((id) => [id, null]),
    );
    this.officialContainers.forEach((container) => {
      const containerId = Number(container.id_contenedor);
      const category = CONTAINER_CATEGORIES[containerId];
      if (!category) return;
      categoryCounts[category] = numericValue(container.aciertos);
      const completionMs = Number(container.tiempo_finalizacion_ms);
      if (Number.isFinite(completionMs)) {
        binTimes[containerId] = Math.max(0, Math.round(completionMs / 100) / 10);
      }
    });
    const correct = numericValue(this.officialSummary.aciertos);
    const errors = numericValue(this.officialSummary.errores);
    const precision = this.officialSummary.precision_pct === null
      ? 0
      : numericValue(this.officialSummary.precision_pct);
    return {
      correct,
      errors,
      attempts: correct + errors,
      progress: numericValue(this.officialSummary.progreso),
      accuracy: precision,
      categoryCounts,
      binTimes,
      officialState: this.officialSummary.estado ?? null,
    };
  }

  getSnapshot() {
    const official = this.getOfficialMetrics();
    const correct = official?.correct ?? this.metrics.correct;
    const errors = official?.errors ?? this.metrics.errors;
    const attempts = official?.attempts ?? this.metrics.attempts;
    return {
      phase: this.phase,
      phaseLabel: PHASE_LABELS[this.phase],
      correct,
      errors,
      attempts,
      accuracy: official?.accuracy ?? this.getAccuracy(),
      progress: official?.progress ?? Math.round((correct / 20) * 1000) / 10,
      elapsed: this.getElapsedSeconds(),
      pending: this.queueStatus?.pendientes ?? this.sceneData.pieces.filter(
        (piece) => piece.state === PIECE_STATES.PENDING,
      ).length,
      categoryCounts: official?.categoryCounts ?? { ...this.metrics.categoryCounts },
      binTimes: official
        ? this.sceneData.bins.map((bin) => official.binTimes[bin.id] ?? null)
        : this.sceneData.bins.map((bin) => this.metrics.binTimes[bin.id]),
      officialState: official?.officialState ?? null,
      connection: this.connection,
      officialAttemptId: this.officialAttemptId,
      queueState: this.queueStatus?.estadoRecuperacion ?? 'sin-pendientes',
      queueInFlight: this.queueStatus?.solicitudEnVuelo ?? false,
      watchdogActive: this.queueStatus?.watchdogActivo ?? false,
    };
  }

  refreshHud(force = false) {
    const now = performance.now();
    if (!force && now - this.lastHudUpdate < 100) return;
    this.lastHudUpdate = now;
    const snapshot = this.getSnapshot();
    this.sceneData.scorePanel.update(snapshot);
    this.onUpdate(snapshot);
  }

  message(text, type = 'info') {
    this.sceneData.notification?.show(text, type);
    this.onMessage({ text, type });
  }
}
