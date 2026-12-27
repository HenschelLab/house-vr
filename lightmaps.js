// Light-map combining for the configurator.
// Every atlas is baked once per light component (a daylight preset, or one lamp group with the sky
// black). Light adds up, so the light of a configuration is  sum_i  weight_i * component_i.
// combine() does that sum once on the GPU into an 8-bit render target per atlas (log-encoded again,
// mip-mapped), so drawing a frame still reads a single light map per surface.
import * as THREE from 'three';

const MAXC = 8;
const LOG_STEPS = 1024.0;           // the same encoding as the build: v = log2(1 + x/k) / log2(1 + 1024)

const VERT = `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D tex[${MAXC}];
uniform float k[${MAXC}];
uniform float L[${MAXC}];
uniform vec3 w[${MAXC}];
uniform int count;
uniform float kOut, LOut;
vec3 dec(vec3 v, float kk, float LL) { return kk * (exp2(v * LL) - 1.0); }
void main() {
  vec3 sum = vec3(0.0);
  ${Array.from({ length: MAXC }, (_, i) =>
    `if (${i} < count) sum += w[${i}] * dec(texture2D(tex[${i}], vUv).rgb, k[${i}], L[${i}]);`).join('\n  ')}
  gl_FragColor = vec4(log2(1.0 + max(sum, 0.0) / kOut) / LOut, 1.0);
}`;

export class LightMaps {
  constructor(renderer, man, base) {
    this.renderer = renderer;
    this.man = man;
    this.base = base;
    this.loader = new THREE.TextureLoader();
    this.tex = new Map();              // file -> Promise<Texture>
    this.rt = new Map();               // atlas base key -> { rt, uniforms: {lmK, lmL}, sig }
    this.black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.black.needsUpdate = true;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG, depthTest: false, depthWrite: false,
      uniforms: {
        tex: { value: Array(MAXC).fill(this.black) }, k: { value: Array(MAXC).fill(1) },
        L: { value: Array(MAXC).fill(1) }, w: { value: Array.from({ length: MAXC }, () => new THREE.Vector3()) },
        count: { value: 0 }, kOut: { value: 1 }, LOut: { value: Math.log2(1 + LOG_STEPS) },
      },
    });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat);
    this.quad.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.quad);
    this.cam = new THREE.Camera();
  }

  load(file) {
    if (!this.tex.has(file)) {
      this.tex.set(file, this.loader.loadAsync(this.base + file).then((t) => {
        t.flipY = false;
        t.colorSpace = THREE.NoColorSpace;
        t.generateMipmaps = false;
        t.minFilter = THREE.LinearFilter;
        return t;
      }));
    }
    return this.tex.get(file);
  }

  // the render target (and decode uniforms) materials of atlas `base` use; stable across combines
  slot(base, size) {
    if (!this.rt.has(base)) {
      const rt = new THREE.WebGLRenderTarget(size, size, {
        type: THREE.UnsignedByteType, format: THREE.RGBAFormat, generateMipmaps: true,
        minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
        colorSpace: THREE.NoColorSpace, depthBuffer: false, anisotropy: 4,
      });
      rt.texture.channel = 1;                         // second UV map (Blender 'LM')
      this.rt.set(base, { rt, size, uniforms: { lmK: { value: 1e-3 }, lmL: { value: 10 } }, sig: '' });
    }
    return this.rt.get(base);
  }

  // weights: { componentId: THREE.Color }
  async combine(base, fileKey, weights) {
    const a = this.man.atlases[fileKey];
    if (!a) { console.warn('no atlas', fileKey); return; }
    const s = this.slot(base, a.size);
    const parts = Object.entries(weights).filter(([c, col]) => a.components[c] && (col.r || col.g || col.b));
    const sig = fileKey + '|' + parts.map(([c, col]) => c + col.getHexString()).join(',');
    if (s.sig === sig) return;
    s.sig = sig;
    const texs = await Promise.all(parts.map(([c]) => this.load(a.components[c].file)));
    if (s.sig !== sig) return;                         // a newer combine took over
    const u = this.mat.uniforms;
    let M = 0;
    parts.forEach(([c, col], i) => {
      const comp = a.components[c];
      u.tex.value[i] = texs[i];
      u.k.value[i] = comp.k;
      u.L.value[i] = comp.L;
      u.w.value[i].set(col.r, col.g, col.b);
      M += Math.max(col.r, col.g, col.b) * comp.k * LOG_STEPS;
    });
    for (let i = parts.length; i < MAXC; i++) u.tex.value[i] = this.black;
    u.count.value = parts.length;
    const kOut = Math.max(M, 1e-5) / LOG_STEPS;
    u.kOut.value = kOut;
    const r = this.renderer, prevRT = r.getRenderTarget(), prevXR = r.xr.enabled, prevTM = r.toneMapping;
    r.xr.enabled = false;
    r.toneMapping = THREE.NoToneMapping;
    r.setRenderTarget(s.rt);
    r.render(this.scene, this.cam);
    r.setRenderTarget(prevRT);
    r.xr.enabled = prevXR;
    r.toneMapping = prevTM;
    s.uniforms.lmK.value = kOut;
    s.uniforms.lmL.value = Math.log2(1 + LOG_STEPS);
  }
}
