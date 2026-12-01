import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  APP_CONFIG,
  applySalonMeasurements,
  COLORS,
  getStageLayout,
  SHAPE_DEFINITIONS,
  getShapeClearance,
  getShapeDefinition,
  getShapeHorizontalExtent,
  getPieceCode,
  PIECE_STATES,
  shuffle,
} from './config.js';
import { addPieceBody, addStaticBox, setBodyDynamic } from './physics.js';

export async function loadSalonAsset(url = APP_CONFIG.salon.modelUrl) {
  const loader = new GLTFLoader();
  const gltf = await loader.loadAsync(url);
  const object = gltf.scene;

  object.updateMatrixWorld(true);
  const sourceBounds = new THREE.Box3().setFromObject(object);
  const sourceCenter = sourceBounds.getCenter(new THREE.Vector3());
  object.position.x -= sourceCenter.x;
  object.position.z -= sourceCenter.z;
  object.position.y -= sourceBounds.min.y;
  object.updateMatrixWorld(true);

  const bounds = new THREE.Box3().setFromObject(object);
  const size = bounds.getSize(new THREE.Vector3());
  const boardNode = object.getObjectByName('pizarron_pizarron');
  const boardBounds = boardNode ? new THREE.Box3().setFromObject(boardNode) : null;
  const boardCenter = boardBounds?.getCenter(new THREE.Vector3());
  const boardSize = boardBounds?.getSize(new THREE.Vector3());
  const boardAnchor = boardBounds && boardCenter && boardSize
    ? {
      x: boardCenter.x,
      y: boardCenter.y,
      // El pizarrón está en la pared sur; el usuario queda hacia el interior
      // del salón, por lo que la cara visible está del lado de z menor.
      z: boardBounds.min.z - 0.035,
      width: Math.min(2.55, boardSize.x * 0.86),
      height: Math.min(1.20, boardSize.y * 0.86),
    }
    : null;
  object.traverse((node) => {
    if (!node.isMesh) return;
    node.castShadow = false;
    node.receiveShadow = true;
    node.frustumCulled = true;
  });

  applySalonMeasurements(size);
  return { object, bounds, size, boardAnchor };
}

const SLOT_POSITIONS = [
  { x: -0.30, z: -0.14 },
  { x: 0, z: -0.14 },
  { x: 0.30, z: -0.14 },
  { x: -0.15, z: 0.14 },
  { x: 0.15, z: 0.14 },
];

function makeMaterial(color, emissive = 0x000000, roughness = 0.34, metalness = 0.16) {
  return new THREE.MeshStandardMaterial({
    color,
    emissive,
    emissiveIntensity: emissive === 0x000000 ? 0 : 0.32,
    roughness,
    metalness,
  });
}
function makeCanvasTexture(draw, width = 1024, height = 512) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  draw(context, width, height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return { canvas, context, texture };
}

function roundedRect(context, x, y, width, height, radius) {
  context.beginPath();
  context.roundRect(x, y, width, height, radius);
  context.closePath();
}

function makeLabelPlane(text, color, width = 0.62, height = 0.18) {
  const { texture } = makeCanvasTexture((context, canvasWidth, canvasHeight) => {
    context.fillStyle = '#0c2731';
    context.fillRect(0, 0, canvasWidth, canvasHeight);
    context.strokeStyle = `#${color.toString(16).padStart(6, '0')}`;
    context.lineWidth = 12;
    context.strokeRect(8, 8, canvasWidth - 16, canvasHeight - 16);
    context.fillStyle = '#eaf5ef';
    context.font = '700 68px Arial, sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(text, canvasWidth / 2, canvasHeight / 2 + 2);
  }, 512, 160);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width, height),
    new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: true,
    }),
  );
  // La etiqueta respeta la profundidad real de mesas, botes y manos.
  mesh.renderOrder = 0;
  mesh.rotation.y = Math.PI;
  mesh.userData.disposeTexture = texture;
  return mesh;
}

function createPieceGeometry(shape, geometryCache) {
  if (geometryCache.has(shape.id)) return geometryCache.get(shape.id);

  let geometry;
  if (shape.kind === 'sphere') geometry = new THREE.SphereGeometry(shape.radius, 20, 14);
  if (shape.kind === 'box') geometry = new THREE.BoxGeometry(shape.size, shape.size, shape.size);
  if (shape.kind === 'pyramid') {
    geometry = new THREE.ConeGeometry(
      shape.radius * Math.SQRT2,
      shape.height,
      4,
      1,
      false,
      Math.PI / 4,
    );
  }
  if (shape.kind === 'hex-prism') {
    geometry = new THREE.CylinderGeometry(shape.radius, shape.radius, shape.height, 6);
  }
  geometryCache.set(shape.id, geometry);
  return geometry;
}

