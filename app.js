import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { COMPONENTS, WASTE_PRESETS } from './data/components.js';

// ============================================================================
//  1. PERSISTENT NVS SIMULATION STATE & CONSTANTS
// ============================================================================
const STORAGE_KEY = 'waste_sorting_arm_nvs_v1';
const ARM_ORIGIN = new THREE.Vector3(1.85, 0, 0.25);
const STATION_RADIUS = 2.65;
const L1 = 1.70;
const L2 = 1.55;
const SHOULDER_Y = 1.15;

function loadNvs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  return { metal: 0, wet: 0, glass: 0, dry: 0 };
}

function saveNvs(counts) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(counts));
  } catch (_) {}
}

const sim = {
  pwrLogic: true,
  pwrServo: true,
  pwr12v: true,
  mode4Bin: true,
  soundOn: true,
  showSafety: true,
  showWires: true,
  exploded: false,
  autoDemo: false,
  autoQueue: ['metal', 'wet', 'glass', 'dry', 'wet_metal'],
  autoIdx: 0,

  wetThreshold: 2048,
  glassThresholdG: 50,
  stepMs: 18,

  fsm: 'IDLE', // IDLE | SENSE | PICK | PLACE | UPDATE | FAULT
  subStep: 0,
  stateElapsed: 0,
  lastServoTick: 0,

  // Servos: Base (0..180), Shoulder (pitch deg), Elbow (rel deg), Gripper (30 open..118 closed)
  cur: { base: 0, shoulder: 16, elbow: 86, grip: 30 },
  tgt: { base: 0, shoulder: 16, elbow: 86, grip: 30 },

  // Active item & sensors
  activePreset: null,
  classifiedBin: null, // 'METAL' | 'WET' | 'GLASS' | 'DRY'
  classifiedAngle: 0,
  irDetected: false,
  metalDetected: false,
  moistureAdc: 380,
  weightG: 0,
  sampleProgress: 0,

  counts: loadNvs(),
  lcdLine1: 'READY: PLACE OBJ',
  lcdLine2: 'M:0 W:0 G:0 D:0 ',

  buzzerPulse: 0,
  buzzerColor: 0x38bdf8,
  selectedPart: 'ESP32',
  viewMode: '3d', // '3d' | 'schematic'
};

// ============================================================================
//  2. WEB AUDIO PIEZO BUZZER (GPIO 25 · Short OK / Double Fault)
// ============================================================================
let audioCtx = null;
function playTone(freq, durSec, delaySec = 0) {
  if (!sim.soundOn || !sim.pwrLogic) return;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.035, audioCtx.currentTime + delaySec);
    gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + delaySec + durSec);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(audioCtx.currentTime + delaySec);
    osc.stop(audioCtx.currentTime + delaySec + durSec + 0.01);
  } catch (_) {}
}

function triggerBuzzer(isFault = false) {
  sim.buzzerColor = isFault ? 0xef4444 : 0x38bdf8;
  sim.buzzerPulse = isFault ? 1.8 : 1.0;
  if (isFault) {
    playTone(950, 0.13, 0);
    playTone(950, 0.13, 0.22);
  } else {
    playTone(2450, 0.14, 0);
  }
}

// ============================================================================
//  3. THREE.JS SCENE SETUP & LIGHTING
// ============================================================================
const canvas = document.getElementById('three-canvas');
const canvasWrap = document.getElementById('canvas-wrap');

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;

const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 120);
camera.position.set(-0.6, 7.6, 10.6);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.maxPolarAngle = Math.PI / 2 - 0.04;
controls.minDistance = 3.2;
controls.maxDistance = 22;
controls.target.set(-0.1, 0.9, 0.35);
controls.update();

// Studio Hardware Bench Lighting
scene.add(new THREE.HemisphereLight(0xcbe8ff, 0x101828, 0.85));

const keyLight = new THREE.DirectionalLight(0xffffff, 1.45);
keyLight.position.set(7, 13, 9);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(2048, 2048);
keyLight.shadow.camera.near = 1;
keyLight.shadow.camera.far = 30;
keyLight.shadow.camera.left = -10;
keyLight.shadow.camera.right = 10;
keyLight.shadow.camera.top = 10;
keyLight.shadow.camera.bottom = -10;
keyLight.shadow.bias = -0.0005;
scene.add(keyLight);

const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.55);
rimLight.position.set(-9, 6, -7);
scene.add(rimLight);

const warmFill = new THREE.PointLight(0xf59e0b, 0.35, 18);
warmFill.position.set(4, 4, 4);
scene.add(warmFill);

// Clickable registry, explode registry, safety highlight rings
const clickables = [];
const explodeItems = [];
const safetyRings = [];
const wireGroup = new THREE.Group();
scene.add(wireGroup);

function tagPart(obj, partKey) {
  obj.traverse((c) => {
    if (c.isMesh) {
      c.userData.partKey = partKey;
      c.castShadow = true;
      c.receiveShadow = true;
      clickables.push(c);
    }
  });
}

function registerExplode(obj, dy) {
  explodeItems.push({ obj, baseY: obj.position.y, dy });
}

function addSafetyRing(x, y, z, radius, color = 0x10b981) {
  const geo = new THREE.RingGeometry(radius * 0.84, radius, 40);
  const mat = new THREE.MeshBasicMaterial({
    color,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.72,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set(x, y, z);
  scene.add(mesh);
  safetyRings.push({ mesh, baseScale: 1, phase: Math.random() * Math.PI * 2 });
  return mesh;
}

// Helper: Canvas Texture Generator
function makeLabelTexture(w, h, drawFn) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  drawFn(ctx, w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return { tex, canvas: c, ctx };
}

// ============================================================================
//  4. BUILD WORKBENCH BASE & GRID
// ============================================================================
const benchGeo = new THREE.BoxGeometry(15.2, 0.24, 9.6);
const benchMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.78, metalness: 0.25 });
const bench = new THREE.Mesh(benchGeo, benchMat);
bench.position.set(-0.35, -0.12, 0.1);
bench.receiveShadow = true;
scene.add(bench);

const gridHelper = new THREE.GridHelper(15, 30, 0x24344f, 0x162238);
gridHelper.position.set(-0.35, 0.005, 0.1);
scene.add(gridHelper);

// ============================================================================
//  5. PROTRACTOR DIAL & 4-DOF PICK-AND-PLACE ROBOTIC ARM
// ============================================================================
function polarToWorld(deg, radius = STATION_RADIUS) {
  const rad = THREE.MathUtils.degToRad(deg);
  return new THREE.Vector3(
    ARM_ORIGIN.x + Math.sin(rad) * radius,
    0,
    ARM_ORIGIN.z + Math.cos(rad) * radius
  );
}

// Glowing Protractor Dial under Arm
const dialTex = makeLabelTexture(1024, 1024, (ctx, w, h) => {
  const cx = w / 2, cy = h / 2, r = 470;
  const grad = ctx.createRadialGradient(cx, cy, 40, cx, cy, r);
  grad.addColorStop(0, '#1e293b');
  grad.addColorStop(0.7, '#16243d');
  grad.addColorStop(1, '#253959');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(cx, cy, r - 6, 0, Math.PI * 2);
  ctx.stroke();

  // Tick marks every 10 deg
  for (let d = 0; d < 360; d += 5) {
    const a = (d * Math.PI) / 180;
    // 0 deg = +Z (bottom in canvas top-down map) -> x = cx + sin(a), y = cy + cos(a)
    const major = d % 30 === 0;
    const r0 = major ? r - 48 : (d % 10 === 0 ? r - 30 : r - 18);
    ctx.strokeStyle = major ? '#e2e8f0' : '#64748b';
    ctx.lineWidth = major ? 3 : 1.5;
    ctx.beginPath();
    ctx.moveTo(cx + Math.sin(a) * r0, cy + Math.cos(a) * r0);
    ctx.lineTo(cx + Math.sin(a) * (r - 10), cy + Math.cos(a) * (r - 10));
    ctx.stroke();
  }

  // Highlighted Bin Markers
  const marks = [
    { deg: 0, lbl: '0° PAD', col: '#38bdf8' },
    { deg: 40, lbl: '40° METAL', col: '#f59e0b' },
    { deg: 85, lbl: '85° WET', col: '#06b6d4' },
    { deg: 130, lbl: '130° GLASS', col: '#a855f7' },
    { deg: 170, lbl: '170° DRY', col: '#10b981' },
  ];
  marks.forEach((m) => {
    const a = (m.deg * Math.PI) / 180;
    ctx.strokeStyle = m.col;
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.moveTo(cx + Math.sin(a) * 200, cy + Math.cos(a) * 200);
    ctx.lineTo(cx + Math.sin(a) * (r - 14), cy + Math.cos(a) * (r - 14));
    ctx.stroke();

    ctx.save();
    ctx.translate(cx + Math.sin(a) * 355, cy + Math.cos(a) * 355);
    ctx.fillStyle = '#0b1120';
    ctx.beginPath();
    ctx.roundRect(-84, -20, 168, 40, 10);
    ctx.fill();
    ctx.strokeStyle = m.col;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = m.col;
    ctx.font = 'bold 22px JetBrains Mono, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(m.lbl, 0, 1);
    ctx.restore();
  });
}).tex;

const dialMesh = new THREE.Mesh(
  new THREE.CylinderGeometry(2.1, 2.18, 0.09, 64),
  [
    new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.6, roughness: 0.35 }),
    new THREE.MeshStandardMaterial({ map: dialTex, roughness: 0.45, metalness: 0.2 }),
    new THREE.MeshStandardMaterial({ color: 0x0f172a }),
  ]
);
dialMesh.position.set(ARM_ORIGIN.x, 0.045, ARM_ORIGIN.z);
scene.add(dialMesh);

// Build 4-DOF Robotic Arm Hierarchy
const armRoot = new THREE.Group();
armRoot.position.copy(ARM_ORIGIN);
scene.add(armRoot);

const matDarkAcrylic = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.35, metalness: 0.45 });
const matAlum = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.3, metalness: 0.82 });
const matServo = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.5, metalness: 0.25 });
const matSG90 = new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.38, metalness: 0.15 });
const matBrass = new THREE.MeshStandardMaterial({ color: 0xd97706, roughness: 0.3, metalness: 0.85 });

// Fixed pedestal base
const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.76, 0.88, 0.42, 32), matDarkAcrylic);
pedestal.position.y = 0.28;
armRoot.add(pedestal);

// Base MG996R servo housing
const baseServo = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.42, 0.42), matServo);
baseServo.position.set(0, 0.48, 0);
armRoot.add(baseServo);

