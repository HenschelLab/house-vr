// HausYas WebXR viewer. Loads what vr/build_vr.py writes into assets/:
//   house.glb      the house (Draco), floors as nodes FLOOR_L0 / FLOOR_L1 / SITE
//   lm_*.webp      baked light, one atlas per group, log-encoded (decoded in the shader below)
//   manifest.json  atlas per object, decode constants, walkable surfaces, places, footprint
//   sky.hdr        the scene's sky
// Baked surfaces are drawn unlit (MeshBasicMaterial + lightMap): no real-time lights at all,
// which keeps a standalone headset at full frame rate. Plants carry their light in vertex colours.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { XRControllerModelFactory } from 'three/addons/webxr/XRControllerModelFactory.js';

const THREE_CDN = 'https://cdn.jsdelivr.net/npm/three@0.187.0/';
const ASSETS = new URLSearchParams(location.search).get('assets') || 'assets/';
const $ = (id) => document.getElementById(id);
const status = (t) => { $('status').textContent = t; };

// ------------------------------------------------------------ renderer, scene, rig
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.AgXToneMapping;          // the Blender scene uses AgX too
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
renderer.xr.setFoveation(0.5);
document.body.appendChild(renderer.domElement);
document.body.appendChild(VRButton.createButton(renderer));

const scene = new THREE.Scene();
// The rig is "where you stand": teleporting and turning move the rig; in VR the headset
// moves the camera inside it, on the desktop the camera sits at eye height.
const rig = new THREE.Group();
scene.add(rig);
const camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.03, 1500);
camera.rotation.order = 'YXZ';
camera.position.set(0, 1.6, 0);
rig.add(camera);
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
renderer.xr.addEventListener('sessionend', () => { camera.position.set(0, 1.6, 0); camera.rotation.set(0, 0, 0); });

// ------------------------------------------------------------ load
status('Loading manifest…');
const man = await (await fetch(ASSETS + 'manifest.json')).json();

if (man.sky) {
  status('Loading sky…');
  const hdr = await new HDRLoader().loadAsync(ASSETS + man.sky.file);
  hdr.mapping = THREE.EquirectangularReflectionMapping;
  scene.background = hdr;
  scene.backgroundIntensity = man.sky.strength;
  scene.backgroundRotation.y = man.sky.rotation_z;
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromEquirectangular(hdr).texture;   // reflections in glass and mirrors
  scene.environmentRotation.y = man.sky.rotation_z;
}

status('Loading light maps…');
const texLoader = new THREE.TextureLoader();
const atlases = {};
await Promise.all(Object.entries(man.atlases).map(async ([g, a]) => {
  const t = await texLoader.loadAsync(ASSETS + a.file);
  t.flipY = false;                  // glTF UV convention
  t.channel = 1;                    // second UV map (TEXCOORD_1 = Blender 'LM')
  t.colorSpace = THREE.NoColorSpace;
  t.anisotropy = 4;
  atlases[g] = { ...a, tex: t };
}));

const draco = new DRACOLoader().setDecoderPath(THREE_CDN + 'examples/jsm/libs/draco/gltf/');
const gltf = await new GLTFLoader().setDRACOLoader(draco).loadAsync(ASSETS + 'house.glb', (e) => {
  if (e.total) status(`Loading house… ${Math.round(100 * e.loaded / e.total)}%`);
});
const house = gltf.scene;
scene.add(house);

// ------------------------------------------------------------ materials
const LM_LINE = 'vec4 lightMapTexel = texture2D( lightMap, vLightMapUv );';
const num = (x) => x.toPrecision(8);
const matCache = new Map();
let decodePatched = 0;

function owner(o) {                 // the Blender object a (sub)mesh came from
  for (let n = o; n; n = n.parent) {
    if (n.name in man.objects || man.walkable.includes(n.name) || man.occluders.includes(n.name)) return n.name;
    if (n.parent === house) return n.name;
  }
  return o.name;
}

function tinted(m, src) {
  const t = man.tints && man.tints[src.name];
  if (Array.isArray(t)) m.color.multiply(new THREE.Color(t[0], t[1], t[2]));
  return m;
}

function alphaFrom(src, m) {
  if (src.transparent && src.map) { m.alphaTest = 0.5; m.transparent = false; }     // leaves: clip, no sorting
  else if (src.alphaTest) m.alphaTest = src.alphaTest;
  else if (src.transparent) { m.transparent = true; m.opacity = src.opacity; m.depthWrite = false; }
}

