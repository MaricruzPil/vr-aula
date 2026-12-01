export const REST_PROXY_BASE_URL = 'https://vr-proxy-peach.vercel.app/api';
export const MONITOR_WEBSOCKET_URL = 'wss://vr-interaccion-virtual.duckdns.org/ws/monitor';

export function resolveApiBaseUrl() {
  return REST_PROXY_BASE_URL;
}
export const APP_CONFIG = {
  title: '3.2 Interacción virtual',
  author: 'Maricruz Pineda Lara',
  threeVersion: '0.160.0',
  cannonVersion: '0.20.0',
  api: {
    baseUrl: resolveApiBaseUrl(),
    timeoutMs: 10000,
  },
  websocket: {
    url: MONITOR_WEBSOCKET_URL,
    heartbeatTimeoutMs: 70000,
    reconnectBaseMs: 1000,
    reconnectMaxMs: 30000,
    reconnectJitter: 0.2,
  },
  room: { width: 7.4, depth: 5.8, height: 3.0 },
  salon: {
    modelUrl: 'assets/salon.glb',
    minimumWidth: 5.8,
    minimumDepth: 4.8,
    minimumHeight: 2.6,
  },
  // Mesa escolar compacta aproximada: 1.20 m x 0.70 m, altura 0.75 m.
  table: { width: 1.20, depth: 0.70, topY: 0.75, thickness: 0.08 },
  bin: { width: 0.68, depth: 0.64, height: 0.40, wall: 0.055, base: 0.055 },
  interaction: {
    grabSmoothing: 1,
    maxHandMove: 2,
    maxGrabVelocity: 12,
    grabCarryDistance: 0.52,
    maxReleaseVelocity: 3.4,
    maxReleaseAngularVelocity: 6.5,
    remoteGrabDistance: 0.72,
    nearGrabDistance: 0.36,
  },
  physics: {
    gravity: -9.81,
    fixedStep: 1 / 60,
    maxFrameDelta: 0.1,
    maxSubSteps: 8,
    solverIterations: 16,
    stabilitySeconds: 0.55,
    containmentConfirmSeconds: 0.3,
    stableLinearSpeed: 0.11,
    stableAngularSpeed: 0.24,
  },
};

export const COLORS = {
  ink: 0x07151d,
  deep: 0x0b2430,
  panel: 0x102f3c,
  grid: 0x2e5964,
  white: 0xeaf5ef,
  muted: 0xa3c5c2,
  mint: 0x54e0c1,
  coral: 0xff7962,
  yellow: 0xf4c866,
  blue: 0x6da8ff,
  violet: 0xb68cff,
  success: 0x6ce6a5,
  danger: 0xff647c,
};

export const SHAPE_DEFINITIONS = [
  {
    id: 'esfera',
    codePrefix: 'ESF',
    label: 'Esferas',
    singular: 'Esfera',
    color: COLORS.mint,
    emissive: 0x123e38,
    kind: 'sphere',
    radius: 0.10,
    height: 0.20,
    mass: 0.72,
  },
  {
    id: 'cubo',
    codePrefix: 'CUB',
    label: 'Cubos',
    singular: 'Cubo',
    color: COLORS.coral,
    emissive: 0x4a1711,
    kind: 'box',
    size: 0.18,
    radius: 0.16,
    height: 0.18,
    mass: 1.0,
  },
  {
    id: 'piramide',
    codePrefix: 'PIR',
    label: 'Pirámides',
    singular: 'Pirámide',
    color: COLORS.yellow,
    emissive: 0x49370c,
    kind: 'pyramid',
    radius: 0.13,
    height: 0.21,
    mass: 0.88,
  },
  {
    id: 'prisma',
    codePrefix: 'HEX',
    label: 'Prismas',
    singular: 'Prisma',
    color: COLORS.blue,
    emissive: 0x122c58,
    kind: 'hex-prism',
    radius: 0.11,
    height: 0.20,
    mass: 0.92,
  },
];

export function applySalonMeasurements(size) {
  if (!size) return APP_CONFIG.room;
  const usableMeasurement = (value, fallback) => (
    Number.isFinite(value) && value > 0.5 ? value : fallback
  );
  APP_CONFIG.room.width = usableMeasurement(size.x, APP_CONFIG.salon.minimumWidth);
  APP_CONFIG.room.depth = usableMeasurement(size.z, APP_CONFIG.salon.minimumDepth);
  APP_CONFIG.room.height = usableMeasurement(size.y, APP_CONFIG.salon.minimumHeight);
  return APP_CONFIG.room;
}

export function getStageLayout() {
  const tableX = Math.min(1.92, Math.max(1.48, APP_CONFIG.room.width * 0.26));
  const tableZ = Math.min(1.42, Math.max(1.08, APP_CONFIG.room.depth * 0.23));
  const binZ = -Math.min(2.35, Math.max(1.72, APP_CONFIG.room.depth / 2 - 0.58));

  return {
    tables: [
      { id: 'mesa-norte-oeste', x: -tableX, z: -tableZ, label: 'MESA A' },
      { id: 'mesa-norte-este', x: tableX, z: -tableZ, label: 'MESA B' },
      { id: 'mesa-sur-oeste', x: -tableX, z: tableZ, label: 'MESA C' },
      { id: 'mesa-sur-este', x: tableX, z: tableZ, label: 'MESA D' },
    ],
    bins: [
      { id: 1, label: 'bote-esfera', x: -0.52, z: binZ, categoryId: 'esfera' },
      { id: 2, label: 'bote-cubo', x: 0.52, z: binZ, categoryId: 'cubo' },
      { id: 3, label: 'bote-piramide', x: -0.52, z: Math.min(2.28, APP_CONFIG.room.depth / 2 - 0.58), categoryId: 'piramide' },
      { id: 4, label: 'bote-prisma', x: 0.52, z: Math.min(2.28, APP_CONFIG.room.depth / 2 - 0.58), categoryId: 'prisma' },
    ],
  };
}

export const PIECE_STATES = Object.freeze({
  AVAILABLE: 'disponible',
  HELD: 'sujeto',
  FLIGHT: 'liberado/en vuelo',
  STABILIZING: 'estabilizándose',
  PENDING: 'pendiente-confirmacion',
  CLASSIFIED: 'clasificado',
  ERROR: 'clasificacion-incorrecta-confirmada',
  INCORRECT_CONFIRMED: 'clasificacion-incorrecta-confirmada',
  RECOVERABLE: 'recuperable',
});

export function getPieceCode(categoryId, ordinal) {
  const shape = getShapeDefinition(categoryId);
  if (!shape || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > 99) {
    throw new Error(`No se pudo construir el codigo de pieza para ${categoryId}.`);
  }
  return `${shape.codePrefix}-${String(ordinal).padStart(2, '0')}`;
}

export function getShapeClearance(shape) {
  if (shape.kind === 'box') return Math.sqrt(3) * (shape.size / 2);
  if (shape.kind === 'pyramid') return Math.sqrt(2) * shape.radius;
  return shape.radius;
}
export function getShapeHorizontalExtent(shape) {
  if (shape.kind === 'box') return shape.size / 2;
  return shape.radius;
}

export function getShapeDefinition(id) {
  return SHAPE_DEFINITIONS.find((shape) => shape.id === id);
}

export function shuffle(items, random = Math.random) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
  }
  return copy;
}