// Rotating Base Turret (Joint 0: CH0 Base Rotation)
const baseTurret = new THREE.Group();
baseTurret.position.y = 0.68;
armRoot.add(baseTurret);
registerExplode(baseTurret, 0.45);

const turretPlate = new THREE.Mesh(new THREE.CylinderGeometry(0.72, 0.72, 0.14, 32), matAlum);
baseTurret.add(turretPlate);

// Orange angle pointer needle sweeping over Protractor Dial
const pointerNeedle = new THREE.Mesh(
  new THREE.BoxGeometry(0.08, 0.05, 1.32),
  new THREE.MeshStandardMaterial({ color: 0xf97316, emissive: 0x9a3412, emissiveIntensity: 0.35 })
);
pointerNeedle.position.set(0, -0.52, 1.15);
baseTurret.add(pointerNeedle);

// Shoulder U-Bracket & MG996R Servo
const shBracketL = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.64, 0.48), matDarkAcrylic);
shBracketL.position.set(-0.34, 0.34, 0);
const shBracketR = shBracketL.clone();
shBracketR.position.x = 0.34;
baseTurret.add(shBracketL, shBracketR);

const shServo = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.44, 0.56), matServo);
shServo.position.set(0.48, 0.46, 0);
baseTurret.add(shServo);

// Joint 1: Shoulder Pivot (at y = 0.47 above baseTurret -> world y = 1.15!)
const shoulderJoint = new THREE.Group();
shoulderJoint.position.set(0, SHOULDER_Y - 0.68, 0);
baseTurret.add(shoulderJoint);

const shHub = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.84, 24), matBrass);
shHub.rotation.z = Math.PI / 2;
shoulderJoint.add(shHub);

// Parallel Upper Arm Links (length L1 = 1.70 along +Y)
const upperL = new THREE.Mesh(new THREE.BoxGeometry(0.09, L1, 0.24), matAlum);
upperL.position.set(-0.24, L1 / 2, 0);
const upperR = upperL.clone();
upperR.position.x = 0.24;
const upperBrace = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.14, 0.16), matDarkAcrylic);
upperBrace.position.set(0, L1 * 0.52, 0);
shoulderJoint.add(upperL, upperR, upperBrace);

// Joint 2: Elbow Pivot (at top of upper arm y = L1)
const elbowJoint = new THREE.Group();
elbowJoint.position.set(0, L1, 0);
shoulderJoint.add(elbowJoint);

const elHub = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.72, 24), matBrass);
elHub.rotation.z = Math.PI / 2;
elbowJoint.add(elHub);

const elServo = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.4, 0.48), matServo);
elServo.position.set(-0.4, 0, 0);
elbowJoint.add(elServo);

// Forearm Link (length L2 = 1.55 along +Y)
const foreL = new THREE.Mesh(new THREE.BoxGeometry(0.08, L2, 0.2), matDarkAcrylic);
foreL.position.set(-0.16, L2 / 2, 0);
const foreR = foreL.clone();
foreR.position.x = 0.16;
const foreAccent = new THREE.Mesh(
  new THREE.BoxGeometry(0.28, L2 * 0.78, 0.06),
  new THREE.MeshStandardMaterial({ color: 0x0ea5e9, roughness: 0.35, metalness: 0.5 })
);
foreAccent.position.set(0, L2 * 0.5, 0);
elbowJoint.add(foreL, foreR, foreAccent);

// Wrist & Joint 3: SG90 Micro Gripper Assembly (keeps gripper pointing cleanly downward!)
const wristGroup = new THREE.Group();
wristGroup.position.set(0, L2, 0);
elbowJoint.add(wristGroup);

const sg90Body = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.24, 0.26), matSG90);
sg90Body.position.set(0, -0.05, 0);
wristGroup.add(sg90Body);

const jawBase = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.09, 0.2), matDarkAcrylic);
jawBase.position.set(0, -0.18, 0);
wristGroup.add(jawBase);

const leftJawPivot = new THREE.Group();
leftJawPivot.position.set(-0.22, -0.2, 0);
const rightJawPivot = new THREE.Group();
rightJawPivot.position.set(0.22, -0.2, 0);
wristGroup.add(leftJawPivot, rightJawPivot);

const clawMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.75, roughness: 0.28 });
const padMat = new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.85 });

function buildClaw(sign) {
  const g = new THREE.Group();
  const seg1 = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.34, 0.14), clawMat);
  seg1.position.set(sign * 0.06, -0.16, 0);
  seg1.rotation.z = sign * 0.24;
  const tip = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.16, 0.15), padMat);
  tip.position.set(sign * 0.03, -0.34, 0);
  g.add(seg1, tip);
  return g;
}
leftJawPivot.add(buildClaw(-1));
rightJawPivot.add(buildClaw(1));

// Gripper Hold Anchor (exact center between the rubber jaw pads)
const gripHoldPoint = new THREE.Object3D();
gripHoldPoint.position.set(0, -0.44, 0);
wristGroup.add(gripHoldPoint);

tagPart(armRoot, 'ARM4DOF');

// ============================================================================
//  6. STATIONARY SENSING PAD (PICKUP ZONE AT 0°)
// ============================================================================
const padPos = polarToWorld(0, STATION_RADIUS);
const sensingPadGroup = new THREE.Group();
sensingPadGroup.position.set(padPos.x, 0, padPos.z);
scene.add(sensingPadGroup);

// Under-pad Load Cell Strain Beam (revealed clearly in Explode view!)
const loadCellGroup = new THREE.Group();
loadCellGroup.position.y = 0.14;
sensingPadGroup.add(loadCellGroup);

const lcBar = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.16, 0.24), matAlum);
const lcHole1 = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.26, 16), matServo);
lcHole1.rotation.x = Math.PI / 2;
lcHole1.position.x = -0.12;
const lcHole2 = lcHole1.clone();
lcHole2.position.x = 0.12;
loadCellGroup.add(lcBar, lcHole1, lcHole2);

// HX711 Green Breakout Board next to Load Cell
const hxBoard = new THREE.Group();
hxBoard.position.set(-0.96, 0.14, 0.25);
const hxPcb = new THREE.Mesh(
  new THREE.BoxGeometry(0.56, 0.06, 0.42),
  new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.45 })
);
const hxIc = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.05, 0.16), matServo);
hxIc.position.y = 0.05;
hxBoard.add(hxPcb, hxIc);
sensingPadGroup.add(hxBoard);
tagPart(loadCellGroup, 'HX711');
tagPart(hxBoard, 'HX711');

// Top Acrylic Sensing Pad Deck (lifts up during Explode to reveal Load Cell!)
const padDeckGroup = new THREE.Group();
padDeckGroup.position.y = 0.38;
sensingPadGroup.add(padDeckGroup);
registerExplode(padDeckGroup, 0.95);

const padPlatform = new THREE.Mesh(
  new THREE.BoxGeometry(1.42, 0.14, 1.32),
  new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4, metalness: 0.35 })
);
padDeckGroup.add(padPlatform);

// S3: Flat Raindrop / Moisture Sensor Plate mounted flush on top of pad
const moistTex = makeLabelTexture(256, 256, (ctx, w, h) => {
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#fbbf24';
  ctx.lineWidth = 7;
  for (let x = 22; x < w - 16; x += 22) {
    ctx.beginPath();
    ctx.moveTo(x, x % 44 === 0 ? 18 : 42);
    ctx.lineTo(x, x % 44 === 0 ? h - 42 : h - 18);
    ctx.stroke();
  }
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 4;
  ctx.strokeRect(4, 4, w - 8, h - 8);
}).tex;

const moistPlate = new THREE.Mesh(
  new THREE.BoxGeometry(0.96, 0.03, 0.88),
  new THREE.MeshStandardMaterial({ map: moistTex, roughness: 0.3, metalness: 0.55 })
);
moistPlate.position.y = 0.085;
padDeckGroup.add(moistPlate);
tagPart(moistPlate, 'MOISTURE');

// Wet sheen overlay (lights up on wet waste)
const wetSheen = new THREE.Mesh(
  new THREE.PlaneGeometry(0.92, 0.84),
  new THREE.MeshStandardMaterial({ color: 0x38bdf8, transparent: true, opacity: 0, roughness: 0.05, metalness: 0.2 })
);
wetSheen.rotation.x = -Math.PI / 2;
wetSheen.position.y = 0.106;
padDeckGroup.add(wetSheen);

// S1: IR Obstacle Presence Module at front-right of pad
const irGroup = new THREE.Group();
irGroup.position.set(0.56, 0.22, 0.42);
const irPcb = new THREE.Mesh(
  new THREE.BoxGeometry(0.32, 0.26, 0.1),
  new THREE.MeshStandardMaterial({ color: 0x1d4ed8, roughness: 0.4 })
);
const irLedTx = new THREE.Mesh(new THREE.SphereGeometry(0.05, 12, 12), new THREE.MeshStandardMaterial({ color: 0x111827 }));
irLedTx.position.set(-0.07, 0.04, -0.07);
const irLedRx = new THREE.Mesh(new THREE.SphereGeometry(0.05, 12, 12), new THREE.MeshStandardMaterial({ color: 0xe2e8f0, transparent: true, opacity: 0.85 }));
irLedRx.position.set(0.07, 0.04, -0.07);
const irStatusLed = new THREE.Mesh(
  new THREE.SphereGeometry(0.038, 12, 12),
  new THREE.MeshStandardMaterial({ color: 0x22c55e, emissive: 0x22c55e, emissiveIntensity: 0.1 })
);
irStatusLed.position.set(0, 0.14, 0);
irGroup.add(irPcb, irLedTx, irLedRx, irStatusLed);
padDeckGroup.add(irGroup);
tagPart(irGroup, 'IRPAD');

// Subtle laser-style IR presence beam across sensing pad
const irBeam = new THREE.Mesh(
  new THREE.CylinderGeometry(0.012, 0.012, 1.05, 8),
  new THREE.MeshBasicMaterial({ color: 0x22c55e, transparent: true, opacity: 0.18 })
);
irBeam.rotation.z = Math.PI / 2;
irBeam.position.set(0.04, 0.24, 0.35);
padDeckGroup.add(irBeam);

// S2: LJ12A3-4-Z/BX Inductive Metal Proximity Sensor (brass threaded barrel + blue cap)
const ljGroup = new THREE.Group();
ljGroup.position.set(-0.68, 0.22, -0.05);
const ljBarrel = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.62, 20), matBrass);
ljBarrel.rotation.z = Math.PI / 2;
const ljBlueTip = new THREE.Mesh(
  new THREE.CylinderGeometry(0.105, 0.105, 0.1, 20),
  new THREE.MeshStandardMaterial({ color: 0x2563eb, roughness: 0.25 })
);
ljBlueTip.rotation.z = Math.PI / 2;
ljBlueTip.position.x = 0.34;
const ljLed = new THREE.Mesh(
  new THREE.CylinderGeometry(0.08, 0.08, 0.08, 16),
  new THREE.MeshStandardMaterial({ color: 0xf59e0b, emissive: 0xf59e0b, emissiveIntensity: 0.1 })
);
ljLed.rotation.z = Math.PI / 2;
ljLed.position.x = -0.34;
ljGroup.add(ljBarrel, ljBlueTip, ljLed);
padDeckGroup.add(ljGroup);
tagPart(ljGroup, 'LJ12A3');