function lightmapped(src, g) {
  const key = src.uuid + '|' + g;
  if (matCache.has(key)) return matCache.get(key);
  const a = atlases[g];
  const m = new THREE.MeshBasicMaterial({
    name: src.name, map: src.map || null, color: src.color.clone(), side: src.side,
    lightMap: a.tex, lightMapIntensity: Math.PI,     // baked value is irradiance / pi
  });
  tinted(m, src);
  alphaFrom(src, m);
  m.onBeforeCompile = (sh) => {
    const before = sh.fragmentShader;
    sh.fragmentShader = before.replace(LM_LINE,
      `${LM_LINE}\n\tlightMapTexel.rgb = ${num(a.k)} * ( exp2( lightMapTexel.rgb * ${num(a.L)} ) - 1.0 );`);
    if (sh.fragmentShader !== before) decodePatched++;
    else console.warn('light-map decode not applied: three.js shader changed');
  };
  m.customProgramCacheKey = () => 'hy-lm-' + g;
  matCache.set(key, m);
  return m;
}

function vegetation(src) {
  const key = src.uuid + '|veg';
  if (matCache.has(key)) return matCache.get(key);
  const m = new THREE.MeshBasicMaterial({
    name: src.name, map: src.map || null, color: src.color.clone().multiplyScalar(man.veg_scale),
    vertexColors: true, side: THREE.DoubleSide,
  });
  alphaFrom(src, m);
  if (src.map && !m.alphaTest) m.alphaTest = 0.5;
  matCache.set(key, m);
  return m;
}

const occluders = [], walkSet = new Set(man.walkable), occSet = new Set(man.occluders);
let tris = 0;
house.traverse((o) => {
  if (!o.isMesh) return;
  const name = owner(o);
  const g = man.objects[name];
  const swap = (fn) => { o.material = Array.isArray(o.material) ? o.material.map(fn) : fn(o.material); };
  swap((src) => {
    const kind = man.materials[src.name] || 'opaque';
    if (kind === 'glass' || kind === 'sheer') { src.depthWrite = false; return src; }
    if (kind === 'emit' || kind === 'mirror') return src;
    if (g && atlases[g]) return lightmapped(src, g);
    if (o.geometry.attributes.color) return vegetation(src);
    return src;                                                        // lit by the sky only
  });
  if (occSet.has(name)) { occluders.push(o); o.userData.owner = name; }
  tris += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3;
});
const floors = Object.fromEntries(man.floors.map((n) => [n, house.getObjectByName(n)]));

// ------------------------------------------------------------ teleporting
const raycaster = new THREE.Raycaster();
raycaster.far = 40;
const marker = new THREE.Mesh(new THREE.RingGeometry(0.18, 0.24, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0x7fd4ff, toneMapped: false }));
marker.visible = false;
scene.add(marker);

function shown(o) { for (let n = o; n; n = n.parent) if (!n.visible) return false; return true; }

function probe(origin, dir) {
  raycaster.set(origin, dir);
  const hit = raycaster.intersectObjects(occluders, false).find((h) => shown(h.object));
  if (!hit || !walkSet.has(hit.object.userData.owner) || !hit.face) return null;
  const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
  return n.y > 0.7 ? hit.point : null;
}

const _v = new THREE.Vector3(), _q = new THREE.Quaternion();
function teleportTo(p) {            // put the head, not the rig origin, over the target
  camera.getWorldPosition(_v);
  _v.sub(rig.position);
  rig.position.set(p.x - _v.x, p.y, p.z - _v.z);
}

function snapTurn(angle) {          // turn around the head
  const head = camera.getWorldPosition(new THREE.Vector3());
  rig.position.sub(head).applyAxisAngle(THREE.Object3D.DEFAULT_UP, angle).add(head);
  rig.rotation.y += angle;
}

let spawnIndex = 0;
function goSpawn(i) {
  spawnIndex = (i + man.spawns.length) % man.spawns.length;
  const s = man.spawns[spawnIndex];
  const headYaw = renderer.xr.isPresenting ? new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ').y : 0;
  rig.rotation.set(0, s.yaw - headYaw, 0);
  if (!renderer.xr.isPresenting) camera.rotation.x = 0;
  rig.updateMatrixWorld(true);
  teleportTo(new THREE.Vector3(...s.pos));
  status(s.name);
}

function toggleUpper() {
  const f = floors.FLOOR_L1;
  if (!f) return;
  f.visible = !f.visible;
  $('upper').textContent = (f.visible ? 'Hide' : 'Show') + ' upper floor (U)';
}

