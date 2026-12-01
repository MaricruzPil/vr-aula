import * as THREE from 'three';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { XRControllerModelFactory } from 'three/addons/webxr/XRControllerModelFactory.js';
import { OculusHandModel } from 'three/addons/webxr/OculusHandModel.js';
import { OculusHandPointerModel } from 'three/addons/webxr/OculusHandPointerModel.js';
import { APP_CONFIG } from './config.js';
import { createPhysicsWorld, stepWorld } from './physics.js';
import { createLabScene, loadSalonAsset } from './scene.js';
import { ClassificationGame } from './game.js';
import { InteractionInput } from './input.js';
import { AudioFeedback } from './audio.js';
import IntentManager, { INTENTO_ESTADOS } from './intentos.js';
import { VrSceneIntegration } from './integracion-vr.js';
import VrPageLifecycleGuard from './vr-lifecycle.js';

const dom = {
  canvasShell: document.querySelector('#canvas-shell'),
  vrEntry: document.querySelector('#vr-entry'),
  xrSupport: document.querySelector('#xr-support'),
  sessionStatus: document.querySelector('#session-status'),
  liveMessage: document.querySelector('#live-message'),
  previewStatus: document.querySelector('#preview-status'),
  previewStart: document.querySelector('#preview-start'),
  previewReset: document.querySelector('#preview-reset'),
  openPreview: document.querySelector('#open-preview'),
  roomMeasurements: document.querySelector('#room-measurements'),
  metricCorrect: document.querySelector('#metric-correct'),
  metricAttempts: document.querySelector('#metric-attempts'),
  metricErrors: document.querySelector('#metric-errors'),
  metricAccuracy: document.querySelector('#metric-accuracy'),
  metricTime: document.querySelector('#metric-time'),
  finalSummary: document.querySelector('#final-summary'),
};

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.7));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
renderer.domElement.setAttribute('aria-label', 'Previsualización del laboratorio 3.2 dentro del salón');
dom.canvasShell.appendChild(renderer.domElement);

const audio = new AudioFeedback();
let physics = null;
let game = null;
let input = null;
let vrIntegration = null;
let pageLifecycleGuard = null;
let vrButtonObserver = null;
const intentManager = new IntentManager();
let previousTime = performance.now();
let accumulator = 0;
const performanceDiagnostics = {
  enabled: new URLSearchParams(window.location.search).get('diagnostics') === '1',
  frameCount: 0,
  frameTimeMs: 0,
  physicsTimeMs: 0,
  reportStartedAt: performance.now(),

  record(frameTimeMs, physicsTimeMs) {
    if (!this.enabled) return;
    this.frameCount += 1;
    this.frameTimeMs += frameTimeMs;
    this.physicsTimeMs += physicsTimeMs;
    const now = performance.now();
    const elapsed = now - this.reportStartedAt;
    if (elapsed < 1000) return;

    const info = renderer.info;
    console.info('[VR diagnostics]', {
      fpsApprox: Math.round((this.frameCount * 1000 / elapsed) * 10) / 10,
      averageFrameMs: Math.round((this.frameTimeMs / this.frameCount) * 100) / 100,
      averagePhysicsMs: Math.round((this.physicsTimeMs / this.frameCount) * 100) / 100,
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      pendingEvents: game?.getSnapshot?.().pending ?? 0,
    });
    this.frameCount = 0;
    this.frameTimeMs = 0;
    this.physicsTimeMs = 0;
    this.reportStartedAt = now;
  },
};

function displaySnapshot(snapshot) {
  dom.metricCorrect.textContent = `${snapshot.correct}/20`;
  dom.metricAttempts.textContent = snapshot.attempts;
  dom.metricErrors.textContent = snapshot.errors;
  dom.metricAccuracy.textContent = `${snapshot.accuracy}%`;
  dom.metricTime.textContent = `${snapshot.elapsed}s`;
  dom.previewStatus.textContent = `Estado: ${snapshot.officialState ?? snapshot.phaseLabel}. ${snapshot.correct}/20 piezas validadas · progreso ${snapshot.progress}% · ${snapshot.pending} pendientes.`;
  if (snapshot.phase === 'finished' && snapshot.officialState === 'FINALIZADO') {
    dom.finalSummary.hidden = false;
    dom.finalSummary.textContent = `Resultado final: ${snapshot.correct}/20 · ${snapshot.elapsed}s · ${snapshot.accuracy}% de precisión · ${snapshot.errors} errores.`;
  } else {
    dom.finalSummary.hidden = true;
  }
}

function displayMessage({ text, type }) {
  dom.liveMessage.textContent = text;
  dom.liveMessage.dataset.type = type;
}