function createPieceMesh(shape, geometryCache) {
  const geometry = createPieceGeometry(shape, geometryCache);

  const mesh = new THREE.Mesh(
    geometry,
    makeMaterial(shape.color, shape.emissive, 0.28, 0.22),
  );
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.userData.categoryId = shape.id;
  mesh.userData.interactable = true;
  return mesh;
}

function createTable(scene, world, materials, tableDefinition) {
  const { width, depth, topY, thickness } = APP_CONFIG.table;
  const group = new THREE.Group();
  group.position.set(tableDefinition.x, 0, tableDefinition.z);
  group.userData.tableId = tableDefinition.id;

  const topMaterial = makeMaterial(COLORS.panel, 0x06131a, 0.44, 0.2);
  const trimMaterial = makeMaterial(COLORS.grid, 0x0c2029, 0.36, 0.3);
  const top = new THREE.Mesh(new THREE.BoxGeometry(width, thickness, depth), topMaterial);
  top.position.y = topY - thickness / 2;
  top.castShadow = true;
  top.receiveShadow = true;
  group.add(top);

  const legHeight = topY - thickness;
  const legGeometry = new THREE.BoxGeometry(0.09, legHeight, 0.09);
  const legOffsets = [
    [-width / 2 + 0.12, -depth / 2 + 0.12],
    [width / 2 - 0.12, -depth / 2 + 0.12],
    [-width / 2 + 0.12, depth / 2 - 0.12],
    [width / 2 - 0.12, depth / 2 - 0.12],
  ];
  legOffsets.forEach(([x, z]) => {
    const leg = new THREE.Mesh(legGeometry, trimMaterial);
    leg.position.set(x, legHeight / 2, z);
    leg.castShadow = true;
    group.add(leg);
  });

  const label = makeLabelPlane(tableDefinition.label, COLORS.muted, 0.46, 0.13);
  label.position.set(0, topY + 0.055, -depth / 2 - 0.012);
  label.rotation.x = -Math.PI / 2;
  group.add(label);

  scene.add(group);
  addStaticBox(world, materials, {
    x: tableDefinition.x,
    y: topY - thickness / 2,
    z: tableDefinition.z,
    width,
    height: thickness,
    depth,
    label: tableDefinition.id,
  });

  legOffsets.forEach(([x, z], index) => {
    addStaticBox(world, materials, {
      x: tableDefinition.x + x,
      y: legHeight / 2,
      z: tableDefinition.z + z,
      width: 0.09,
      height: legHeight,
      depth: 0.09,
      label: `${tableDefinition.id}-pata-${index + 1}`,
    });
  });

  return {
    ...tableDefinition,
    mesh: group,
    topY,
    width,
    depth,
  };
}

function createBin(scene, world, materials, binDefinition) {
  const { width, depth, height, wall, base } = APP_CONFIG.bin;
  const shape = getShapeDefinition(binDefinition.categoryId);
  const group = new THREE.Group();
  group.position.set(binDefinition.x, 0, binDefinition.z);
  group.userData.binId = binDefinition.id;
  group.userData.categoryId = binDefinition.categoryId;

  const binMaterial = makeMaterial(shape.color, shape.emissive, 0.38, 0.18);
  const edgeMaterial = makeMaterial(COLORS.white, 0x07151d, 0.3, 0.24);
  const bottom = new THREE.Mesh(new THREE.BoxGeometry(width, base, depth), binMaterial);
  bottom.position.y = base / 2;
  bottom.receiveShadow = true;
  group.add(bottom);

  const wallHeight = height;
  const wallY = base + wallHeight / 2;
  const wallDefinitions = [
    { x: 0, y: wallY, z: -depth / 2 + wall / 2, w: width, h: wallHeight, d: wall },
    { x: 0, y: wallY, z: depth / 2 - wall / 2, w: width, h: wallHeight, d: wall },
    { x: -width / 2 + wall / 2, y: wallY, z: 0, w: wall, h: wallHeight, d: depth - wall * 2 },
    { x: width / 2 - wall / 2, y: wallY, z: 0, w: wall, h: wallHeight, d: depth - wall * 2 },
  ];
  wallDefinitions.forEach((definition) => {
    const wallMesh = new THREE.Mesh(
      new THREE.BoxGeometry(definition.w, definition.h, definition.d),
      binMaterial,
    );
    wallMesh.position.set(definition.x, definition.y, definition.z);
    wallMesh.castShadow = true;
    wallMesh.receiveShadow = true;
    group.add(wallMesh);
    addStaticBox(world, materials, {
      x: binDefinition.x + definition.x,
      y: definition.y,
      z: binDefinition.z + definition.z,
      width: definition.w,
      height: definition.h,
      depth: definition.d,
      label: `${binDefinition.id}-pared`,
    });
  });

  const rim = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(width, height, depth)),
    new THREE.LineBasicMaterial({ color: shape.color, transparent: true, opacity: 0.85 }),
  );
  rim.position.y = base + height / 2;
  group.add(rim);

  const label = makeLabelPlane(shape.label, shape.color, 0.62, 0.18);
  label.position.set(0, base + height + 0.19, -depth / 2 - 0.018);
  // Cada letrero mira hacia el centro del salón. Los botes de esferas y
  // cubos están en el lado -Z, por lo que necesitan la orientación opuesta.
  label.rotation.y = binDefinition.z < 0 ? 0 : Math.PI;
  group.add(label);

  scene.add(group);
  addStaticBox(world, materials, {
    x: binDefinition.x,
    y: base / 2,
    z: binDefinition.z,
    width,
    height: base,
    depth,
    label: `${binDefinition.id}-base`,
  });

  return {
    ...binDefinition,
    width,
    depth,
    height,
    wall,
    mesh: group,
    shape,
    baseY: base,
    topY: base + height,
    innerWidth: width - wall * 2,
    innerDepth: depth - wall * 2,
  };
}