// Pad Front Label
const padLblTex = makeLabelTexture(380, 72, (ctx, w, h) => {
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 4;
  ctx.strokeRect(3, 3, w - 6, h - 6);
  ctx.fillStyle = '#7dd3fc';
  ctx.font = 'bold 26px JetBrains Mono, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('SENSING PAD (0° PICKUP)', w / 2, h / 2);
}).tex;
const padLabelPlate = new THREE.Mesh(
  new THREE.PlaneGeometry(1.38, 0.26),
  new THREE.MeshBasicMaterial({ map: padLblTex })
);
padLabelPlate.position.set(0, 0.01, 0.67);
padDeckGroup.add(padLabelPlate);

// ============================================================================
//  7. 4 COLOR-CODED SORTING BINS AT 40°, 85°, 130°, 170°
// ============================================================================
const binConfigs = [
  { key: 'METAL', num: 1, deg: 40, color: 0xf59e0b, hex: '#f59e0b' },
  { key: 'WET', num: 2, deg: 85, color: 0x06b6d4, hex: '#06b6d4' },
  { key: 'GLASS', num: 3, deg: 130, color: 0xa855f7, hex: '#a855f7' },
  { key: 'DRY', num: 4, deg: 170, color: 0x10b981, hex: '#10b981' },
];

const binObjects = {};
binConfigs.forEach((cfg) => {
  const p = polarToWorld(cfg.deg, STATION_RADIUS);
  const g = new THREE.Group();
  g.position.set(p.x, 0, p.z);
  // Orient bin face outward from arm
  g.lookAt(ARM_ORIGIN.x, 0, ARM_ORIGIN.z);
  scene.add(g);

  // Outer hollow hopper walls (4 walls + floor so dropped objects visibly sit INSIDE!)
  const wallMat = new THREE.MeshStandardMaterial({
    color: 0x162033,
    roughness: 0.42,
    metalness: 0.35,
    transparent: true,
    opacity: 0.88,
  });
  const rimMat = new THREE.MeshStandardMaterial({
    color: cfg.color,
    emissive: cfg.color,
    emissiveIntensity: 0.2,
    roughness: 0.3,
  });

  const floor = new THREE.Mesh(new THREE.BoxGeometry(0.98, 0.08, 0.98), wallMat);
  floor.position.y = 0.04;
  g.add(floor);

  const wallH = 1.04, wallT = 0.06;
  const wFront = new THREE.Mesh(new THREE.BoxGeometry(1.04, wallH, wallT), wallMat);
  wFront.position.set(0, wallH / 2, 0.49);
  const wBack = wFront.clone();
  wBack.position.z = -0.49;
  const wLeft = new THREE.Mesh(new THREE.BoxGeometry(wallT, wallH, 0.98), wallMat);
  wLeft.position.set(-0.49, wallH / 2, 0);
  const wRight = wLeft.clone();
  wRight.position.x = 0.49;
  g.add(wFront, wBack, wLeft, wRight);

  // Colored collar rim
  const rimTop1 = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.08, 0.09), rimMat);
  rimTop1.position.set(0, wallH + 0.03, 0.5);
  const rimTop2 = rimTop1.clone();
  rimTop2.position.z = -0.5;
  const rimTop3 = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.08, 1.06), rimMat);
  rimTop3.position.set(-0.5, wallH + 0.03, 0);
  const rimTop4 = rimTop3.clone();
  rimTop4.position.x = 0.5;
  g.add(rimTop1, rimTop2, rimTop3, rimTop4);

  // Dynamic front badge texture
  const badge = makeLabelTexture(256, 128, () => {});
  const badgePlane = new THREE.Mesh(
    new THREE.PlaneGeometry(0.86, 0.44),
    new THREE.MeshBasicMaterial({ map: badge.tex })
  );
  // Show label on outward-facing side (-Z in local lookAt frame) AND inward side
  badgePlane.position.set(0, 0.54, -0.53);
  badgePlane.rotation.y = Math.PI;
  const badgeIn = new THREE.Mesh(
    new THREE.PlaneGeometry(0.86, 0.44),
    new THREE.MeshBasicMaterial({ map: badge.tex })
  );
  badgeIn.position.set(0, 0.54, 0.53);
  g.add(badgePlane, badgeIn);

  // Active floor glow ring
  const glowRing = new THREE.Mesh(
    new THREE.RingGeometry(0.62, 0.76, 32),
    new THREE.MeshBasicMaterial({ color: cfg.color, side: THREE.DoubleSide, transparent: true, opacity: 0.16 })
  );
  glowRing.rotation.x = -Math.PI / 2;
  glowRing.position.y = 0.015;
  g.add(glowRing);

  binObjects[cfg.key] = {
    cfg,
    group: g,
    rimMat,
    glowRing,
    badge,
    worldPos: p.clone(),
    droppedMeshes: [],
  };
  tagPart(g, 'ARM4DOF');
});

function redrawBinBadge(key) {
  const b = binObjects[key];
  const { ctx, canvas: c, tex } = b.badge;
  const cnt = sim.counts[key.toLowerCase()] || 0;
  const disabled = key === 'GLASS' && !sim.mode4Bin;

  ctx.fillStyle = disabled ? '#1e293b' : '#0b1120';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.strokeStyle = disabled ? '#475569' : b.cfg.hex;
  ctx.lineWidth = 6;
  ctx.strokeRect(4, 4, c.width - 8, c.height - 8);

  ctx.fillStyle = disabled ? '#64748b' : b.cfg.hex;
  ctx.font = 'bold 28px JetBrains Mono, monospace';
  ctx.textAlign = 'center';
  ctx.fillText(`BIN ${b.cfg.num} · ${key}`, c.width / 2, 38);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 24px JetBrains Mono, monospace';
  ctx.fillText(disabled ? '3-BIN: OFF' : `${b.cfg.deg}°  |  #${cnt}`, c.width / 2, 86);
  tex.needsUpdate = true;

  b.group.traverse((m) => {
    if (m.isMesh && m.material && m.material.transparent) {
      if (m !== b.glowRing) m.material.opacity = disabled ? 0.3 : 0.88;
    }
  });
}

// ============================================================================
//  8. ELECTRONICS CONTROL DECK (LEFT SIDE OF WORKBENCH)
// ============================================================================
const deckGroup = new THREE.Group();
deckGroup.position.set(-3.95, 0, 0.2);
scene.add(deckGroup);

// Cream/Ivory Perfboard / Mounting Plate on brass standoffs (echoing demo Veroboard feel!)
const boardGeo = new THREE.BoxGeometry(4.9, 0.12, 5.4);
const boardTex = makeLabelTexture(512, 512, (ctx, w, h) => {
  ctx.fillStyle = '#e7e2d3';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#b4a992';
  for (let x = 18; x < w - 10; x += 18) {
    for (let y = 18; y < h - 10; y += 18) {
      ctx.beginPath();
      ctx.arc(x, y, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 4;
  ctx.strokeRect(8, 8, w - 16, h - 16);
  ctx.fillStyle = '#1e293b';
  ctx.font = 'bold 16px JetBrains Mono, monospace';
  ctx.fillText('ESP32 + PCA9685 CONTROL DECK · DUAL-RAIL ISOLATED', 20, 30);
}).tex;

const controlBoard = new THREE.Mesh(
  boardGeo,
  new THREE.MeshStandardMaterial({ map: boardTex, roughness: 0.65, metalness: 0.08 })
);
controlBoard.position.y = 0.24;
deckGroup.add(controlBoard);

// 4 Brass Standoffs
[[-2.25, -2.5], [2.25, -2.5], [-2.25, 2.5], [2.25, 2.5]].forEach(([sx, sz]) => {
  const sf = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.2, 12), matBrass);
  sf.position.set(sx, 0.1, sz);
  deckGroup.add(sf);
});

// --- U1: ESP32 DevKit V1 ---
const espGroup = new THREE.Group();
espGroup.position.set(-0.95, 0.36, 0.25);
deckGroup.add(espGroup);
registerExplode(espGroup, 0.65);

const espPcb = new THREE.Mesh(
  new THREE.BoxGeometry(1.15, 0.09, 2.2),
  new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.45 })
);
const espShield = new THREE.Mesh(
  new THREE.BoxGeometry(0.76, 0.12, 0.88),
  new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.25, metalness: 0.85 })
);
espShield.position.set(0, 0.1, -0.46);
const espUsb = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.12, 0.22), matAlum);
espUsb.position.set(0, 0.09, 1.05);
const espPwrLed = new THREE.Mesh(
  new THREE.SphereGeometry(0.045, 12, 12),
  new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0xef4444, emissiveIntensity: 1.2 })
);
espPwrLed.position.set(-0.34, 0.09, 0.82);
const espActLed = new THREE.Mesh(
  new THREE.SphereGeometry(0.045, 12, 12),
  new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 0.2 })
);
espActLed.position.set(0.34, 0.09, 0.82);

// Pin header rows
const hdrL = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.16, 1.9), matServo);
hdrL.position.set(-0.48, 0.11, 0.05);
const hdrR = hdrL.clone();
hdrR.position.x = 0.48;
espGroup.add(espPcb, espShield, espUsb, espPwrLed, espActLed, hdrL, hdrR);

const espLbl = makeLabelTexture(256, 128, (ctx, w, h) => {
  ctx.fillStyle = '#cbd5e1';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 28px JetBrains Mono, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('ESP-WROOM-32', w / 2, 52);
  ctx.font = 'bold 20px JetBrains Mono, monospace';
  ctx.fillText('DevKit V1', w / 2, 90);
}).tex;
const espShieldTop = new THREE.Mesh(new THREE.PlaneGeometry(0.72, 0.8), new THREE.MeshBasicMaterial({ map: espLbl }));
espShieldTop.rotation.x = -Math.PI / 2;
espShieldTop.position.set(0, 0.165, -0.46);
espGroup.add(espShieldTop);
tagPart(espGroup, 'ESP32');

// --- U2: PCA9685 16-Channel PWM Driver (0x40) ---
const pcaGroup = new THREE.Group();
pcaGroup.position.set(1.15, 0.36, 0.25);
deckGroup.add(pcaGroup);
registerExplode(pcaGroup, 0.72);