// ------------------------------------------------------------ VR controllers
const factory = new XRControllerModelFactory();
const controllers = [];
for (let i = 0; i < 2; i++) {
  const c = renderer.xr.getController(i);
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]),
    new THREE.LineBasicMaterial({ color: 0x7fd4ff, toneMapped: false }));
  line.scale.z = 5;
  line.visible = false;
  c.add(line);
  c.userData = { line, prev: [] };
  c.addEventListener('connected', (e) => { c.userData.input = e.data; line.visible = e.data.targetRayMode === 'tracked-pointer'; });
  c.addEventListener('disconnected', () => { c.userData.input = null; line.visible = false; });
  c.addEventListener('selectstart', () => { c.userData.aiming = true; });
  c.addEventListener('selectend', () => {
    c.userData.aiming = false;
    if (marker.visible && marker.userData.by === c) teleportTo(marker.position);
    marker.visible = false;
  });
  rig.add(c);
  const grip = renderer.xr.getControllerGrip(i);
  grip.add(factory.createControllerModel(grip));
  rig.add(grip);
  controllers.push(c);
}

function pollControllers() {
  for (const c of controllers) {
    const ud = c.userData;
    if (ud.aiming) {
      c.getWorldPosition(_v);
      c.getWorldQuaternion(_q);
      const p = probe(_v.clone(), new THREE.Vector3(0, 0, -1).applyQuaternion(_q));
      marker.visible = !!p;
      marker.userData.by = c;
      if (p) marker.position.copy(p).y += 0.01;
    }
    const gp = ud.input && ud.input.gamepad;
    if (!gp) continue;
    const x = gp.axes[2] ?? gp.axes[0] ?? 0;
    if (Math.abs(x) > 0.7 && !ud.turned) { snapTurn(x > 0 ? -Math.PI / 6 : Math.PI / 6); ud.turned = true; }
    if (Math.abs(x) < 0.3) ud.turned = false;
    const pressed = (b) => !!(gp.buttons[b] && gp.buttons[b].pressed);
    if (pressed(4) && !ud.prev[4]) toggleUpper();                 // A / X
    if (pressed(5) && !ud.prev[5]) goSpawn(spawnIndex + 1);       // B / Y
    ud.prev = gp.buttons.map((b) => b.pressed);
  }
}

// ------------------------------------------------------------ desktop controls
const keys = new Set();
addEventListener('keydown', (e) => {
  keys.add(e.code);
  if (e.code === 'KeyU') toggleUpper();
  const d = e.code.match(/^Digit(\d)$/);
  if (d) goSpawn((+d[1] + 9) % 10);
});
addEventListener('keyup', (e) => keys.delete(e.code));
let drag = null;
renderer.domElement.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: 0 }; });
addEventListener('pointerup', (e) => {
  if (drag && drag.moved < 4) {                               // a click: jump to the floor under the cursor
    const ndc = new THREE.Vector2(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const p = probe(raycaster.ray.origin.clone(), raycaster.ray.direction.clone());
    if (p) teleportTo(p);
  }
  drag = null;
});
addEventListener('pointermove', (e) => {
  if (!drag || renderer.xr.isPresenting) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.moved += Math.abs(dx) + Math.abs(dy);
  drag.x = e.clientX; drag.y = e.clientY;
  rig.rotation.y -= dx * 0.004;
  camera.rotation.x = THREE.MathUtils.clamp(camera.rotation.x - dy * 0.004, -1.4, 1.4);
});

function walk(dt) {
  if (renderer.xr.isPresenting) return;
  const f = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
  const s = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
  if (!f && !s) return;
  const speed = (keys.has('ShiftLeft') ? 4 : 1.6) * dt, y = rig.rotation.y;
  rig.position.x += (-Math.sin(y) * f + Math.cos(y) * s) * speed;
  rig.position.z += (-Math.cos(y) * f - Math.sin(y) * s) * speed;
}

// ------------------------------------------------------------ exposure: indoors +1 stop, like the renders
function inside(p) {
  return p.y < man.inside_max_y + 0.3 && man.inside.some(([x0, z0, x1, z1]) => p.x > x0 && p.x < x1 && p.z > z0 && p.z < z1);
}
renderer.toneMappingExposure = man.exposure.outside;

// ------------------------------------------------------------ UI + loop
man.spawns.forEach((s, i) => {
  const b = document.createElement('button');
  b.textContent = `${(i + 1) % 10}  ${s.name}`;
  b.onclick = () => goSpawn(i);
  $('spawns').appendChild(b);
});
$('upper').onclick = toggleUpper;
goSpawn(Math.max(0, man.spawns.findIndex((s) => /garden wide/i.test(s.name))));
status(`${Math.round(tris / 1000)}k triangles · ${Object.keys(atlases).length} light maps · ready`);

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.1);
  walk(dt);
  pollControllers();
  const target = inside(camera.getWorldPosition(_v)) ? man.exposure.inside : man.exposure.outside;
  renderer.toneMappingExposure += (target - renderer.toneMappingExposure) * Math.min(1, dt * 2.5);
  renderer.render(scene, camera);
});
window.hy = { scene, camera, rig, man, goSpawn, toggleUpper, renderer, stats: () => ({ tris, decodePatched }) };