function createEnvironment(scene, world, materials, salon) {
  const { width, depth, height } = APP_CONFIG.room;
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(width, depth),
    new THREE.MeshBasicMaterial({ color: COLORS.deep, transparent: true, opacity: 0 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.visible = false;
  scene.add(floor);

  if (salon?.object) {
    salon.object.renderOrder = -2;
    scene.add(salon.object);
  }

  const floorBody = addStaticBox(world, materials, {
    x: 0,
    y: -0.07,
    z: 0,
    width,
    height: 0.14,
    depth,
    label: 'piso',
  });

  const wallThickness = 0.18;
  const wallDefinitions = [
    { x: 0, y: height / 2, z: -depth / 2, w: width, h: height, d: wallThickness },
    { x: 0, y: height / 2, z: depth / 2, w: width, h: height, d: wallThickness },
    { x: -width / 2, y: height / 2, z: 0, w: wallThickness, h: height, d: depth },
    { x: width / 2, y: height / 2, z: 0, w: wallThickness, h: height, d: depth },
    { x: 0, y: height + wallThickness / 2, z: 0, w: width, h: wallThickness, d: depth },
  ];
  wallDefinitions.forEach((definition) => {
    addStaticBox(world, materials, {
      ...definition,
      label: 'limite-laboratorio',
    });
  });

  return { floor, floorBody, salon: salon?.object ?? null };
}

function createPanel(scene, room, anchor = null) {
  const width = anchor?.width ?? 1.48;
  const height = anchor?.height ?? 0.92;
  const position = anchor
    ? { x: anchor.x, y: anchor.y, z: anchor.z }
    : { x: 0, y: Math.min(1.9, room.height - 0.72), z: -room.depth / 2 + 0.16 };
  const panel = makeCanvasTexture((context, width, height) => {
    context.fillStyle = '#0c2731';
    context.fillRect(0, 0, width, height);
  }, 1024, 640);
  const panelMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width, height),
    new THREE.MeshBasicMaterial({
      map: panel.texture,
      transparent: true,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: true,
    }),
  );
  panelMesh.renderOrder = 0;
  panelMesh.rotation.y = Math.PI;
  panelMesh.position.set(position.x, position.y, position.z);
  panelMesh.userData.disposeTexture = panel.texture;
  scene.add(panelMesh);

  function update(snapshot) {
    const { context, canvas } = panel;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#0b2731';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.strokeStyle = '#54e0c1';
    context.lineWidth = 8;
    context.strokeRect(18, 18, canvas.width - 36, canvas.height - 36);

    context.fillStyle = '#54e0c1';
    context.font = '700 44px Arial, sans-serif';
    context.fillText('INSTRUMENTACIÓN / 3.2', 48, 76);
    context.fillStyle = '#eaf5ef';
    context.font = '700 68px Arial, sans-serif';
    context.fillText(`${snapshot.correct}/20`, 48, 154);
    context.fillStyle = '#a3c5c2';
    context.font = '30px Arial, sans-serif';
    context.fillText('aciertos', 250, 151);

    context.font = '30px Arial, sans-serif';
    context.fillStyle = '#eaf5ef';
    const lines = [
      `Esferas  ${snapshot.categoryCounts.esfera}/5`,
      `Cubos    ${snapshot.categoryCounts.cubo}/5`,
      `Pirámides ${snapshot.categoryCounts.piramide}/5`,
      `Prismas  ${snapshot.categoryCounts.prisma}/5`,
    ];
    lines.forEach((line, index) => context.fillText(line, 48, 224 + index * 39));

    context.fillStyle = '#a3c5c2';
    context.fillText(`progreso ${snapshot.progress}%`, 48, 405);
    context.fillText(`errores ${snapshot.errors}   intentos ${snapshot.attempts}`, 48, 438);
    context.fillText(`precisión ${snapshot.accuracy}%   ${snapshot.elapsed}s`, 48, 471);
    context.fillStyle = snapshot.officialState === 'FINALIZADO' ? '#6ce6a5' : '#f4c866';
    context.font = '700 32px Arial, sans-serif';
    context.fillText(snapshot.officialState ?? snapshot.phaseLabel, 48, 508);
    context.fillStyle = '#a3c5c2';
    context.font = '24px Arial, sans-serif';
    const timeText = snapshot.binTimes
      .map((time) => (time === null ? 'pendiente' : `${time}s`))
      .join('  ·  ');
    context.fillText(`conexion ${snapshot.connection}   pendientes ${snapshot.pending}`, 48, 550);
    context.font = '20px Arial, sans-serif';
    context.fillText(`cierres: ${timeText}`, 48, 588);
    const recoveryLabels = {
      'sin-pendientes': 'sin pendientes',
      activa: 'cola activa',
      enviando: 'enviando',
      recuperando: 'sincronizando automaticamente',
      'sin-conexion': 'esperando recuperacion de red',
      'requiere-intervencion': 'requiere intervencion',
    };
    context.fillText(
      `recuperacion ${recoveryLabels[snapshot.queueState] ?? snapshot.queueState ?? 'sin pendientes'}${snapshot.watchdogActive ? ' · watchdog activo' : ''}`,
      48,
      620,
    );
    panel.texture.needsUpdate = true;
  }

  return { mesh: panelMesh, update, width, height, position };
}