const pcaPcb = new THREE.Mesh(
  new THREE.BoxGeometry(1.75, 0.09, 1.15),
  new THREE.MeshStandardMaterial({ color: 0x1d4ed8, roughness: 0.4 })
);
const pcaIc = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.07, 0.26), matServo);
pcaIc.position.set(0.05, 0.08, -0.1);
// Green External 5V 4A-5A Terminal Block
const pcaTerm = new THREE.Mesh(
  new THREE.BoxGeometry(0.36, 0.28, 0.36),
  new THREE.MeshStandardMaterial({ color: 0x16a34a, roughness: 0.45 })
);
pcaTerm.position.set(-0.56, 0.18, -0.32);
// 1000uF Bulk Decoupling Capacitor
const pcaCap = new THREE.Mesh(
  new THREE.CylinderGeometry(0.14, 0.14, 0.38, 20),
  new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.35, metalness: 0.4 })
);
pcaCap.position.set(-0.56, 0.24, 0.18);
const pcaCapTop = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.13, 0.02, 20), matAlum);
pcaCapTop.position.set(-0.56, 0.44, 0.18);
// 4x Servo 3-Pin Headers (CH0-CH3)
for (let i = 0; i < 4; i++) {
  const pinBlk = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.18, 0.22), matServo);
  pinBlk.position.set(-0.08 + i * 0.24, 0.13, 0.38);
  pcaGroup.add(pinBlk);
}
const pcaLbl = makeLabelTexture(256, 96, (ctx, w, h) => {
  ctx.fillStyle = '#1d4ed8';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 28px JetBrains Mono, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('PCA9685 0x40', w / 2, 42);
  ctx.fillStyle = '#86efac';
  ctx.font = 'bold 20px JetBrains Mono, monospace';
  ctx.fillText('V+: 5V 4A-5A EXT', w / 2, 76);
}).tex;
const pcaBadge = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 0.38), new THREE.MeshBasicMaterial({ map: pcaLbl }));
pcaBadge.rotation.x = -Math.PI / 2;
pcaBadge.position.set(0.24, 0.052, -0.35);
pcaGroup.add(pcaPcb, pcaIc, pcaTerm, pcaCap, pcaCapTop, pcaBadge);
tagPart(pcaGroup, 'PCA9685');

// --- U4: PC817 Optocoupler 12V->3.3V Protection Board ---
const optoGroup = new THREE.Group();
optoGroup.position.set(-0.95, 0.36, 1.92);
deckGroup.add(optoGroup);
registerExplode(optoGroup, 0.55);

const optoPcb = new THREE.Mesh(
  new THREE.BoxGeometry(1.15, 0.08, 0.72),
  new THREE.MeshStandardMaterial({ color: 0x0f766e, roughness: 0.45 })
);
const pc817Dip = new THREE.Mesh(
  new THREE.BoxGeometry(0.3, 0.12, 0.24),
  new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.35 })
);
pc817Dip.position.set(0, 0.1, 0);
optoGroup.add(optoPcb, pc817Dip);
tagPart(optoGroup, 'OPTO');

// --- U3: 16x2 I2C LCD Module (0x27) with LIVE CanvasTexture ---
const lcdGroup = new THREE.Group();
lcdGroup.position.set(-0.35, 0.78, -1.78);
lcdGroup.rotation.x = 0.42;
deckGroup.add(lcdGroup);
registerExplode(lcdGroup, 0.8);

const lcdPcb = new THREE.Mesh(
  new THREE.BoxGeometry(2.55, 1.15, 0.16),
  new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.5 })
);
const lcdBezel = new THREE.Mesh(new THREE.BoxGeometry(2.26, 0.86, 0.14), matServo);
lcdBezel.position.z = 0.08;

const lcdCanvasObj = makeLabelTexture(512, 192, () => {});
const lcdScreenMat = new THREE.MeshBasicMaterial({ map: lcdCanvasObj.tex });
const lcdScreenMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.04, 0.66), lcdScreenMat);
lcdScreenMesh.position.z = 0.155;
lcdGroup.add(lcdPcb, lcdBezel, lcdScreenMesh);
tagPart(lcdGroup, 'LCD1602');

function update3DLcd() {
  const { ctx, canvas: c, tex } = lcdCanvasObj;
  if (!sim.pwrLogic) {
    ctx.fillStyle = '#0a1220';
    ctx.fillRect(0, 0, c.width, c.height);
    tex.needsUpdate = true;
    return;
  }
  const grad = ctx.createLinearGradient(0, 0, 0, c.height);
  grad.addColorStop(0, '#0c52b0');
  grad.addColorStop(1, '#083a82');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, c.width, c.height);

  // Subtle character matrix cells
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 16; col++) {
      ctx.fillRect(18 + col * 29.8, 22 + row * 80, 24, 64);
    }
  }

  ctx.fillStyle = '#e0f2fe';
  ctx.font = 'bold 42px JetBrains Mono, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(sim.lcdLine1.padEnd(16, ' ').slice(0, 16), 20, 56);
  ctx.fillText(sim.lcdLine2.padEnd(16, ' ').slice(0, 16), 20, 136);
  tex.needsUpdate = true;
}

// --- BZ1: Active Piezo Buzzer + Q1 NPN Driver ---
const buzzerGroup = new THREE.Group();
buzzerGroup.position.set(1.55, 0.36, -1.65);
deckGroup.add(buzzerGroup);
registerExplode(buzzerGroup, 0.6);

const bzBody = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.34, 24), matServo);
bzBody.position.y = 0.17;
const bzHole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.36, 16), matBrass);
bzHole.position.y = 0.17;
// NPN Transistor Q1 (BC547)
const q1Body = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.18, 12, 1, false, 0, Math.PI), matServo);
q1Body.position.set(-0.46, 0.14, 0.12);
const bzRipple = new THREE.Mesh(
  new THREE.RingGeometry(0.34, 0.42, 32),
  new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide, transparent: true, opacity: 0 })
);
bzRipple.rotation.x = -Math.PI / 2;
bzRipple.position.y = 0.38;
buzzerGroup.add(bzBody, bzHole, q1Body, bzRipple);
tagPart(buzzerGroup, 'BUZZER');

// --- Dual-Rail Isolated Power Supply + Star Common GND Bus ---
const psuGroup = new THREE.Group();
psuGroup.position.set(1.15, 0.46, 1.88);
deckGroup.add(psuGroup);
registerExplode(psuGroup, 0.55);

const psuBox = new THREE.Mesh(
  new THREE.BoxGeometry(1.75, 0.42, 0.96),
  new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4, metalness: 0.65 })
);
const psuLbl = makeLabelTexture(320, 140, (ctx, w, h) => {
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#10b981';
  ctx.lineWidth = 5;
  ctx.strokeRect(4, 4, w - 8, h - 8);
  ctx.fillStyle = '#34d399';
  ctx.font = 'bold 26px JetBrains Mono, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('DUAL-RAIL PSU', w / 2, 38);
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 20px JetBrains Mono, monospace';
  ctx.fillText('5V 4A-5A SERVO', w / 2, 74);
  ctx.fillStyle = '#fbbf24';
  ctx.fillText('12V AUX · STAR GND', w / 2, 108);
}).tex;
const psuTop = new THREE.Mesh(new THREE.PlaneGeometry(1.66, 0.88), new THREE.MeshBasicMaterial({ map: psuLbl }));
psuTop.rotation.x = -Math.PI / 2;
psuTop.position.y = 0.215;

// Brass Star Common GND Bus Bar
const gndBar = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.1, 0.16), matBrass);
gndBar.position.set(0, 0.24, -0.56);
const psuLed5 = new THREE.Mesh(new THREE.SphereGeometry(0.05, 12, 12), new THREE.MeshStandardMaterial({ color: 0x22c55e, emissive: 0x22c55e, emissiveIntensity: 1 }));
psuLed5.position.set(-0.62, 0.23, 0.34);
const psuLed12 = new THREE.Mesh(new THREE.SphereGeometry(0.05, 12, 12), new THREE.MeshStandardMaterial({ color: 0xf59e0b, emissive: 0xf59e0b, emissiveIntensity: 1 }));
psuLed12.position.set(0.62, 0.23, 0.34);
psuGroup.add(psuBox, psuTop, gndBar, psuLed5, psuLed12);
tagPart(psuGroup, 'PSUDUAL');

// Safety & Isolation Highlight Rings (toggleable via ✨ Safety & Isolation button!)
addSafetyRing(deckGroup.position.x + 1.15, 0.31, deckGroup.position.z + 1.88, 1.15, 0x10b981); // Dual-Rail PSU + Star GND
addSafetyRing(deckGroup.position.x + 1.15, 0.31, deckGroup.position.z + 0.25, 1.12, 0x38bdf8); // PCA9685 V+ Isolated
addSafetyRing(deckGroup.position.x - 0.95, 0.31, deckGroup.position.z + 1.92, 0.72, 0xf59e0b); // PC817 12V->3.3V Opto
addSafetyRing(deckGroup.position.x + 1.55, 0.31, deckGroup.position.z - 1.65, 0.56, 0xec4899); // NPN Buzzer Q1
addSafetyRing(padPos.x, 0.02, padPos.z, 1.05, 0x10b981); // Stationary Sensing Pad

// ============================================================================
//  9. 3D COLOR-CODED WIRING HARNESS (TOGGLEABLE VIA 🧵 WIRES)
// ============================================================================
function addWire(pts, color, radius = 0.026) {
  const vectors = pts.map(([x, y, z]) => new THREE.Vector3(x, y, z));
  const curve = new THREE.CatmullRomCurve3(vectors);
  const geo = new THREE.TubeGeometry(curve, 24, radius, 8, false);
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.15 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  wireGroup.add(mesh);
}

const dx = deckGroup.position.x, dz = deckGroup.position.z;
// Shared I2C Bus: ESP32 (GPIO 21 SDA cyan, GPIO 22 SCL purple) -> PCA9685 & LCD
addWire([[dx - 0.45, 0.44, dz + 0.1], [dx + 0.05, 0.66, dz + 0.1], [dx + 0.45, 0.44, dz + 0.1]], 0x38bdf8);
addWire([[dx - 0.45, 0.44, dz + 0.24], [dx + 0.05, 0.68, dz + 0.24], [dx + 0.45, 0.44, dz + 0.24]], 0xa855f7);
addWire([[dx - 0.45, 0.44, dz - 0.2], [dx - 0.4, 0.66, dz - 1.0], [dx - 0.35, 0.68, dz - 1.6]], 0x38bdf8);
addWire([[dx - 0.38, 0.44, dz - 0.2], [dx - 0.28, 0.68, dz - 1.0], [dx - 0.2, 0.68, dz - 1.6]], 0xa855f7);

