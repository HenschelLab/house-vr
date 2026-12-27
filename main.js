// HausYas WebXR configurator (v2). Loads what vr/build/build.py writes into assets/:
//   shell.glb                architecture, site, plants, fixtures; floors as nodes FLOOR_L0 / FLOOR_L1 / SITE
//   furn/<room>__<opt>.glb   one furniture option of a room, loaded when first shown
//   lm/<atlas>__<comp>.webp  baked light per atlas and light component (daylight preset or lamp group)
//   finishes/*.webp          wall and floor finishes (on the metric UV map, 1 unit = 1 m)
//   manifest.json            atlases, rooms, options, finishes, lamps, walkable surfaces, places
// Baked surfaces are drawn unlit (MeshBasicMaterial + lightMap). The light map of each atlas is the
// sum of its light components for the chosen daylight and lamps, combined on the GPU (lightmaps.js).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { XRControllerModelFactory } from 'three/addons/webxr/XRControllerModelFactory.js';
import { LightMaps } from './lightmaps.js';
import { Configurator } from './configurator.js';
import { Menu } from './menu.js';

const THREE_CDN = 'https://cdn.jsdelivr.net/npm/three@0.187.0/';
const ASSETS = new URLSearchParams(location.search).get('assets') || 'assets/';
const $ = (id) => document.getElementById(id);
const status = (t) => { $('status').textContent = t; };

// ------------------------------------------------------------ renderer, scene, rig
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.AgXToneMapping;
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
renderer.xr.setFoveation(0.5);
document.body.appendChild(renderer.domElement);
document.body.appendChild(VRButton.createButton(renderer));

const scene = new THREE.Scene();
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
if (man.version !== 2) status('These assets are from the old build (v1): run vr/make_vr.py');
const lightmaps = new LightMaps(renderer, man, ASSETS);
const pmrem = new THREE.PMREMGenerator(renderer);
let skyBase = null;
if (man.sky) {
  status('Loading sky…');
  skyBase = await new HDRLoader().loadAsync(ASSETS + man.sky.file);
  skyBase.mapping = THREE.EquirectangularReflectionMapping;
  scene.backgroundRotation.y = man.sky.rotation_z;
  scene.environmentRotation.y = man.sky.rotation_z;
}

const draco = new DRACOLoader().setDecoderPath(THREE_CDN + 'examples/jsm/libs/draco/gltf/');
const gltfLoader = new GLTFLoader().setDRACOLoader(draco);
async function loadGLB(file, progress) {
  const g = await gltfLoader.loadAsync(ASSETS + file, progress);
  return g.scene;
}
const house = await loadGLB('shell.glb', (e) => { if (e.total) status(`Loading house… ${Math.round(100 * e.loaded / e.total)}%`); });
scene.add(house);
const floors = Object.fromEntries(man.floors.map((n) => [n, house.getObjectByName(n)]));

// ------------------------------------------------------------ materials
const LM_LINE = 'vec4 lightMapTexel = texture2D( lightMap, vLightMapUv );';
const matCache = new Map();
let decodePatched = 0;

function owner(o) {                 // the Blender object a (sub)mesh came from
  for (let n = o; n; n = n.parent) if (n.name in man.objects) return n.name;
  return o.name;
}

function alphaFrom(src, m) {
  if (src.transparent && src.map) { m.alphaTest = 0.5; m.transparent = false; }
  else if (src.alphaTest) m.alphaTest = src.alphaTest;
  else if (src.transparent) { m.transparent = true; m.opacity = src.opacity; m.depthWrite = false; }
}

function atlasSize(base) {
  const k = Object.keys(man.atlases).find((x) => x === base || x.startsWith(base + '@'));
  return k ? man.atlases[k].size : 1024;
}

function lightmapped(src, base) {
  const key = src.uuid + '|' + base;
  if (matCache.has(key)) return matCache.get(key);
  const slot = lightmaps.slot(base, atlasSize(base));
  const m = new THREE.MeshBasicMaterial({
    name: src.name, map: src.map || null, color: src.color.clone(), side: src.side,
    lightMap: slot.rt.texture, lightMapIntensity: Math.PI,        // baked value is irradiance / pi
  });
  alphaFrom(src, m);
  m.onBeforeCompile = (sh) => {
    sh.uniforms.lmK = slot.uniforms.lmK;
    sh.uniforms.lmL = slot.uniforms.lmL;
    const before = sh.fragmentShader;
    sh.fragmentShader = 'uniform float lmK;\nuniform float lmL;\n' + before.replace(LM_LINE,
      `${LM_LINE}\n\tlightMapTexel.rgb = lmK * ( exp2( lightMapTexel.rgb * lmL ) - 1.0 );`);
    if (sh.fragmentShader.includes('lmK * ( exp2')) decodePatched++;
    else console.warn('light-map decode not applied: three.js shader changed');
  };
  m.customProgramCacheKey = () => 'hy-lm2';
  matCache.set(key, m);
  return m;
}