function createNotification(scene, room, anchor = null) {
  const panel = makeCanvasTexture((context, width, height) => {
    context.clearRect(0, 0, width, height);
  }, 1024, 160);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(1.46, 0.23),
    new THREE.MeshBasicMaterial({
      map: panel.texture,
      transparent: true,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: true,
    }),
  );
  if (anchor) {
    mesh.position.set(
      anchor.x,
      anchor.y + anchor.height / 2 + 0.17,
      anchor.z - 0.04,
    );
  } else {
    mesh.position.set(0.92, Math.min(1.52, room.height - 1.05), -room.depth / 2 + 0.47);
  }
  mesh.rotation.y = Math.PI;
  mesh.renderOrder = 0;
  mesh.visible = false;
  mesh.userData.disposeTexture = panel.texture;
  scene.add(mesh);

  let timeoutId = null;
  const colors = {
    info: '#a3c5c2',
    success: '#6ce6a5',
    warning: '#f4c866',
    error: '#ff647c',
  };

  function show(text, type = 'info') {
    const accent = colors[type] ?? colors.info;
    const { context, canvas } = panel;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#0b2731';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = accent;
    context.fillRect(0, 0, 18, canvas.height);
    context.strokeStyle = accent;
    context.lineWidth = 6;
    context.strokeRect(10, 10, canvas.width - 20, canvas.height - 20);
    context.fillStyle = '#eaf5ef';
    context.font = '700 30px Arial, sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    const maxWidth = canvas.width - 88;
    const lines = [];
    let currentLine = '';
    text.split(/\s+/).forEach((word) => {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (currentLine && context.measureText(candidate).width > maxWidth) {
        lines.push(currentLine);
        currentLine = word;
      } else {
        currentLine = candidate;
      }
    });
    if (currentLine) lines.push(currentLine);
    const visibleLines = lines.slice(0, 3);
    const lineHeight = 34;
    visibleLines.forEach((line, index) => {
      context.fillText(
        line,
        canvas.width / 2 + 8,
        canvas.height / 2 + (index - (visibleLines.length - 1) / 2) * lineHeight,
      );
    });
    panel.texture.needsUpdate = true;
    mesh.visible = true;
    if (timeoutId) window.clearTimeout(timeoutId);
    timeoutId = window.setTimeout(() => {
      mesh.visible = false;
      timeoutId = null;
    }, 2800);
  }

  return { mesh, show };
}

function segmentEntryTime(start, end, lower, upper) {
  let entry = 0;
  let exit = 1;
  const boundaryEpsilon = 0.003;

  for (let axis = 0; axis < 3; axis += 1) {
    const startValue = axis === 0 ? start.x : axis === 1 ? start.y : start.z;
    const endValue = axis === 0 ? end.x : axis === 1 ? end.y : end.z;
    const lowerValue = axis === 0 ? lower.x : axis === 1 ? lower.y : lower.z;
    const upperValue = axis === 0 ? upper.x : axis === 1 ? upper.y : upper.z;
    const delta = endValue - startValue;

    if (Math.abs(delta) < 1e-8) {
      if (startValue < lowerValue || startValue > upperValue) return null;
      continue;
    }
    if (startValue >= upperValue - boundaryEpsilon && delta >= 0) return null;
    if (startValue <= lowerValue + boundaryEpsilon && delta <= 0) return null;
    let axisEntry = (lowerValue - startValue) / delta;
    let axisExit = (upperValue - startValue) / delta;
    if (axisEntry > axisExit) [axisEntry, axisExit] = [axisExit, axisEntry];
    entry = Math.max(entry, axisEntry);
    exit = Math.min(exit, axisExit);
    if (entry > exit) return null;
  }
  return entry >= 0 && entry <= 1 ? entry : null;
}