// Isolated 5V 4A-5A Servo Rail: PSU -> PCA9685 V+ (thick red) + Star GND (black)
addWire([[dx + 0.65, 0.56, dz + 1.45], [dx + 0.56, 0.72, dz + 0.8], [dx + 0.59, 0.52, dz - 0.05]], 0xef4444, 0.036);
addWire([[dx + 1.15, 0.56, dz + 1.32], [dx + 0.9, 0.52, dz + 0.95], [dx + 0.7, 0.42, dz + 0.25]], 0x1e293b, 0.034);
addWire([[dx + 1.05, 0.56, dz + 1.32], [dx + 0.0, 0.45, dz + 1.2], [dx - 0.55, 0.42, dz + 0.9]], 0x1e293b, 0.03);

// 4-DOF Servo Ribbon from PCA9685 Ch0-3 to Robotic Arm Base
const servoColors = [0xf59e0b, 0x38bdf8, 0xa855f7, 0x10b981];
servoColors.forEach((col, i) => {
  addWire([
    [dx + 1.07 + i * 0.24, 0.46, dz + 0.64],
    [dx + 2.4, 0.44 + i * 0.03, dz + 0.62 + i * 0.06],
    [0.15, 0.22 + i * 0.02, 0.4 + i * 0.05],
    [ARM_ORIGIN.x - 0.4, 0.34, ARM_ORIGIN.z + 0.1 + i * 0.04],
  ], col, 0.024);
});

// Sensing Pad Sensor Cables -> Opto & ESP32
// IR (green), Moisture (cyan), HX711 (purple), LJ12A3 -> Opto (amber)
addWire([[padPos.x - 0.2, 0.36, padPos.z + 0.38], [-0.4, 0.22, 2.75], [dx - 0.95, 0.42, dz + 1.2]], 0x22c55e, 0.022);
addWire([[padPos.x - 0.52, 0.36, padPos.z + 0.08], [-0.6, 0.24, 2.5], [dx - 0.95, 0.42, dz + 1.85]], 0xf59e0b, 0.024);
addWire([[padPos.x - 0.45, 0.32, padPos.z - 0.1], [-0.7, 0.2, 2.15], [dx - 1.35, 0.42, dz + 0.65]], 0x06b6d4, 0.022);
addWire([[padPos.x - 0.95, 0.2, padPos.z + 0.22], [-1.0, 0.18, 2.32], [dx - 1.35, 0.42, dz + 0.45]], 0xc084fc, 0.022);

// Buzzer GPIO 25 wire (magenta)
addWire([[dx - 0.45, 0.44, dz - 0.55], [dx + 0.4, 0.58, dz - 1.1], [dx + 1.15, 0.44, dz - 1.55]], 0xec4899, 0.022);

// ============================================================================
//  10. 3D WASTE OBJECT BUILDER & PHYSICS DROP
// ============================================================================
let activeWasteMesh = null;
let wasteAttachedToGripper = false;
let fallingItem = null; // { mesh, velY, floorY, targetBin }

function createWasteMesh(presetId) {
  const g = new THREE.Group();
  if (presetId === 'metal' || presetId === 'wet_metal') {
    // Shiny Metallic Aluminum Can
    const can = new THREE.Mesh(
      new THREE.CylinderGeometry(0.16, 0.16, 0.36, 20),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.92, roughness: 0.16 })
    );
    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(0.164, 0.164, 0.11, 20),
      new THREE.MeshStandardMaterial({ color: presetId === 'wet_metal' ? 0x0ea5e9 : 0xf59e0b, metalness: 0.6, roughness: 0.25 })
    );
    g.add(can, band);
    if (presetId === 'wet_metal') {
      // Water droplets on metallic can!
      const dropMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.05, metalness: 0.1, transparent: true, opacity: 0.85 });
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        const d = new THREE.Mesh(new THREE.SphereGeometry(0.032, 10, 10), dropMat);
        d.position.set(Math.cos(a) * 0.165, (i % 2 === 0 ? 0.07 : -0.06), Math.sin(a) * 0.165);
        g.add(d);
      }
    }
  } else if (presetId === 'wet') {
    // Organic Fruit Peel / Damp Waste
    const core = new THREE.Mesh(
      new THREE.DodecahedronGeometry(0.18, 1),
      new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.2, metalness: 0.08 })
    );
    core.scale.set(1.15, 0.72, 1.0);
    const leaf = new THREE.Mesh(
      new THREE.BoxGeometry(0.16, 0.04, 0.1),
      new THREE.MeshStandardMaterial({ color: 0x22c55e, roughness: 0.3 })
    );
    leaf.position.set(0.06, 0.12, 0);
    leaf.rotation.z = 0.35;
    g.add(core, leaf);
  } else if (presetId === 'glass') {
    // Translucent Glass Jar / Vial
    const jar = new THREE.Mesh(
      new THREE.CylinderGeometry(0.14, 0.15, 0.38, 20),
      new THREE.MeshPhysicalMaterial({
        color: 0xa7f3d0,
        transparent: true,
        opacity: 0.68,
        roughness: 0.08,
        metalness: 0.05,
        transmission: 0.45,
      })
    );
    const neck = new THREE.Mesh(
      new THREE.CylinderGeometry(0.1, 0.11, 0.08, 16),
      new THREE.MeshStandardMaterial({ color: 0x9333ea, roughness: 0.35 })
    );
    neck.position.y = 0.21;
    g.add(jar, neck);
  } else {
    // Dry Paper / Cardboard Box
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(0.28, 0.22, 0.24),
      new THREE.MeshStandardMaterial({ color: 0xd6b588, roughness: 0.85, metalness: 0.0 })
    );
    const tape = new THREE.Mesh(
      new THREE.BoxGeometry(0.29, 0.04, 0.08),
      new THREE.MeshStandardMaterial({ color: 0xfef3c7, roughness: 0.6 })
    );
    tape.position.y = 0.1;
    g.add(box, tape);
  }
  g.traverse((m) => { if (m.isMesh) m.castShadow = true; });
  return g;
}

function clearDroppedTrash() {
  Object.values(binObjects).forEach((b) => {
    b.droppedMeshes.forEach((m) => scene.remove(m));
    b.droppedMeshes = [];
  });
}

// ============================================================================
//  11. NON-BLOCKING 5-STATE FSM ENGINE (EXACT PDF SECTION 5 BEHAVIOR)
// ============================================================================
function setTargetPose(base, shoulder, elbow, grip) {
  sim.tgt.base = base;
  sim.tgt.shoulder = shoulder;
  sim.tgt.elbow = elbow;
  sim.tgt.grip = grip;
}

function stepServosSmooth(nowMs) {
  const keys = ['base', 'shoulder', 'elbow', 'grip'];
  let allDone = keys.every((k) => Math.abs(sim.tgt[k] - sim.cur[k]) < 0.05);
  if (allDone) return true;
  if (!sim.pwrServo) return false; // Isolated Servo Rail OFF -> Arm freezes safely while MCU stays alive!

  if (nowMs - sim.lastServoTick < sim.stepMs) return false;
  sim.lastServoTick = nowMs;

  const stepDeg = 2.0; // PDF: 1-2 deg every 15-20 ms
  allDone = true;
  keys.forEach((k) => {
    const diff = sim.tgt[k] - sim.cur[k];
    if (Math.abs(diff) <= stepDeg) {
      sim.cur[k] = sim.tgt[k];
    } else {
      sim.cur[k] += Math.sign(diff) * stepDeg;
      allDone = false;
    }
  });
  return allDone;
}

function setStatusText(txt, isFault = false) {
  const el = document.getElementById('sim-status');
  el.textContent = txt;
  el.classList.toggle('fault', isFault);
}

function formatLcdCounts() {
  const c = sim.counts;
  return sim.mode4Bin
    ? `M:${c.metal} W:${c.wet} G:${c.glass} D:${c.dry}`
    : `M:${c.metal} W:${c.wet} D:${c.dry} [3B]`;
}

function updateLcdText(line1) {
  sim.lcdLine1 = line1.padEnd(16, ' ').slice(0, 16);
  sim.lcdLine2 = formatLcdCounts().padEnd(16, ' ').slice(0, 16);
  document.getElementById('lcd-row-1').textContent = sim.pwrLogic ? sim.lcdLine1 : '                ';
  document.getElementById('lcd-row-2').textContent = sim.pwrLogic ? sim.lcdLine2 : '                ';
  document.getElementById('lcd-mirror').classList.toggle('off', !sim.pwrLogic);
  update3DLcd();
}

function dropWasteOnPad(presetId) {
  if (!sim.pwrLogic) {
    setStatusText('⚠️ +5V Logic পাওয়ার বন্ধ আছে — আগে +5V Logic চালু করুন।', true);
    return;
  }
  if (sim.fsm !== 'IDLE') {
    setStatusText('⏳ বর্তমান সাইকেল চলছে (5-State FSM ব্যস্ত) — শেষ হলেই পরের আইটেম নেবে।');
    return;
  }
  const preset = WASTE_PRESETS[presetId];
  if (!preset) return;

  if (activeWasteMesh) {
    scene.remove(activeWasteMesh);
    activeWasteMesh = null;
  }
  wasteAttachedToGripper = false;
  activeWasteMesh = createWasteMesh(presetId);
  activeWasteMesh.position.set(padPos.x, 0.68, padPos.z);
  scene.add(activeWasteMesh);

  sim.activePreset = preset;
  sim.irDetected = true;
  sim.metalDetected = preset.metal && sim.pwr12v;
  sim.moistureAdc = preset.moistureAdc;
  sim.weightG = preset.weightG;
  sim.classifiedBin = null;

  sim.fsm = 'SENSE';
  sim.subStep = 0;
  sim.stateElapsed = 0;
  sim.sampleProgress = 0;
  updateLcdText('SENSE: 500ms...');
  setStatusText(`2. SENSE — ${preset.bn} সেন্সিং প্যাডে শনাক্ত (GPIO 27)। ৫০০ ms স্ট্যাবিলাইজেশন ও ১০× ADC এভারেজ চলছে...`);
}

function triggerFaultDemo() {
  if (!sim.pwrLogic) return;
  sim.autoDemo = false;
  syncAutoBtn();
  if (activeWasteMesh && wasteAttachedToGripper) {
    scene.remove(activeWasteMesh);
    activeWasteMesh = null;
    wasteAttachedToGripper = false;
  }
  sim.fsm = 'FAULT';
  sim.subStep = 0;
  sim.stateElapsed = 0;
  sim.classifiedBin = null;
  triggerBuzzer(true);
  updateLcdText('FAULT! AUTO-HOME');
  setStatusText('🚨 FAULT DETECTED — ডাবল বিপ (GPIO 25) ও ওয়াচডগ সেফ অটো-হোম রিকভারি চলছে!', true);
}