function vegetation(src) {
  const key = src.uuid + '|veg';
  if (matCache.has(key)) return matCache.get(key);
  const m = new THREE.MeshBasicMaterial({ name: src.name, map: src.map || null, color: src.color.clone(),
    vertexColors: true, side: THREE.DoubleSide });
  alphaFrom(src, m);
  if (src.map && !m.alphaTest) m.alphaTest = 0.5;
  matCache.set(key, m);
  return m;
}

const occluders = [], walkSet = new Set(man.walkable), occSet = new Set(man.occluders);
let tris = 0;
function prepare(root) {
  root.traverse((o) => {
    if (!o.isMesh) return;
    const name = owner(o);
    o.userData.owner = name;
    const info = man.objects[name] || {};
    const base = info.atlas && info.atlas.split('@')[0];
    const swap = (fn) => { o.material = Array.isArray(o.material) ? o.material.map(fn) : fn(o.material); };
    swap((src) => {
      const kind = man.materials[src.name] || 'opaque';
      if (kind === 'glass' || kind === 'sheer') { src.depthWrite = false; return src; }
      if (kind === 'emit' || kind === 'mirror') return src;
      if (base && Object.keys(man.atlases).some((k) => k.split('@')[0] === base)) return lightmapped(src, base);
      if (o.geometry.attributes.color) return vegetation(src);
      return src;
    });
    if (occSet.has(name)) occluders.push(o);
    tris += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3;
  });
}
prepare(house);

// ------------------------------------------------------------ configurator
const conf = new Configurator({ renderer, scene, man, base: ASSETS, lightmaps, loadGLB, prepare, floors });
conf.skyBase = skyBase;
conf.pmrem = pmrem;
house.traverse((m) => { if (m.isMesh) conf.register(m); });
const fromHash = location.hash.match(/c=([\w-]+)/);
status('Combining light…');
await conf.set(fromHash ? conf.decode(fromHash[1]) : conf.defaults());
conf.onChange = (cfg) => {
  const code = conf.encode(cfg);
  history.replaceState(null, '', code ? '#c=' + code : location.pathname + location.search);
};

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
function teleportTo(p) {
  camera.getWorldPosition(_v);
  _v.sub(rig.position);
  rig.position.set(p.x - _v.x, p.y, p.z - _v.z);
}

function snapTurn(angle) {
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

// ------------------------------------------------------------ rooms: where am I
const UPPER_Y = man.inside_max_y - 3.0 - 0.3;       // above this (feet) you are upstairs
function roomAt() {
  camera.getWorldPosition(_v);
  const x = _v.x, y = _v.z, floor = _v.y - 1.2 > UPPER_Y ? 1 : 0;
  let best = null, bd = 0.6;
  for (const r of man.rooms) {
    if (r.floor !== floor) continue;
    const [bx, by, bw, bh] = r.box;
    const dx = Math.max(bx - x, 0, x - bx - bw), dy = Math.max(by - y, 0, y - by - bh);
    const d = Math.hypot(dx, dy);
    if (d < bd || (d === 0 && best && bw * bh < best.area)) { bd = d; best = { id: r.id, area: bw * bh }; }
  }
  return best ? best.id : null;
}

// ------------------------------------------------------------ design menu
const menu = new Menu({ conf, man, roomAt, onSaveLink: async () => {
  try { await navigator.clipboard.writeText(location.href); status('Link copied'); } catch { status(location.href); }
} });
menu.mountHTML($('design'));
const vrPanel = menu.makeVR();

// ------------------------------------------------------------ design name, shown for a moment in front of the viewer
const toast = (() => {
  const W = 1024, H = 150, cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.62, 0.62 * H / W),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, toneMapped: false, depthTest: false }));
  mesh.renderOrder = 11;
  mesh.position.set(0, -0.16, -0.9);
  mesh.visible = false;
  camera.add(mesh);
  let timer = 0;
  return (title, n) => {
    const g = cv.getContext('2d');
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(14,16,20,0.9)'; g.beginPath(); g.roundRect(0, 0, W, H, 34); g.fill();
    g.fillStyle = '#9fb0bb'; g.font = '600 30px system-ui'; g.textBaseline = 'middle';
    g.fillText(`Design ${n}`, 40, 42);
    g.fillStyle = '#fff'; g.font = '700 52px system-ui';
    let t = title; while (t.length > 1 && g.measureText(t).width > W - 80) t = t.slice(0, -2) + '…';
    g.fillText(t, 40, 102);
    tex.needsUpdate = true;
    mesh.visible = true;
    clearTimeout(timer);
    timer = setTimeout(() => { mesh.visible = false; }, 2600);
    status(`Design ${n}: ${title}`);
  };
})();
menu.onDesign = toast;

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
  const grip = renderer.xr.getControllerGrip(i);
  grip.add(factory.createControllerModel(grip));
  rig.add(grip);
  c.addEventListener('connected', (e) => {
    c.userData.input = e.data;
    c.userData.hand = e.data.handedness;
    line.visible = e.data.targetRayMode === 'tracked-pointer';
    if (e.data.handedness === 'left') grip.add(vrPanel);
  });
  c.addEventListener('disconnected', () => { c.userData.input = null; line.visible = false; });
  c.addEventListener('selectstart', () => {
    if (c.userData.onPanel) { menu.pointVR(c.userData.onPanel, true); c.userData.menuClick = true; return; }
    c.userData.aiming = true;
  });
  c.addEventListener('selectend', () => {
    if (c.userData.menuClick) { c.userData.menuClick = false; return; }
    c.userData.aiming = false;
    if (marker.visible && marker.userData.by === c) teleportTo(marker.position);
    marker.visible = false;
  });
  rig.add(c);
  controllers.push(c);
}