function createKinematicMoveGuard(world) {
  const start = new THREE.Vector3();
  const delta = new THREE.Vector3();
  const safeTarget = new THREE.Vector3();
  const lower = new THREE.Vector3();
  const upper = new THREE.Vector3();

  return (piece, current, target) => {
    start.copy(current);
    delta.copy(target).sub(current);
    let safeFactor = 1;
    const horizontalClearance = piece.clearance + 0.004;
    const verticalClearance = piece.shape.height / 2 + 0.002;

    world.bodies.forEach((obstacle) => {
      // Las piezas dinámicas no deben bloquear el seguimiento de la mano:
      // mientras se sostiene una figura ya no tienen respuesta de colisión.
      // Solo las superficies del laboratorio limitan el movimiento.
      if (obstacle === piece.body || obstacle.userData?.kind !== 'environment') return;
      obstacle.updateAABB();
      lower.set(
        obstacle.aabb.lowerBound.x - horizontalClearance,
        obstacle.aabb.lowerBound.y - verticalClearance,
        obstacle.aabb.lowerBound.z - horizontalClearance,
      );
      upper.set(
        obstacle.aabb.upperBound.x + horizontalClearance,
        obstacle.aabb.upperBound.y + verticalClearance,
        obstacle.aabb.upperBound.z + horizontalClearance,
      );
      const startsInside = start.x >= lower.x && start.x <= upper.x
        && start.y >= lower.y && start.y <= upper.y
        && start.z >= lower.z && start.z <= upper.z;
      const endsInside = target.x >= lower.x && target.x <= upper.x
        && target.y >= lower.y && target.y <= upper.y
        && target.z >= lower.z && target.z <= upper.z;
      // Si la pieza ya está en el borde o dentro de la holgura de una pared,
      // permitir que salga. Solo se bloquean trayectorias que entran en una
      // superficie desde fuera.
      if (startsInside && !endsInside) return;
      const hitTime = segmentEntryTime(start, target, lower, upper);
      if (hitTime !== null) safeFactor = Math.min(safeFactor, Math.max(0, hitTime - 0.012));
    });

    return safeTarget.copy(start).addScaledVector(delta, safeFactor);
  };
}

function isPlacementSafe(position, shape, placements) {
  const horizontalExtent = getShapeHorizontalExtent(shape);
  const margin = 0.012;
  if (
    Math.abs(position.x) + horizontalExtent + margin > APP_CONFIG.table.width / 2
    || Math.abs(position.z) + horizontalExtent + margin > APP_CONFIG.table.depth / 2
  ) return false;

  return placements.every((placed) => {
    const otherExtent = getShapeHorizontalExtent(placed.shape);
    return Math.abs(position.x - placed.position.x) > horizontalExtent + otherExtent + margin
      || Math.abs(position.z - placed.position.z) > horizontalExtent + otherExtent + margin;
  });
}

function createSafePlacements(shapes, random) {
  const placements = [];
  SLOT_POSITIONS.forEach((slot, index) => {
    const shape = shapes[index];
    const candidate = {
      x: slot.x + (random() - 0.5) * 0.025,
      z: slot.z + (random() - 0.5) * 0.025,
    };
    const position = isPlacementSafe(candidate, shape, placements)
      ? candidate
      : { ...slot };
    placements.push({ position, shape });
  });
  return placements.every((placement, index) => (
    isPlacementSafe(placement.position, placement.shape, placements.slice(0, index))
  ))
    ? placements
    : SLOT_POSITIONS.map((position, index) => ({ position: { ...position }, shape: shapes[index] }));
}

function createActionButton(scene, { label, action, x, y, z, color }) {
  const group = new THREE.Group();
  group.position.set(x, y, z);
  group.userData.action = action;

  const body = new THREE.Mesh(
    new THREE.BoxGeometry(0.64, 0.22, 0.07),
    makeMaterial(color, 0x07151d, 0.3, 0.22),
  );
  body.castShadow = true;
  body.userData.action = action;
  body.userData.interactable = true;
  group.add(body);

  const labelMesh = makeLabelPlane(label, color, 0.57, 0.17);
  // La cámara y las manos están hacia -Z; el texto debe quedar en la cara
  // frontal del botón, no detrás de su cuerpo.
  labelMesh.position.z = -0.041;
  labelMesh.userData.action = action;
  labelMesh.userData.interactable = true;
  group.add(labelMesh);
  scene.add(group);
  return { group, body, labelMesh, action };
}