function updateFsm(dtSec, nowMs) {
  if (!sim.pwrLogic) return;

  sim.stateElapsed += dtSec * 1000;

  switch (sim.fsm) {
    case 'IDLE': {
      stepServosSmooth(nowMs);
      if (sim.autoDemo && sim.stateElapsed > 850) {
        const nextId = sim.autoQueue[sim.autoIdx % sim.autoQueue.length];
        sim.autoIdx++;
        dropWasteOnPad(nextId);
      }
      break;
    }

    case 'SENSE': {
      // 500 ms stabilization + 10x ADC & HX711 averaging
      if (sim.stateElapsed >= 650) {
        const isMetal = sim.activePreset.metal && sim.pwr12v;
        const isWet = sim.activePreset.moistureAdc >= sim.wetThreshold;
        const isGlass = sim.mode4Bin && sim.activePreset.weightG >= sim.glassThresholdG;

        // STRICT PRIORITY DECISION CHAIN (PDF Section 3):
        // P1 Metal -> P2 Wet -> P3 Glass (if 4-Bin) -> P4 Dry
        let cls = 'DRY', binNum = 4, angle = 170, reason = 'Default Dry (কোনো সেন্সর ট্রিগার হয়নি)';
        if (isMetal) {
          cls = 'METAL'; binNum = 1; angle = 40;
          reason = isWet
            ? 'Priority 1 METAL জিতেছে (Wet Metal হলেও LJ12A3 সর্বোচ্চ প্রায়োরিটি!)'
            : 'Priority 1: LJ12A3 ইন্ডাক্টিভ মেটাল শনাক্ত (GPIO 26)';
        } else if (isWet) {
          cls = 'WET'; binNum = 2; angle = 85;
          reason = `Priority 2: Moisture 10× Avg (${sim.activePreset.moistureAdc} ≥ ${sim.wetThreshold})`;
        } else if (isGlass) {
          cls = 'GLASS'; binNum = 3; angle = 130;
          reason = `Priority 3: HX711 ওজন (${sim.activePreset.weightG}g ≥ ${sim.glassThresholdG}g)`;
        } else if (!sim.mode4Bin && sim.activePreset.weightG >= sim.glassThresholdG) {
          reason = '3-Bin মোড চালু — Glass বিন নিষ্ক্রিয়, তাই DRY (Bin 4) নির্বাচন';
        }

        sim.metalDetected = isMetal;
        sim.classifiedBin = cls;
        sim.classifiedAngle = angle;

        updateLcdText(`CLASS:${cls.padEnd(5, ' ')} ${String(angle).padStart(3, ' ')}d`);
        setStatusText(`3. PICK — ${cls} (Bin ${binNum}, ${angle}°) · ${reason}`);

        sim.fsm = 'PICK';
        sim.subStep = 0;
        setTargetPose(0, 44, 72, 30); // Approach above Sensing Pad
      }
      break;
    }

    case 'PICK': {
      if (!sim.pwrServo) {
        setStatusText('⚠️ +5V 4A Servo Rail বন্ধ! ESP32 ও LCD সচল আছে (Dual-Rail Isolation প্রুফ), সার্ভো চালু করুন।', true);
        return;
      }
      if (stepServosSmooth(nowMs)) {
        if (sim.subStep === 0) {
          sim.subStep = 1;
          updateLcdText('PICK: GRABBING..');
          setTargetPose(0, 58, 72, 30); // Dip onto item
        } else if (sim.subStep === 1) {
          sim.subStep = 2;
          setTargetPose(0, 58, 72, 118); // Close SG90 gripper
        } else if (sim.subStep === 2) {
          wasteAttachedToGripper = true;
          sim.irDetected = false;
          sim.weightG = 0;
          sim.metalDetected = false;
          sim.moistureAdc = 380;
          sim.subStep = 3;
          setTargetPose(0, 28, 76, 118); // Smooth lift
        } else {
          sim.fsm = 'PLACE';
          sim.subStep = 0;
          const bIdx = { METAL: 1, WET: 2, GLASS: 3, DRY: 4 }[sim.classifiedBin];
          updateLcdText(`PLACE: B${bIdx} (${String(sim.classifiedAngle).padStart(3, ' ')})`);
          setStatusText(`4. PLACE — PCA9685 CH0 স্মুথলি ${sim.classifiedAngle}° কোণে ঘুরছে → Bin ${bIdx} (${sim.classifiedBin})`);
          setTargetPose(sim.classifiedAngle, 28, 76, 118);
        }
      }
      break;
    }

    case 'PLACE': {
      if (!sim.pwrServo) return;
      if (stepServosSmooth(nowMs)) {
        const ang = sim.classifiedAngle;
        if (sim.subStep === 0) {
          sim.subStep = 1;
          setTargetPose(ang, 48, 68, 118); // Lower over bin mouth
        } else if (sim.subStep === 1) {
          sim.subStep = 2;
          setTargetPose(ang, 48, 68, 30); // Open gripper -> drop item!
          if (activeWasteMesh && wasteAttachedToGripper) {
            wasteAttachedToGripper = false;
            const bObj = binObjects[sim.classifiedBin];
            const stackOffset = Math.min(bObj.droppedMeshes.length, 5) * 0.14;
            fallingItem = {
              mesh: activeWasteMesh,
              velY: 0,
              floorY: 0.24 + stackOffset,
              targetBin: bObj,
            };
            activeWasteMesh = null;
          }
        } else if (sim.subStep === 2) {
          sim.subStep = 3;
          setTargetPose(ang, 26, 78, 30); // Lift clear of bin rim
        } else {
          sim.fsm = 'UPDATE';
          sim.subStep = 0;
        }
      }
      break;
    }

    case 'UPDATE': {
      if (sim.subStep === 0) {
        const k = sim.classifiedBin.toLowerCase();
        sim.counts[k] = (sim.counts[k] || 0) + 1;
        saveNvs(sim.counts);
        redrawBinBadge(sim.classifiedBin);
        syncCounterCards();
        updateLcdText(`DONE: ${sim.classifiedBin.padEnd(5, ' ')} OK!`);
        triggerBuzzer(false);
        setStatusText(`5. UPDATE — NVS ফ্ল্যাশে ${sim.classifiedBin} কাউন্ট সেভ হয়েছে, ১× বিপ ও Home পজিশনে ফিরছে...`);
        setTargetPose(0, 16, 86, 30);
        sim.subStep = 1;
      } else {
        if (stepServosSmooth(nowMs)) {
          sim.fsm = 'IDLE';
          sim.stateElapsed = 0;
          sim.classifiedBin = null;
          updateLcdText('READY: PLACE OBJ');
          setStatusText('প্রস্তুত (1. IDLE · Home 0°) — পরবর্তী ওয়েস্ট আইটেমের জন্য অপেক্ষমাণ।');
        }
      }
      break;
    }

    case 'FAULT': {
      if (sim.subStep === 0) {
        setTargetPose(0, 16, 86, 30);
        sim.subStep = 1;
      } else if (stepServosSmooth(nowMs) && sim.stateElapsed > 1300) {
        sim.fsm = 'IDLE';
        sim.stateElapsed = 0;
        sim.irDetected = false;
        sim.metalDetected = false;
        sim.weightG = 0;
        sim.moistureAdc = 380;
        updateLcdText('RECOVERED: READY');
        setStatusText('✅ WDT সেফ রিকভারি সম্পন্ন — আর্ম Home পজিশনে ফিরে এসেছে।');
      }
      break;
    }
  }
}

// ============================================================================
//  12. CAMERA PRESETS & TWEENING
// ============================================================================
const CAM_PRESETS = {
  bench: { pos: [-0.6, 7.6, 10.6], tgt: [-0.1, 0.9, 0.35] },
  arm:   { pos: [1.85, 4.4, 7.2],  tgt: [1.85, 1.5, 0.5] },
  pad:   { pos: [1.85, 2.5, 6.2],  tgt: [1.85, 0.55, 2.9] },
  mcu:   { pos: [-3.9, 4.6, 4.7],  tgt: [-3.9, 0.45, 0.45] },
  lcd:   { pos: [-3.3, 3.1, 2.2],  tgt: [-3.4, 0.78, -1.55] },
  bins:  { pos: [6.8, 5.2, 3.4],   tgt: [3.2, 0.7, 0.1] },
  power: { pos: [-2.6, 2.9, 5.2],  tgt: [-3.1, 0.55, 2.0] },
};

let camTween = null;
function flyCamera(presetKey) {
  const p = CAM_PRESETS[presetKey];
  if (!p) return;
  document.querySelectorAll('.cam-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.cam === presetKey);
  });
  camTween = {
    startPos: camera.position.clone(),
    endPos: new THREE.Vector3(...p.pos),
    startTgt: controls.target.clone(),
    endTgt: new THREE.Vector3(...p.tgt),
    t: 0,
  };
}

// ============================================================================
//  13. OSCILLOSCOPE WAVEFORM RENDERER (PWM0 · ADC34 · HX711)
// ============================================================================
const scopeCanvas = document.getElementById('scope-canvas');
const scopeCtx = scopeCanvas.getContext('2d');
const SCOPE_LEN = 120;
const histPwm = new Array(SCOPE_LEN).fill(0);
const histAdc = new Array(SCOPE_LEN).fill(0.1);
const histWt = new Array(SCOPE_LEN).fill(0);

function drawScope(t) {
  const w = scopeCanvas.width, h = scopeCanvas.height;
  scopeCtx.fillStyle = '#070d19';
  scopeCtx.fillRect(0, 0, w, h);

  // Subtle graticule grid
  scopeCtx.strokeStyle = 'rgba(56,189,248,0.1)';
  scopeCtx.lineWidth = 1;
  for (let x = 0; x < w; x += 32) {
    scopeCtx.beginPath(); scopeCtx.moveTo(x, 0); scopeCtx.lineTo(x, h); scopeCtx.stroke();
  }
  for (let y = 0; y < h; y += 22) {
    scopeCtx.beginPath(); scopeCtx.moveTo(0, y); scopeCtx.lineTo(w, y); scopeCtx.stroke();
  }

  // Push live sample
  const duty = 0.27 + (sim.cur.base / 180) * 0.65;
  const phase = (t * 8.5) % 1;
  histPwm.push(sim.pwrLogic && sim.pwrServo ? (phase < duty ? 1 : 0) : 0);
  histPwm.shift();

  const adcNorm = sim.pwrLogic ? Math.min(1, (sim.moistureAdc + (Math.random() - 0.5) * 45) / 4095) : 0;
  histAdc.push(adcNorm);
  histAdc.shift();

  const wtNorm = sim.pwrLogic ? Math.min(1, (sim.weightG + (Math.random() - 0.5) * 2) / 160) : 0;
  histWt.push(wtNorm);
  histWt.shift();

  const plotTrace = (arr, color, yTop, bandH) => {
    scopeCtx.strokeStyle = color;
    scopeCtx.lineWidth = 1.6;
    scopeCtx.beginPath();
    arr.forEach((v, i) => {
      const x = (i / (SCOPE_LEN - 1)) * w;
      const y = yTop + bandH - v * bandH;
      if (i === 0) scopeCtx.moveTo(x, y);
      else scopeCtx.lineTo(x, y);
    });
    scopeCtx.stroke();
  };

  plotTrace(histPwm, '#f59e0b', 6, 20);
  plotTrace(histAdc, '#38bdf8', 33, 21);
  plotTrace(histWt, '#a855f7', 61, 21);
}