function displayQueueState(snapshot) {
  if (snapshot.conexion === 'sin-conexion') {
    displayMessage({
      text: `Sin conexion. Eventos de clasificacion pendientes: ${snapshot.pendientes}.`,
      type: 'warning',
    });
    return;
  }
  if (snapshot.pendientes > 0) {
    const status = snapshot.estadoRecuperacion === 'recuperando'
      ? 'Sincronizando automaticamente'
      : snapshot.estadoRecuperacion === 'requiere-intervencion'
        ? 'Requiere intervencion'
        : snapshot.enviando > 0 ? 'Enviando' : 'Clasificacion pendiente';
    displayMessage({
      text: `${status}. Eventos pendientes: ${snapshot.pendientes}.`,
      type: snapshot.estadoRecuperacion === 'recuperando' || snapshot.enviando > 0
        ? 'info'
        : 'warning',
    });
  }
}

function requestReset() {
  const pending = vrIntegration?.getQueueSnapshot().pendientes ?? 0;
  const discardPending = pending > 0
    && typeof globalThis.confirm === 'function'
    && globalThis.confirm(
      `Hay ${pending} clasificacion(es) pendiente(s). ¿Deseas descartarlas y cancelar el intento remoto?`,
    );
  return Promise.resolve(vrIntegration?.reset({ discardPending }))
    .catch((error) => {
      displayMessage({
        text: error?.message ?? 'No se pudo reiniciar la partida.',
        type: 'warning',
      });
      return null;
    });
}

function displayIntentState(snapshot) {
  const labels = {
    [INTENTO_ESTADOS.INICIANDO]: 'Conectando con AWS...',
    [INTENTO_ESTADOS.EN_CURSO]: `Partida activa - intento ${snapshot.idIntento}.`,
    [INTENTO_ESTADOS.CANCELANDO]: 'Cancelando el intento remoto...',
    [INTENTO_ESTADOS.FINALIZANDO]: 'Finalizacion remota en curso...',
    [INTENTO_ESTADOS.CANCELADO]: 'Intento remoto cancelado.',
    [INTENTO_ESTADOS.FINALIZADO]: 'Intento remoto finalizado.',
    [INTENTO_ESTADOS.RESULTADO_INCIERTO]: 'Resultado incierto: revisa la conexion antes de continuar.',
    [INTENTO_ESTADOS.ERROR]: 'Error de conexion con AWS.',
  };
  if (labels[snapshot.estadoLocal]) dom.sessionStatus.textContent = labels[snapshot.estadoLocal];
}

function updateVrButtonLabel(button) {
  const text = button.textContent.trim();
  if (text.includes('ENTER VR')) button.textContent = 'Entrar en VR';
  if (text.includes('EXIT VR')) button.textContent = 'Salir de VR';
  if (text.includes('VR NOT SUPPORTED')) button.textContent = 'VR no compatible';
  if (text.includes('VR NEEDS HTTPS')) button.textContent = 'VR necesita HTTPS';
}

async function checkImmersiveVrSupport() {
  if (!navigator.xr) {
    dom.xrSupport.textContent = 'WebXR no está disponible en este navegador. La vista previa de escritorio sí funciona.';
    return;
  }
  try {
    const supported = await navigator.xr.isSessionSupported('immersive-vr');
    dom.xrSupport.textContent = supported
      ? 'Immersive VR está disponible. Hand Tracking se solicitará al entrar en el visor.'
      : 'Este navegador no confirma Immersive VR. Usa un visor compatible y HTTPS para la prueba real.';
  } catch (error) {
    dom.xrSupport.textContent = 'No se pudo consultar WebXR en tiempo de ejecución; la vista previa permanece disponible.';
    console.warn('WebXR support check failed', error);
  }
}