function createLighting(scene) {
  scene.add(new THREE.HemisphereLight(0xbee7e5, 0x08131e, 2.2));
  const key = new THREE.DirectionalLight(0xf6fff7, 3.2);
  key.position.set(-2.5, 4.8, 2.3);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.camera.left = -3;
  key.shadow.camera.right = 3;
  key.shadow.camera.top = 3;
  key.shadow.camera.bottom = -3;
  scene.add(key);

  const mint = new THREE.PointLight(COLORS.mint, 1.7, 4.2, 2);
  mint.position.set(-2.1, 1.7, -0.6);
  scene.add(mint);
  const coral = new THREE.PointLight(COLORS.coral, 1.3, 4.4, 2);
  coral.position.set(2.1, 1.5, 0.7);
  scene.add(coral);
}

function createPieceRecords(scene, world, materials, tables) {
  const pieces = [];
  const geometryCache = new Map();
  const nextCodeByCategory = Object.fromEntries(
    SHAPE_DEFINITIONS.map((shape) => [shape.id, 1]),
  );
  const categoriesByTable = [
    ['esfera', 'cubo', 'piramide', 'prisma', 'esfera'],
    ['esfera', 'cubo', 'piramide', 'prisma', 'cubo'],
    ['esfera', 'cubo', 'piramide', 'prisma', 'piramide'],
    ['esfera', 'cubo', 'piramide', 'prisma', 'prisma'],
  ];

  tables.forEach((table, tableIndex) => {
    // La aleatoriedad se conserva en las posiciones de la mesa, no en la
    // identidad de la pieza. AsÃ­ cada cÃ³digo es estable entre reinicios.
    const categories = categoriesByTable[tableIndex];
    categories.forEach((categoryId, slotIndex) => {
      const shape = getShapeDefinition(categoryId);
      const mesh = createPieceMesh(shape, geometryCache);
      const body = addPieceBody(world, materials, shape, { x: 0, y: 0, z: 0 });
      const piece = {
        id: `pieza-${String(pieces.length + 1).padStart(2, '0')}`,
        codigo: getPieceCode(categoryId, nextCodeByCategory[categoryId]++),
        categoryId,
        shape,
        tableId: table.id,
        mesh,
        body,
        state: PIECE_STATES.AVAILABLE,
        assignedBinId: null,
        attempt: 0,
        errorReported: false,
        stabilityTime: 0,
        enteredBinId: null,
        pendingClassification: null,
        classificationError: null,
        lastClassification: null,
        heldBy: null,
        grabOffset: new THREE.Vector3(),
        grabQuaternion: new THREE.Quaternion(),
        grabDirection: new THREE.Vector3(0, 0, -1),
        grabMode: 'near',
        grabDistance: 0,
        lastPosition: new THREE.Vector3(),
        lastHandVelocity: new THREE.Vector3(),
        initialPosition: new THREE.Vector3(),
        initialQuaternion: new THREE.Quaternion(),
        clearance: getShapeClearance(shape),
        lastHandAngularVelocity: new THREE.Vector3(),
        lastPointerQuaternion: new THREE.Quaternion(),
      };
      mesh.userData.piece = piece;
      scene.add(mesh);
      pieces.push(piece);
    });
  });

  return { pieces, slotPositions: SLOT_POSITIONS };
}

