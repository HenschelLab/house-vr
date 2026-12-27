// The configuration state and how it is applied to the scene.
//   cfg = { d: daylight id, l: { lampGroupId: 0|1 }, t: tint id,
//           r: { roomId: { f: furniture option, walls: finish id, floor: finish id } } }
// apply(cfg) loads what is missing (furniture glTFs, light-map components, finish textures) and
// then: shows each room's furniture option, re-combines the light maps whose inputs changed,
// re-colours the plants, switches the lamp glow, swaps finishes, sets the sky and the exposure.
import * as THREE from 'three';
import { DataUtils } from 'three';

export class Configurator {
  constructor(o) {
    Object.assign(this, o);       // renderer, scene, man, base, lightmaps, loadGLB, prepare, floors, onChange
    this.man = o.man;
    this.furnGroups = new Map();  // 'room__opt' -> Promise<Group>
    this.finishTex = new Map();
    this.skies = new Map();
    this.cfg = this.defaults();
    this.applying = Promise.resolve();
    this.surfaceOf = {};          // base material name -> surface slot ('walls', 'floor', 'ceiling')
    for (const [slot, s] of Object.entries(this.man.surfaces)) for (const m of s.materials) this.surfaceOf[m] = slot;
    this.finishMats = [];         // { mat, room, slot, orig: { map, color } }
    this.glow = [];               // { mesh, group, emissive }
    this.plants = [];             // { geom, attrs: [BufferAttribute per component] }
  }

  defaults() {
    const m = this.man;
    const r = {};
    for (const room of m.rooms) r[room.id] = { f: 'current', walls: 'current', floor: 'current' };
    return { d: m.daylight[0].id, l: Object.fromEntries(m.lamps.map((g) => [g.id, g.on ? 1 : 0])), t: m.tints[0].id, r };
  }

  roomsWithFurniture() { return Object.keys(this.man.furniture).filter((r) => this.man.furniture[r].length > 1); }