// ============================================================================
//  14. UI BINDINGS, INSPECTOR & SCHEMATIC VIEW SWITCHER
// ============================================================================
function syncCounterCards() {
  document.getElementById('cnt-metal').textContent = sim.counts.metal;
  document.getElementById('cnt-wet').textContent = sim.counts.wet;
  document.getElementById('cnt-glass').textContent = sim.counts.glass;
  document.getElementById('cnt-dry').textContent = sim.counts.dry;
  document.getElementById('hud-nvs').textContent = `M:${sim.counts.metal} W:${sim.counts.wet} G:${sim.counts.glass} D:${sim.counts.dry}`;
}

function setLed(id, on) {
  const orb = document.querySelector(`#${id} .orb`);
  if (orb) orb.classList.toggle('on', !!on);
}

function syncHudAndLeds() {
  const pwrDot = document.getElementById('top-pwr-dot');
  pwrDot.classList.toggle('on', sim.pwrLogic);

  const fsmIdx = { IDLE: '1. IDLE', SENSE: '2. SENSE', PICK: '3. PICK', PLACE: '4. PLACE', UPDATE: '5. UPDATE', FAULT: 'FAULT!' }[sim.fsm];
  const hudFsm = document.getElementById('hud-fsm');
  hudFsm.textContent = sim.pwrLogic ? fsmIdx : 'PWR OFF';
  hudFsm.className = 'hud-val ' + (sim.fsm === 'FAULT' || !sim.pwrLogic ? 'red' : 'cyan');

  const hudMat = document.getElementById('hud-mat');
  hudMat.textContent = sim.classifiedBin ? `${sim.classifiedBin} (${sim.classifiedAngle}°)` : (sim.irDetected ? 'SENSING...' : 'READY');
  const matClass = { METAL: 'amber', WET: 'cyan', GLASS: 'purple', DRY: 'accent' }[sim.classifiedBin] || '';
  hudMat.className = 'hud-val ' + matClass;

  const gripTxt = sim.cur.grip > 75 ? 'CLOSED' : 'OPEN';
  document.getElementById('hud-angles').textContent = `${sim.cur.base.toFixed(1)}° · ${gripTxt}`;
  document.getElementById('hud-sensors').textContent = `ADC:${Math.round(sim.moistureAdc)} · ${Math.round(sim.weightG)}g`;

  document.querySelectorAll('#fsm-pipeline .fsm-pill').forEach((p) => {
    p.classList.toggle('active', sim.pwrLogic && p.dataset.fsm === sim.fsm);
  });

  // 12 Hardware LEDs
  setLed('led-pwr5v', sim.pwrLogic);
  setLed('led-srv5v', sim.pwrServo);
  setLed('led-aux12v', sim.pwr12v);
  setLed('led-i2c', sim.pwrLogic);
  setLed('led-ir', sim.pwrLogic && sim.irDetected);
  setLed('led-lj12', sim.pwrLogic && sim.pwr12v && sim.metalDetected);
  setLed('led-moist', sim.pwrLogic && sim.moistureAdc >= sim.wetThreshold);
  setLed('led-hx', sim.pwrLogic && sim.mode4Bin && sim.weightG >= sim.glassThresholdG);
  setLed('led-b1', sim.pwrLogic && sim.classifiedBin === 'METAL');
  setLed('led-b2', sim.pwrLogic && sim.classifiedBin === 'WET');
  setLed('led-b3', sim.pwrLogic && sim.classifiedBin === 'GLASS');
  setLed('led-b4', sim.pwrLogic && sim.classifiedBin === 'DRY');
}

function renderInspector(partKey) {
  const data = COMPONENTS[partKey] || COMPONENTS.ESP32;
  sim.selectedPart = partKey;

  document.querySelectorAll('.part-chip').forEach((c) => {
    c.classList.toggle('active', c.dataset.part === partKey);
  });

  const detail = document.getElementById('inspector-detail');
  detail.innerHTML = `
    <div class="insp-title">${data.name}</div>
    <div class="insp-role">${data.role}</div>
    <div class="fix-box"><strong>Engineering &amp; Safety Note:</strong> ${data.note}</div>
    <ul class="pin-list">
      ${data.pins.map(([pin, desc]) => `<li><code>${pin}</code><span>${desc}</span></li>`).join('')}
    </ul>
  `;
}

function initInspectorChips() {
  const wrap = document.getElementById('part-chips');
  wrap.innerHTML = '';
  Object.entries(COMPONENTS).forEach(([key, cfg]) => {
    const btn = document.createElement('button');
    btn.className = 'part-chip' + (cfg.safety ? ' safety-tag' : '');
    btn.dataset.part = key;
    btn.textContent = cfg.chip;
    btn.addEventListener('click', () => {
      renderInspector(key);
      if (cfg.cam && sim.viewMode === '3d') flyCamera(cfg.cam);
    });
    wrap.appendChild(btn);
  });
  renderInspector('ESP32');
}

function switchTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    const act = b.dataset.tab === tabId;
    b.classList.toggle('active', act);
    b.setAttribute('aria-selected', act);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabId}`);
  });
}

function setViewMode(mode) {
  sim.viewMode = mode;
  const is3d = mode === '3d';
  document.getElementById('canvas-wrap').classList.toggle('hidden', !is3d);
  document.getElementById('schematic-pane').classList.toggle('hidden', is3d);
  document.getElementById('btn-view-3d').classList.toggle('active', is3d);
  document.getElementById('btn-view-schematic').classList.toggle('active', !is3d);
  document.getElementById('btn-view-3d').setAttribute('aria-selected', is3d);
  document.getElementById('btn-view-schematic').setAttribute('aria-selected', !is3d);
  if (is3d) handleResize();
}

function syncAutoBtn() {
  const b = document.getElementById('btn-auto');
  b.classList.toggle('running', sim.autoDemo);
  b.textContent = sim.autoDemo ? '⏸ STOP AUTO' : '▶ AUTO DEMO';
}

// Inline Schematic Zoom Controls
let schZoom = 100;
function applySchZoom(z) {
  schZoom = Math.max(60, Math.min(280, z));
  document.getElementById('sch-img').style.width = `${schZoom}%`;
  document.getElementById('sch-zoom-val').textContent = `${schZoom}%`;
}

// Modal Schematic Zoom Controls
let modalZoom = 100;
function applyModalZoom(z) {
  modalZoom = Math.max(60, Math.min(280, z));
  document.getElementById('modal-sch-img').style.width = `${modalZoom}%`;
  document.getElementById('modal-zoom-val').textContent = `${modalZoom}%`;
}

function openSchematicModal() {
  document.getElementById('schematic-modal').classList.remove('hidden');
}

function closeSchematicModal() {
  document.getElementById('schematic-modal').classList.add('hidden');
}

// Wire all DOM events
document.querySelectorAll('.tab-btn').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
document.querySelectorAll('.cam-btn').forEach((b) => b.addEventListener('click', () => flyCamera(b.dataset.cam)));
document.querySelectorAll('.waste-btn').forEach((b) => b.addEventListener('click', () => dropWasteOnPad(b.dataset.drop)));

document.getElementById('btn-view-3d').addEventListener('click', () => setViewMode('3d'));
document.getElementById('btn-view-schematic').addEventListener('click', () => setViewMode('schematic'));
document.getElementById('sch-back-3d').addEventListener('click', () => setViewMode('3d'));

document.getElementById('sch-zoom-in').addEventListener('click', () => applySchZoom(schZoom + 25));
document.getElementById('sch-zoom-out').addEventListener('click', () => applySchZoom(schZoom - 25));
document.getElementById('sch-zoom-fit').addEventListener('click', () => applySchZoom(100));

document.getElementById('btn-schematic-modal').addEventListener('click', openSchematicModal);
document.getElementById('btn-proof-fullscreen').addEventListener('click', openSchematicModal);
document.getElementById('btn-close-modal').addEventListener('click', closeSchematicModal);
document.getElementById('modal-zoom-in').addEventListener('click', () => applyModalZoom(modalZoom + 25));
document.getElementById('modal-zoom-out').addEventListener('click', () => applyModalZoom(modalZoom - 25));
document.getElementById('modal-zoom-fit').addEventListener('click', () => applyModalZoom(100));
document.getElementById('schematic-modal').addEventListener('click', (e) => {
  if (e.target.id === 'schematic-modal') closeSchematicModal();
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSchematicModal();
});

document.getElementById('btn-safety').addEventListener('click', (e) => {
  sim.showSafety = !sim.showSafety;
  e.currentTarget.classList.toggle('active', sim.showSafety);
  safetyRings.forEach((r) => (r.mesh.visible = sim.showSafety));
});

document.getElementById('btn-wires').addEventListener('click', (e) => {
  sim.showWires = !sim.showWires;
  e.currentTarget.classList.toggle('active', sim.showWires);
  wireGroup.visible = sim.showWires;
});

document.getElementById('btn-explode').addEventListener('click', (e) => {
  sim.exploded = !sim.exploded;
  e.currentTarget.classList.toggle('active', sim.exploded);
});

// Power & Mode Toggles
document.getElementById('sw-pwr-logic').addEventListener('change', (e) => {
  sim.pwrLogic = e.target.checked;
  if (!sim.pwrLogic) {
    sim.autoDemo = false;
    syncAutoBtn();
    setStatusText('⏻ +5V Logic পাওয়ার বন্ধ — ESP32 ও LCD স্লিপ/অফ অবস্থায় (NVS ডেটা নিরাপদ)।');
  } else {
    sim.fsm = 'IDLE';
    setTargetPose(0, 16, 86, 30);
    setStatusText('✅ বুট সম্পন্ন — NVS কাউন্ট লোড হয়েছে এবং আর্ম অটো-হোমে প্রস্তুত।');
  }
  updateLcdText(sim.pwrLogic ? 'READY: PLACE OBJ' : '');
});

document.getElementById('sw-pwr-servo').addEventListener('change', (e) => {
  sim.pwrServo = e.target.checked;
  if (!sim.pwrServo) {
    setStatusText('⚡ +5V 4A Servo Rail অফ — ESP32 লজিক ও LCD সচল আছে (ডুয়াল-রেইল আইসোলেশন)।');
  } else {
    setStatusText('✅ +5V 4A–5A এক্সটার্নাল সার্ভো রেল সচল হয়েছে।');
  }
});

document.getElementById('sw-pwr-12v').addEventListener('change', (e) => {
  sim.pwr12v = e.target.checked;
});

document.getElementById('sw-mode-4bin').addEventListener('change', (e) => {
  sim.mode4Bin = e.target.checked;
  redrawBinBadge('GLASS');
  updateLcdText(sim.lcdLine1.trim() || 'READY: PLACE OBJ');
  setStatusText(
    sim.mode4Bin
      ? '✅ 4-Bin Mode চালু — HX711 Load Cell দিয়ে Glass (Bin 3, 130°) আলাদা করা হবে।'
      : 'ℹ️ 3-Bin Mode চালু — Metal (40°), Wet (85°), Dry (170°); Glass বিন বাইপাস।'
  );
});

document.getElementById('sw-sound').addEventListener('change', (e) => {
  sim.soundOn = e.target.checked;
});

document.getElementById('btn-auto').addEventListener('click', () => {
  if (!sim.pwrLogic) return;
  sim.autoDemo = !sim.autoDemo;
  syncAutoBtn();
  if (sim.autoDemo && sim.fsm === 'IDLE') {
    sim.stateElapsed = 900;
  }
});

document.getElementById('btn-fault').addEventListener('click', triggerFaultDemo);

document.getElementById('btn-reset-nvs').addEventListener('click', () => {
  sim.counts = { metal: 0, wet: 0, glass: 0, dry: 0 };
  saveNvs(sim.counts);
  clearDroppedTrash();
  Object.keys(binObjects).forEach(redrawBinBadge);
  syncCounterCards();
  updateLcdText('NVS COUNTS RESET');
  triggerBuzzer(false);
  setStatusText('↺ ESP32 NVS ফ্ল্যাশের সব বিন কাউন্ট ০ করা হয়েছে।');
});

// Calibration sliders
document.getElementById('rng-wet-th').addEventListener('input', (e) => {
  sim.wetThreshold = Number(e.target.value);
  document.getElementById('val-wet-th').textContent = sim.wetThreshold;
});
document.getElementById('rng-glass-th').addEventListener('input', (e) => {
  sim.glassThresholdG = Number(e.target.value);
  document.getElementById('val-glass-th').textContent = `${sim.glassThresholdG} g`;
});
document.getElementById('rng-speed').addEventListener('input', (e) => {
  sim.stepMs = Number(e.target.value);
  document.getElementById('val-speed').textContent = `${sim.stepMs} ms`;
});

// ============================================================================
//  15. 3D RAYCASTING CLICK INSPECTOR
// ============================================================================
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let downPos = { x: 0, y: 0 };

canvas.addEventListener('pointerdown', (e) => {
  downPos = { x: e.clientX, y: e.clientY };
});

canvas.addEventListener('pointerup', (e) => {
  const dist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
  if (dist > 6) return; // Dragged camera, not a click
  const rect = canvas.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(clickables, false);
  if (hits.length > 0 && hits[0].object.userData.partKey) {
    const partKey = hits[0].object.userData.partKey;
    switchTab('inspector');
    renderInspector(partKey);
  }
});

// ============================================================================
//  16. RESIZE & MAIN 60 FPS RENDER LOOP
// ============================================================================
function handleResize() {
  const w = canvasWrap.clientWidth || 800;
  const h = canvasWrap.clientHeight || 600;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
}
window.addEventListener('resize', handleResize);

const clock = new THREE.Clock();
let scopeAcc = 0;

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const elapsed = clock.elapsedTime;
  const nowMs = performance.now();

  // 1. Update 5-state FSM
  updateFsm(dt, nowMs);

  // 2. Apply 4-DOF Robotic Arm Servo Angles to 3D Hierarchy
  baseTurret.rotation.y = THREE.MathUtils.degToRad(sim.cur.base);
  const shRad = THREE.MathUtils.degToRad(sim.cur.shoulder);
  const elRad = THREE.MathUtils.degToRad(sim.cur.elbow);
  shoulderJoint.rotation.x = shRad;
  elbowJoint.rotation.x = elRad;
  // Counter-rotate wrist so SG90 gripper stays vertically plumb above Sensing Pad & Bins!
  wristGroup.rotation.x = -(shRad + elRad);

  // Animate dual gripper claws (30 deg = open, 118 deg = closed)
  const closeFrac = THREE.MathUtils.clamp((sim.cur.grip - 30) / 88, 0, 1);
  leftJawPivot.position.x = THREE.MathUtils.lerp(-0.22, -0.11, closeFrac);
  rightJawPivot.position.x = THREE.MathUtils.lerp(0.22, 0.11, closeFrac);
  leftJawPivot.rotation.z = THREE.MathUtils.lerp(-0.22, 0.08, closeFrac);
  rightJawPivot.rotation.z = THREE.MathUtils.lerp(0.22, -0.08, closeFrac);

  // Track waste object inside gripper jaws when lifted!
  if (activeWasteMesh && wasteAttachedToGripper) {
    const wp = new THREE.Vector3();
    gripHoldPoint.getWorldPosition(wp);
    activeWasteMesh.position.copy(wp);
    activeWasteMesh.rotation.y = baseTurret.rotation.y;
  }

  // Gravity drop animation into target bin
  if (fallingItem) {
    fallingItem.velY -= 16 * dt;
    fallingItem.mesh.position.y += fallingItem.velY * dt;
    if (fallingItem.mesh.position.y <= fallingItem.floorY) {
      fallingItem.mesh.position.y = fallingItem.floorY;
      // Slight organic jitter inside bin
      const n = fallingItem.targetBin.droppedMeshes.length;
      fallingItem.mesh.position.x = fallingItem.targetBin.worldPos.x + Math.sin(n * 2.1) * 0.16;
      fallingItem.mesh.position.z = fallingItem.targetBin.worldPos.z + Math.cos(n * 1.7) * 0.16;
      fallingItem.targetBin.droppedMeshes.push(fallingItem.mesh);
      // Keep max 6 visible items per bin for crisp look
      if (fallingItem.targetBin.droppedMeshes.length > 6) {
        const old = fallingItem.targetBin.droppedMeshes.shift();
        scene.remove(old);
      }
      fallingItem = null;
    }
  }

  // 3. Smooth Explode Assembly Animation
  explodeItems.forEach((item) => {
    const targetY = item.baseY + (sim.exploded ? item.dy : 0);
    item.obj.position.y = THREE.MathUtils.lerp(item.obj.position.y, targetY, Math.min(1, dt * 8));
  });

  // 4. Visual Hardware LEDs, Wet Sheen, Bin Glow & Buzzer Sound Ripple
  espPwrLed.material.emissiveIntensity = sim.pwrLogic ? 1.3 : 0.02;
  espActLed.material.emissiveIntensity = sim.pwrLogic ? (sim.fsm !== 'IDLE' ? 1.2 + Math.sin(elapsed * 14) * 0.6 : 0.25) : 0.02;
  psuLed5.material.emissiveIntensity = sim.pwrServo ? 1.3 : 0.02;
  psuLed12.material.emissiveIntensity = sim.pwr12v ? 1.3 : 0.02;

  irStatusLed.material.emissiveIntensity = sim.pwrLogic && sim.irDetected ? 1.8 : 0.08;
  irBeam.material.opacity = sim.pwrLogic ? (sim.irDetected ? 0.65 : 0.16) : 0;
  ljLed.material.emissiveIntensity = sim.pwrLogic && sim.pwr12v && sim.metalDetected ? 2.0 : 0.05;
  wetSheen.material.opacity = THREE.MathUtils.lerp(
    wetSheen.material.opacity,
    sim.moistureAdc >= sim.wetThreshold ? 0.45 : 0,
    Math.min(1, dt * 6)
  );

  // Highlight active sorting bin
  Object.entries(binObjects).forEach(([key, b]) => {
    const active = sim.pwrLogic && sim.classifiedBin === key;
    b.rimMat.emissiveIntensity = active ? 0.75 + Math.sin(elapsed * 8) * 0.25 : 0.16;
    b.glowRing.material.opacity = active ? 0.62 : 0.12;
  });

  // Buzzer Ripple Ring
  if (sim.buzzerPulse > 0) {
    sim.buzzerPulse = Math.max(0, sim.buzzerPulse - dt * 1.6);
    const s = 1 + (1.8 - sim.buzzerPulse) * 1.4;
    bzRipple.scale.set(s, s, 1);
    bzRipple.material.color.setHex(sim.buzzerColor);
    bzRipple.material.opacity = Math.min(0.85, sim.buzzerPulse);
  } else {
    bzRipple.material.opacity = 0;
  }

  // Pulse Safety & Isolation highlight rings
  if (sim.showSafety) {
    safetyRings.forEach((r) => {
      const pulse = 1 + Math.sin(elapsed * 3.2 + r.phase) * 0.04;
      r.mesh.scale.set(pulse, pulse, 1);
      r.mesh.material.opacity = 0.48 + Math.sin(elapsed * 3.2 + r.phase) * 0.22;
    });
  }

  // 5. Smooth Camera Preset Tween
  if (camTween) {
    camTween.t = Math.min(1, camTween.t + dt * 2.4);
    const ease = 1 - Math.pow(1 - camTween.t, 3);
    camera.position.lerpVectors(camTween.startPos, camTween.endPos, ease);
    controls.target.lerpVectors(camTween.startTgt, camTween.endTgt, ease);
    if (camTween.t >= 1) camTween = null;
  }
  controls.update();

  // 6. Update HUD, LEDs & Scope (~30 Hz for scope)
  syncHudAndLeds();
  scopeAcc += dt;
  if (scopeAcc >= 0.033) {
    scopeAcc = 0;
    drawScope(elapsed);
  }

  if (sim.viewMode === '3d') {
    renderer.render(scene, camera);
  }
}

// ============================================================================
//  17. BOOT INITIALIZATION
// ============================================================================
initInspectorChips();
Object.keys(binObjects).forEach(redrawBinBadge);
syncCounterCards();
updateLcdText('READY: PLACE OBJ');
handleResize();
animate();