export function createLabScene({ scene, world, materials, salon }) {
  scene.background = new THREE.Color(COLORS.ink);
  scene.fog = new THREE.Fog(COLORS.ink, 7.5, 14);
  createLighting(scene);
  createEnvironment(scene, world, materials, salon);

  const layout = getStageLayout();
  const tables = layout.tables.map((table) => createTable(scene, world, materials, table));
  const bins = layout.bins.map((bin) => createBin(scene, world, materials, bin));
  const { pieces, slotPositions } = createPieceRecords(scene, world, materials, tables);
  const nearestBinLine = Math.max(...layout.bins.map((bin) => bin.z)) + 0.72;
  const panelAnchor = salon?.boardAnchor
    ? {
      ...salon.boardAnchor,
      // Más alto y cerca de la pared para dejar libre el recorrido de las
      // piezas entre las mesas y los contenedores.
      y: salon.boardAnchor.y + 0.36,
      z: Math.max(nearestBinLine + 0.35, salon.boardAnchor.z - 0.18),
    }
    : null;
  const scorePanel = createPanel(scene, APP_CONFIG.room, panelAnchor);
  const notification = createNotification(scene, APP_CONFIG.room, panelAnchor);
  const clampKinematicTarget = createKinematicMoveGuard(world);
  const controlsZ = scorePanel.position.z - 0.055;
  const controlsY = Math.max(1.05, scorePanel.position.y - scorePanel.height / 2 - 0.16);
  const controlsX = scorePanel.position.x;
  const startButton = createActionButton(scene, {
    label: 'COMENZAR',
    action: 'start',
    x: controlsX - 0.38,
    y: controlsY,
    z: controlsZ,
    color: COLORS.mint,
  });
  const resetButton = createActionButton(scene, {
    label: 'REINICIAR',
    action: 'reset',
    x: controlsX + 0.38,
    y: controlsY,
    z: controlsZ,
    color: COLORS.coral,
  });
  const recoverButton = createActionButton(scene, {
    label: 'RECUPERAR',
    action: 'recover',
    x: controlsX,
    y: controlsY - 0.30,
    z: controlsZ,
    color: COLORS.yellow,
  });

  const interactables = [
    ...pieces.map((piece) => piece.mesh),
    startButton.body,
    startButton.labelMesh,
    resetButton.body,
    resetButton.labelMesh,
    recoverButton.body,
    recoverButton.labelMesh,
  ];

  function resetPieces(random = Math.random) {
    const placementsByTable = tables.map((_, tableIndex) => {
      const tablePieces = pieces.slice(tableIndex * 5, tableIndex * 5 + 5);
      return createSafePlacements(tablePieces.map((piece) => piece.shape), random);
    });

    pieces.forEach((piece, index) => {
      const tableIndex = Math.floor(index / 5);
      const slotIndex = index % 5;
      const table = tables[tableIndex];
      const slot = placementsByTable[tableIndex][slotIndex].position;
      const shape = piece.shape;
      const position = {
        x: table.x + slot.x,
        y: APP_CONFIG.table.topY + shape.height / 2 + 0.012,
        z: table.z + slot.z,
      };

      piece.categoryId = shape.id;
      piece.shape = shape;
      piece.tableId = table.id;
      piece.body.position.set(position.x, position.y, position.z);
      piece.body.quaternion.setFromEuler(0, random() * Math.PI * 2, 0);
      piece.initialPosition.set(position.x, position.y, position.z);
      piece.initialQuaternion.copy(piece.body.quaternion);
      piece.body.velocity.setZero();
      piece.body.angularVelocity.setZero();
      setBodyDynamic(piece.body, shape.mass);
      piece.body.wakeUp();
      piece.state = PIECE_STATES.AVAILABLE;
      piece.assignedBinId = null;
      piece.attempt = 0;
      piece.errorReported = false;
      piece.stabilityTime = 0;
      piece.enteredBinId = null;
      piece.pendingClassification = null;
      piece.classificationError = null;
      piece.lastClassification = null;
      piece.heldBy = null;
      piece.lastPosition.set(position.x, position.y, position.z);
      piece.lastHandVelocity.set(0, 0, 0);
      piece.mesh.visible = true;
    });
  }

  resetPieces();

  function resolveTablePenetration(piece) {
    if (!piece || piece.state === PIECE_STATES.HELD || piece.state === PIECE_STATES.CLASSIFIED) return false;
    const supportY = piece.shape.height / 2 + 0.008;
    const table = tables.find((candidate) => {
      const relativeX = piece.body.position.x - candidate.x;
      const relativeZ = piece.body.position.z - candidate.z;
      const insideX = Math.abs(relativeX) <= candidate.width / 2 - piece.clearance * 0.25;
      const insideZ = Math.abs(relativeZ) <= candidate.depth / 2 - piece.clearance * 0.25;
      const penetrationTolerance = 0.018;
      return insideX
        && insideZ
        && piece.body.position.y < candidate.topY + supportY - penetrationTolerance;
    });
    if (!table) return false;

    piece.body.position.y = table.topY + supportY;
    if (piece.body.velocity.y < 0) piece.body.velocity.y = 0;
    piece.body.aabbNeedsUpdate = true;
    return true;
  }

  function resolveBinPenetration(piece) {
    if (!piece || piece.state === PIECE_STATES.HELD || piece.state === PIECE_STATES.CLASSIFIED) return false;
    let corrected = false;
    const epsilon = 0.006;
    piece.body.updateAABB();

    bins.forEach((bin) => {
      const aabb = piece.body.aabb;
      const halfHeight = (aabb.upperBound.y - aabb.lowerBound.y) / 2;
      const insideFootprint = Math.abs(piece.body.position.x - bin.x) <= bin.innerWidth / 2 + 0.025
        && Math.abs(piece.body.position.z - bin.z) <= bin.innerDepth / 2 + 0.025;
      const cameFromAbove = piece.lastPosition.y >= bin.baseY + halfHeight - 0.02;

      if (insideFootprint && cameFromAbove && aabb.lowerBound.y < bin.baseY + epsilon) {
        piece.body.position.y = bin.baseY + halfHeight + epsilon;
        if (piece.body.velocity.y < 0) piece.body.velocity.y = 0;
        piece.body.aabbNeedsUpdate = true;
        corrected = true;
      }
    });

    return corrected;
  }

  function resolveRoomBoundary(piece) {
    if (!piece || piece.state === PIECE_STATES.HELD || piece.state === PIECE_STATES.CLASSIFIED) return false;

    const horizontalMargin = getShapeHorizontalExtent(piece.shape) + 0.018;
    const verticalMargin = piece.shape.height / 2 + 0.006;
    const xLimit = APP_CONFIG.room.width / 2 - horizontalMargin;
    const yFloor = verticalMargin;
    const yCeiling = APP_CONFIG.room.height - verticalMargin;
    const zLimit = APP_CONFIG.room.depth / 2 - horizontalMargin;
    const boundaryBounce = 0.18;
    let corrected = false;

    if (piece.body.position.x < -xLimit) {
      piece.body.position.x = -xLimit;
      if (piece.body.velocity.x < 0) piece.body.velocity.x = -piece.body.velocity.x * boundaryBounce;
      corrected = true;
    } else if (piece.body.position.x > xLimit) {
      piece.body.position.x = xLimit;
      if (piece.body.velocity.x > 0) piece.body.velocity.x = -piece.body.velocity.x * boundaryBounce;
      corrected = true;
    }
    if (piece.body.position.y < yFloor) {
      piece.body.position.y = yFloor;
      if (piece.body.velocity.y < 0) piece.body.velocity.y = -piece.body.velocity.y * boundaryBounce;
      corrected = true;
    } else if (piece.body.position.y > yCeiling) {
      piece.body.position.y = yCeiling;
      if (piece.body.velocity.y > 0) piece.body.velocity.y = -piece.body.velocity.y * boundaryBounce;
      corrected = true;
    }
    if (piece.body.position.z < -zLimit) {
      piece.body.position.z = -zLimit;
      if (piece.body.velocity.z < 0) piece.body.velocity.z = -piece.body.velocity.z * boundaryBounce;
      corrected = true;
    } else if (piece.body.position.z > zLimit) {
      piece.body.position.z = zLimit;
      if (piece.body.velocity.z > 0) piece.body.velocity.z = -piece.body.velocity.z * boundaryBounce;
      corrected = true;
    }

    if (corrected) piece.body.aabbNeedsUpdate = true;
    return corrected;
  }

  function resolvePiecePenetration(piece) {
    const roomCorrected = resolveRoomBoundary(piece);
    const tableCorrected = resolveTablePenetration(piece);
    const binCorrected = resolveBinPenetration(piece);
    return roomCorrected || tableCorrected || binCorrected;
  }

  return {
    tables,
    bins,
    pieces,
    scorePanel,
    startButton,
    resetButton,
    recoverButton,
    notification,
    interactables,
    resetPieces,
    recoverPiece(piece, { state = PIECE_STATES.AVAILABLE } = {}) {
      if (!piece?.initialPosition) return;
      piece.body.position.copy(piece.initialPosition);
      piece.body.quaternion.copy(piece.initialQuaternion);
      piece.body.velocity.setZero();
      piece.body.angularVelocity.setZero();
      piece.state = state;
      piece.assignedBinId = null;
      piece.errorReported = false;
      piece.enteredBinId = null;
      piece.stabilityTime = 0;
      piece.pendingClassification = null;
      piece.classificationError = null;
      setBodyDynamic(piece.body, piece.shape.mass);
      piece.body.wakeUp();
    },
    clampKinematicTarget,
    resolveTablePenetration,
    resolvePiecePenetration,
  };
}