  // ---------------------------------------------------------------- registry (called for every loaded mesh)
  register(mesh) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const at = m.name.lastIndexOf('@');
      if (at > 0) {
        const slot = this.surfaceOf[m.name.slice(0, at)];
        if (slot && !this.finishMats.some((f) => f.mat === m))
          this.finishMats.push({ mat: m, room: m.name.slice(at + 1), slot, orig: { map: m.map, color: m.color.clone() } });
      }
    }
    for (const g of this.man.lamps) {
      if (g.glow_objects.includes(mesh.userData.owner || mesh.name)) {
        mesh.material = mesh.material.clone();
        this.glow.push({ mesh, group: g.id, emissive: mesh.material.emissive.clone(), intensity: mesh.material.emissiveIntensity });
      }
    }
    const geo = mesh.geometry;
    if (geo.attributes.color && this.man.veg_attrs) {
      const attrs = this.man.veg_attrs.map((_, i) => geo.attributes[i ? `color_${i}` : 'color']);
      if (attrs.every(Boolean)) {
        const n = attrs[0].count;
        geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
        for (let i = 1; i < attrs.length; i++) geo.deleteAttribute(`color_${i}`);
        this.plants.push({ geom: geo, attrs: attrs.map((a) => { const f = new Float32Array(a.count * 3);
          for (let k = 0; k < a.count; k++) { f[3 * k] = a.getX(k); f[3 * k + 1] = a.getY(k); f[3 * k + 2] = a.getZ(k); } return f; }),
          sig: '' });
      }
    }
  }

  // ---------------------------------------------------------------- weights of the light components
  weights(cfg) {
    const w = {};
    for (const c of this.man.components) w[c] = new THREE.Color(0, 0, 0);
    w[cfg.d] = new THREE.Color(1, 1, 1);
    const tint = this.man.tints.find((t) => t.id === cfg.t) || this.man.tints[0];
    for (const g of this.man.lamps) if (cfg.l[g.id]) w[g.id] = new THREE.Color(...tint.color);
    return w;
  }

  // Eyes adapt: the inside exposure of each daylight preset is set for all lamps on. With fewer
  // lamps the interior gets brighter exposure, by the ratio of the mean light on the walls (max 12x).
  adapt(cfg) {
    let ref = 0, cur = 0;
    const w = this.weights(cfg);
    for (const a of Object.values(this.man.atlases)) {
      const c = a.components, day = c[cfg.d];
      if (!day || day.mean === undefined) continue;
      ref += day.mean; cur += day.mean;
      for (const g of this.man.lamps) {
        const m = (c[g.id] && c[g.id].mean) || 0;
        ref += m;
        const t = w[g.id];
        cur += m * (0.2126 * t.r + 0.7152 * t.g + 0.0722 * t.b);
      }
    }
    return cur > 0 ? Math.min(12, Math.max(1, ref / cur)) : 1;
  }

  atlasKey(base, cfg) {      // shell.<room> of a room with options is stored per option
    const room = base.startsWith('shell.') ? base.slice(6) : null;
    return room && this.man.shell_by_option.includes(room) ? `${base}@${cfg.r[room].f}` : base;
  }

  furniture(room, opt) {
    const key = `${room}__${opt}`;
    if (!this.furnGroups.has(key)) {
      const o = this.man.furniture[room].find((x) => x.id === opt);
      this.furnGroups.set(key, (async () => {
        const g = o && o.file ? await this.loadGLB(o.file) : new THREE.Group();
        g.name = key;
        const floor = this.man.rooms.find((r) => r.id === room).floor ? 'FLOOR_L1' : 'FLOOR_L0';
        this.floors[floor].add(g);
        this.prepare(g);
        g.traverse((m) => { if (m.isMesh) this.register(m); });
        return g;
      })());
    }
    return this.furnGroups.get(key);
  }

  finishTexture(f) {
    if (!f.file) return null;
    if (!this.finishTex.has(f.file)) {
      const t = new THREE.TextureLoader().load(this.base + f.file);
      t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.channel = 2;                                  // the metric UV map 'MU'
      t.repeat.set(1 / (f.size_m || 1), 1 / (f.size_m || 1));
      t.anisotropy = 8;
      this.finishTex.set(f.file, t);
    }
    return this.finishTex.get(f.file);
  }

  sky(d) {
    if (!this.skyBase) return null;
    if (!this.skies.has(d.id)) {
      const tint = (d.sky && d.sky.tint) || [1, 1, 1];
      let tex = this.skyBase;
      if (tint.some((x) => x !== 1)) {
        const src = this.skyBase.image.data, dst = new src.constructor(src.length);
        const half = src instanceof Uint16Array;
        for (let i = 0; i < src.length; i += 4) {
          for (let c = 0; c < 3; c++) {
            const v = half ? DataUtils.fromHalfFloat(src[i + c]) : src[i + c];
            dst[i + c] = half ? DataUtils.toHalfFloat(v * tint[c]) : v * tint[c];
          }
          dst[i + 3] = src[i + 3];
        }
        tex = new THREE.DataTexture(dst, this.skyBase.image.width, this.skyBase.image.height, this.skyBase.format, this.skyBase.type);
        tex.mapping = THREE.EquirectangularReflectionMapping;
        tex.colorSpace = this.skyBase.colorSpace;
        tex.minFilter = tex.magFilter = THREE.LinearFilter;
        tex.needsUpdate = true;
      }
      const env = this.pmrem.fromEquirectangular(tex).texture;
      this.skies.set(d.id, { tex, env });
    }
    return this.skies.get(d.id);
  }

  // ---------------------------------------------------------------- apply
  set(cfg) {
    this.cfg = cfg;
    this.applying = this.applying.then(() => this._apply(cfg)).catch((e) => console.error(e));
    return this.applying;
  }

  async _apply(cfg) {
    const man = this.man;
    // furniture
    const shown = [];
    for (const room of Object.keys(man.furniture)) {
      const g = await this.furniture(room, cfg.r[room].f);
      shown.push(g);
    }
    for (const [key, p] of this.furnGroups) p.then((g) => { g.visible = shown.includes(g); });
    // light maps
    const w = this.weights(cfg);
    const bases = new Set(Object.keys(man.atlases).map((k) => k.split('@')[0]));
    await Promise.all([...bases].filter((b) => {
      const m = b.match(/^furn\.(\w+?)__(\w+)$/);            // furniture options not shown: skip
      return !m || cfg.r[m[1]].f === m[2];
    }).map((b) => this.lightmaps.combine(b, this.atlasKey(b, cfg), w)));
    // plants
    const sig = man.components.map((c) => w[c].getHexString()).join();
    for (const p of this.plants) {
      if (p.sig === sig) continue;
      p.sig = sig;
      const out = p.geom.attributes.color.array;
      out.fill(0);
      man.components.forEach((c, i) => {
        const col = w[c], s = man.veg_scale[c], a = p.attrs[i];
        if (!(col.r || col.g || col.b)) return;
        for (let k = 0; k < out.length; k += 3) {
          out[k] += a[k] * s * col.r; out[k + 1] += a[k + 1] * s * col.g; out[k + 2] += a[k + 2] * s * col.b;
        }
      });
      p.geom.attributes.color.needsUpdate = true;
    }
    // lamp glow
    const tint = man.tints.find((t) => t.id === cfg.t) || man.tints[0];
    for (const g of this.glow) {
      const on = !!cfg.l[g.group];
      g.mesh.material.emissive.copy(g.emissive).multiply(new THREE.Color(...tint.color));
      g.mesh.material.emissiveIntensity = on ? g.intensity : 0;
    }
    // finishes
    for (const f of this.finishMats) {
      const id = (cfg.r[f.room] || {})[f.slot] || 'current';
      const fin = (man.finishes[f.slot] || []).find((x) => x.id === id);
      const m = f.mat;
      const hadMap = !!m.map;
      if (!fin || id === 'current') { m.map = f.orig.map; m.color.copy(f.orig.color); }
      else {
        m.map = this.finishTexture(fin);
        m.color.setRGB(...(fin.color || [1, 1, 1]));
      }
      if (hadMap !== !!m.map) m.needsUpdate = true;
    }
    // sky + exposure
    const d = man.daylight.find((x) => x.id === cfg.d) || man.daylight[0];
    const sk = this.sky(d);
    if (sk) {
      this.scene.background = sk.tex;
      this.scene.environment = sk.env;
      this.scene.backgroundIntensity = (man.sky.strength || 1) * ((d.sky && d.sky.strength) ?? 1);
      this.scene.environmentIntensity = this.scene.backgroundIntensity;
    }
    const ex = d.exposure || { outside: 1, inside: 2 };
    this.exposure = { outside: ex.outside, inside: ex.inside * this.adapt(cfg) };
    if (this.onChange) this.onChange(cfg);
  }

  // ---------------------------------------------------------------- (de)serialising, for links and saved designs
  encode(cfg) {
    const def = this.defaults(), out = {};
    if (cfg.d !== def.d) out.d = cfg.d;
    if (cfg.t !== def.t) out.t = cfg.t;
    const l = Object.entries(cfg.l).filter(([k, v]) => v !== def.l[k]);
    if (l.length) out.l = Object.fromEntries(l);
    const r = {};
    for (const [room, v] of Object.entries(cfg.r)) {
      const diff = Object.entries(v).filter(([k, x]) => x !== 'current');
      if (diff.length) r[room] = Object.fromEntries(diff);
    }
    if (Object.keys(r).length) out.r = r;
    if (!Object.keys(out).length) return '';
    return btoa(JSON.stringify(out)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  decode(s) {
    const cfg = this.defaults();
    try {
      const o = JSON.parse(atob(s.replace(/-/g, '+').replace(/_/g, '/')));
      if (o.d && this.man.daylight.some((x) => x.id === o.d)) cfg.d = o.d;
      if (o.t && this.man.tints.some((x) => x.id === o.t)) cfg.t = o.t;
      Object.assign(cfg.l, o.l || {});
      for (const [room, v] of Object.entries(o.r || {})) if (cfg.r[room]) Object.assign(cfg.r[room], v);
    } catch (e) { console.warn('bad configuration in the link', e); }
    return cfg;
  }

  clone(cfg = this.cfg) { return JSON.parse(JSON.stringify(cfg)); }
}