const panelRay = new THREE.Raycaster();
function pollControllers() {
  for (const c of controllers) {
    const ud = c.userData;
    c.getWorldPosition(_v);
    c.getWorldQuaternion(_q);
    const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(_q);
    ud.onPanel = null;
    if (vrPanel.visible && ud.hand !== 'left') {
      panelRay.set(_v, dir);
      const h = panelRay.intersectObject(vrPanel, false)[0];
      if (h) { ud.onPanel = h.uv; menu.pointVR(h.uv, false); }
      else if (menu.vr.hover) { menu.vr.hover = null; menu.drawVR(); }
      ud.line.scale.z = h ? h.distance : 5;
    }
    if (ud.aiming) {
      const p = probe(_v.clone(), dir);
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
    const down = (b) => pressed(b) && !ud.prev[b];
    if (ud.hand === 'left') {
      if (down(4)) menu.nextDesign();                           // X: next design
      if (down(5)) { vrPanel.visible = !vrPanel.visible; menu.refresh(); }   // Y: design panel
    } else {
      if (down(4)) goSpawn(spawnIndex + 1);                      // A: next place
      if (down(5)) menu.flipAB();                                // B: A/B compare
    }
    ud.prev = gp.buttons.map((b) => b.pressed);
  }
}

// ------------------------------------------------------------ desktop controls
const keys = new Set();
addEventListener('keydown', (e) => {
  if (e.target.closest && e.target.closest('input, select')) return;
  keys.add(e.code);
  if (e.code === 'KeyU') toggleUpper();
  if (e.code === 'KeyB') menu.flipAB();
  if (e.code === 'KeyN') menu.nextDesign();
  const d = e.code.match(/^Digit(\d)$/);
  if (d) goSpawn((+d[1] + 9) % 10);
});
addEventListener('keyup', (e) => keys.delete(e.code));
let drag = null;
renderer.domElement.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: 0 }; });
addEventListener('pointerup', (e) => {
  if (drag && drag.moved < 4 && e.target === renderer.domElement) {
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

// ------------------------------------------------------------ exposure: indoors brighter, per daylight preset
function inside(p) {
  return p.y < man.inside_max_y + 0.3 && man.inside.some(([x0, z0, x1, z1]) => p.x > x0 && p.x < x1 && p.z > z0 && p.z < z1);
}
renderer.toneMappingExposure = conf.exposure.outside;

// ------------------------------------------------------------ UI + loop
man.spawns.forEach((s, i) => {
  const b = document.createElement('button');
  b.textContent = `${(i + 1) % 10}  ${s.name}`;
  b.onclick = () => goSpawn(i);
  $('spawns').appendChild(b);
});
$('upper').onclick = toggleUpper;
goSpawn(Math.max(0, man.spawns.findIndex((s) => /garden wide/i.test(s.name))));
status(`${Math.round(tris / 1000)}k triangles · ${Object.keys(man.atlases).length} light maps · ready`);

const clock = new THREE.Clock();
let menuTick = 0;
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.1);
  walk(dt);
  pollControllers();
  if ((menuTick += dt) > 0.4) { menuTick = 0; menu.update(); }
  const ex = conf.exposure;
  const target = inside(camera.getWorldPosition(_v)) ? ex.inside : ex.outside;
  renderer.toneMappingExposure += (target - renderer.toneMappingExposure) * Math.min(1, dt * 2.5);
  renderer.render(scene, camera);
});
window.hy = { scene, camera, rig, man, conf, menu, lightmaps, goSpawn, toggleUpper, renderer, stats: () => ({ tris, decodePatched }) };