async function boot() {
  dom.sessionStatus.textContent = 'Cargando el salón y sus medidas reales…';
  dom.liveMessage.textContent = 'Preparando escenario…';

  const salon = await loadSalonAsset();
  const { width, depth, height } = APP_CONFIG.room;
  // Vista de escritorio equivalente al punto de observación del emulador:
  // usuario centrado en el salón, mirando hacia el pizarrón y el panel.
  camera.position.set(0, Math.min(1.55, height * 0.54), 0.05);
  camera.lookAt(0, Math.min(1.45, height * 0.48), Math.min(depth * 0.48, 4.1));

  physics = createPhysicsWorld();
  const sceneData = createLabScene({
    scene,
    world: physics.world,
    materials: physics.materials,
    salon,
  });
  game = new ClassificationGame({
    sceneData,
    audio,
    onUpdate: displaySnapshot,
    onMessage: displayMessage,
    onStartRequested: () => vrIntegration?.start(),
    onResetRequested: requestReset,
    onRetryRequested: () => vrIntegration?.recoverPendingClassifications(),
    onClassificationRequested: (context) => vrIntegration?.registerClassification(context),
  });
  vrIntegration = new VrSceneIntegration({
    manager: intentManager,
    game,
    onMessage: displayMessage,
    onIntentState: displayIntentState,
    onQueueState: displayQueueState,
  });
  pageLifecycleGuard = new VrPageLifecycleGuard({ integration: vrIntegration });
  // Register after the lifecycle guard so the keepalive cancellation gets a
  // chance to start before renderer teardown on a real page exit.
  window.addEventListener('pagehide', cleanupRendererAfterPageExit);

  const handPointers = [];
  const controllerModelFactory = new XRControllerModelFactory();
  for (let index = 0; index < 2; index += 1) {
    const controller = renderer.xr.getController(index);
    scene.add(controller);
    const grip = renderer.xr.getControllerGrip(index);
    grip.add(controllerModelFactory.createControllerModel(grip));
    scene.add(grip);

    const hand = renderer.xr.getHand(index);
    hand.add(new OculusHandModel(hand));
    const pointer = new OculusHandPointerModel(hand, controller);
    hand.add(pointer);
    scene.add(hand);
    handPointers.push(pointer);
  }

  input = new InteractionInput({
    camera,
    renderer,
    sceneData,
    game,
    handPointers,
  });

  const sessionInit = {
    requiredFeatures: ['local-floor'],
    optionalFeatures: ['hand-tracking'],
  };
  const vrButton = VRButton.createButton(renderer, sessionInit);
  vrButton.classList.add('vr-entry-button');
  dom.vrEntry.replaceChildren(vrButton);
  updateVrButtonLabel(vrButton);
  vrButtonObserver = new MutationObserver(() => updateVrButtonLabel(vrButton));
  vrButtonObserver.observe(vrButton, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  renderer.xr.addEventListener('sessionstart', () => {
    const session = renderer.xr.getSession();
    const enabledFeatures = session?.enabledFeatures ?? [];
    const handFeatureRequested = enabledFeatures.includes('hand-tracking');
    dom.sessionStatus.textContent = handFeatureRequested
      ? 'Sesión VR activa dentro del salón. Seguimiento de manos solicitado.'
      : 'Sesión VR activa. El visor no confirmó hand-tracking en esta sesión.';
  });

  renderer.xr.addEventListener('sessionend', () => {
    input.releaseAll();
    displayMessage({
      text: 'Sesion VR cerrada. El intento remoto permanece activo y el tiempo del servidor continua.',
      type: 'warning',
    });
    dom.sessionStatus.textContent = 'Sesion VR cerrada. El intento remoto permanece activo.';
  });

  dom.previewStart.addEventListener('click', () => {
    audio.ensureContext();
    game.handleAction('start');
  });
  dom.previewReset.addEventListener('click', requestReset);
  dom.sessionStatus.textContent = `Salón cargado · ${width.toFixed(2)} × ${depth.toFixed(2)} × ${height.toFixed(2)} m`;
  dom.roomMeasurements.textContent = `Entorno real · ${width.toFixed(2)} m ancho · ${depth.toFixed(2)} m fondo · ${height.toFixed(2)} m alto`;
  dom.liveMessage.textContent = 'Escenario listo. Pulsa COMENZAR dentro del laboratorio.';
  await checkImmersiveVrSupport();
  resize();
  previousTime = performance.now();
  renderer.setAnimationLoop(animate);
}

dom.openPreview.addEventListener('click', () => {
  dom.canvasShell.closest('section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && game && !renderer.xr.isPresenting) {
    input?.releaseAll();
    displayMessage({
      text: 'La pestana quedo oculta. El intento remoto continua y el tiempo del servidor no se pausa.',
      type: 'warning',
    });
  }
});

function resize() {
  if (renderer.xr.isPresenting) return;
  const width = Math.max(320, dom.canvasShell.clientWidth);
  const height = Math.max(360, dom.canvasShell.clientHeight || 560);
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

function cleanupRendererAfterPageExit(event) {
  // pagehide with persisted=true means bfcache: keep the renderer and the
  // integration alive so the session can be restored safely.
  if (event?.persisted) return;
  renderer.setAnimationLoop(null);
  vrButtonObserver?.disconnect();
  input?.dispose();
  renderer.dispose();
}

function animate(time) {
  if (!physics || !game || !input) return;
  const frameStartedAt = performanceDiagnostics.enabled ? performance.now() : 0;
  const frameDelta = Math.min((time - previousTime) / 1000, APP_CONFIG.physics.maxFrameDelta);
  previousTime = time;
  input.update();
  game.beforePhysics(frameDelta);
  const physicsStartedAt = performanceDiagnostics.enabled ? performance.now() : 0;
  const result = stepWorld(physics.world, accumulator, frameDelta);
  accumulator = result.accumulator;
  game.afterPhysics(result.steps * APP_CONFIG.physics.fixedStep);
  renderer.render(scene, camera);
  if (performanceDiagnostics.enabled) {
    performanceDiagnostics.record(
      performance.now() - frameStartedAt,
      performance.now() - physicsStartedAt,
    );
  }
}

boot().catch((error) => {
  console.error('No se pudo cargar el salón', error);
  dom.sessionStatus.textContent = 'No se pudo cargar salon.glb.';
  dom.liveMessage.dataset.type = 'error';
  dom.liveMessage.textContent = 'Revisa que assets/salon.glb esté publicado junto al proyecto.';
  dom.xrSupport.textContent = 'La escena no está disponible hasta corregir la carga del modelo.';
});