export function updateVisualTransforms(pieces) {
  pieces.forEach((piece) => {
    piece.mesh.position.set(piece.body.position.x, piece.body.position.y, piece.body.position.z);
    piece.mesh.quaternion.set(
      piece.body.quaternion.x,
      piece.body.quaternion.y,
      piece.body.quaternion.z,
      piece.body.quaternion.w,
    );
  });
}

export function setActionButtonLabel(button, label, color) {
  const labelMesh = button.labelMesh;
  const oldTexture = labelMesh.material.map;
  const { texture } = makeCanvasTexture((context, width, height) => {
    context.fillStyle = '#0c2731';
    context.fillRect(0, 0, width, height);
    context.strokeStyle = `#${color.toString(16).padStart(6, '0')}`;
    context.lineWidth = 12;
    context.strokeRect(8, 8, width - 16, height - 16);
    context.fillStyle = '#eaf5ef';
    context.font = '700 58px Arial, sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(label, width / 2, height / 2);
  }, 512, 160);
  labelMesh.material.map = texture;
  labelMesh.material.needsUpdate = true;
  if (oldTexture) oldTexture.dispose();
}

export function setActionButtonVisibility(button, visible) {
  button.group.visible = visible;
  button.body.visible = visible;
  button.labelMesh.visible = visible;
}
