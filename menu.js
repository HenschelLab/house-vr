// Design controls: the HTML side panel on the desktop and a panel on the left controller in VR.
// Both show the same rows (rows()): the room you stand in (furniture, walls, floor), then the
// whole house (daylight, each lamp group, lamp colour), then A/B compare.
import * as THREE from 'three';

export class Menu {
  constructor({ conf, man, roomAt, onSaveLink }) {
    this.conf = conf;
    this.man = man;
    this.roomAt = roomAt;               // () -> room id under the viewer, or null
    this.room = null;                   // the room the rows refer to
    this.pinned = false;                // true once the room was chosen by hand
    this.allRooms = false;              // walls and floor choices go to every room
    this.history = [];                  // designs stepped through with X: [{ name, cfg }]
    this.hi = -1;                       // position in history
    this.nPreset = 0;                   // presets used so far; after them come random designs
    this.designName = 'As built';
    this.onDesign = null;               // (name) -> shown briefly in front of the viewer
    this.A = null;                      // saved configuration for A/B
    this.showingA = false;
    this.listeners = [];
    this.onSaveLink = onSaveLink;
    this.vr = null;
  }

  rooms() { return this.man.rooms.filter((r) => r.floor !== undefined); }
  roomName(id) { const r = this.man.rooms.find((x) => x.id === id); return r ? r.name : 'Outside'; }

  options(slot, room) {
    const m = this.man;
    if (slot === 'f') return room && m.furniture[room] ? m.furniture[room] : [];
    if (slot === 'walls' || slot === 'floor') return room ? m.finishes[slot] : [];
    if (slot === 'd') return m.daylight;
    if (slot === 't') return m.tints;
    return [];
  }

  // ---------------------------------------------------------------- whole-house designs (X button)
  presetCfg(p) {
    const c = this.conf.defaults();
    for (const r of Object.values(c.r)) { if (p.walls) r.walls = p.walls; if (p.floor) r.floor = p.floor; }
    for (const [room, f] of Object.entries(p.furniture || {})) if (c.r[room]) c.r[room].f = f;
    if (p.d) c.d = p.d;
    if (p.t) c.t = p.t;
    for (const [g, on] of Object.entries(p.lamps || {})) c.l[g] = on;
    return c;
  }

  randomCfg() {
    const m = this.man, pick = (a) => a[Math.floor(Math.random() * a.length)];
    const name = (list, id) => (list.find((x) => x.id === id) || {}).name || id;
    const c = this.conf.defaults();
    const now = Object.values(this.conf.cfg.r)[0] || {};      // always a different wall and floor than shown
    const walls = pick(m.finishes.walls.filter((x) => x.id !== now.walls)).id;
    const floor = pick(m.finishes.floor.filter((x) => x.id !== now.floor)).id;
    for (const r of Object.values(c.r)) { r.walls = walls; r.floor = floor; }
    for (const [room, opts] of Object.entries(m.furniture)) if (c.r[room] && opts.length > 1) c.r[room].f = pick(opts).id;
    c.d = pick(m.daylight).id;
    c.t = pick(m.tints).id;
    if (c.d === 'day') for (const g of m.lamps) c.l[g.id] = Math.random() < 0.5 ? 1 : 0;   // lamps matter less by day
    const label = [name(m.finishes.walls, walls), name(m.finishes.floor, floor), name(m.daylight, c.d)]
      .map((x) => x.replace(/\s*\(as built\)/i, ''));
    return { name: label.join(' · '), cfg: c };
  }

  nextDesign() {
    if (this.hi < this.history.length - 1) return this.showDesign(this.hi + 1);
    if (!this.history.length) { this.history.push({ name: this.designName, cfg: this.conf.clone() }); this.hi = 0; }
    const presets = this.man.designs || [], cur = JSON.stringify(this.conf.cfg);
    let d = null;
    while (!d && this.nPreset < presets.length) {          // curated looks first, skipping the one shown
      const p = presets[this.nPreset++], c = this.presetCfg(p);
      if (JSON.stringify(c) !== cur) d = { name: p.name, cfg: c };
    }
    if (!d) for (let k = 0; k < 8; k++) { d = this.randomCfg(); if (JSON.stringify(d.cfg) !== cur) break; }
    this.history.push(d);
    if (this.history.length > 50) this.history.shift();
    this.showDesign(this.history.length - 1);
  }

  prevDesign() { if (this.hi > 0) this.showDesign(this.hi - 1); }

  showDesign(i) {
    this.hi = i;
    const d = this.history[i];
    this.showingA = false;
    this.designName = d.name;
    this.conf.set(this.conf.clone(d.cfg)).then(() => this.refresh());
    this.refresh();
    if (this.onDesign) this.onDesign(d.name, i + 1);
  }

  // one list of rows both UIs draw
  rows() {
    const cfg = this.conf.cfg, room = this.room, R = [];
    R.push({ kind: 'title', label: room ? this.roomName(room) : 'Outside', sub: this.pinned ? 'chosen' : 'where you stand' });
    R.push({ kind: 'design', label: 'Design · X button', text: this.designName });
    if (room) {
      const opts = this.options('f', room);
      if (opts.length > 1) R.push({ kind: 'choice', slot: 'f', label: 'Furniture', room, opts, value: cfg.r[room].f });
    }
    R.push({ kind: 'toggle', id: '_all', label: 'Walls & floor: all rooms', value: this.allRooms });
    const fin = room || (this.allRooms && Object.keys(cfg.r)[0]);
    if (fin) {
      for (const [slot, label] of [['walls', 'Walls'], ['floor', 'Floor']]) {
        R.push({ kind: 'choice', slot, label: this.allRooms ? `${label} (all rooms)` : label, room: fin,
          opts: this.man.finishes[slot], value: cfg.r[fin][slot] });
      }
    }
    R.push({ kind: 'choice', slot: 'd', label: 'Daylight', opts: this.man.daylight, value: cfg.d });
    for (const g of this.man.lamps) R.push({ kind: 'toggle', id: g.id, label: g.name, value: !!cfg.l[g.id] });
    R.push({ kind: 'choice', slot: 't', label: 'Lamp colour', opts: this.man.tints, value: cfg.t });
    R.push({ kind: 'ab', label: this.A ? (this.showingA ? 'Showing A' : 'Showing current') : 'A/B compare' });
    return R;
  }

  change(fn) {
    if (this.showingA) { this.showingA = false; }
    this.designName = 'Custom';
    const c = this.conf.clone();
    fn(c);
    this.conf.set(c).then(() => this.refresh());
    this.refresh();
  }

  step(row, dir) {
    const i = row.opts.findIndex((o) => o.id === row.value);
    const next = row.opts[(i + dir + row.opts.length) % row.opts.length].id;
    this.pick(row, next);
  }

  pick(row, id) {
    const all = this.allRooms && (row.slot === 'walls' || row.slot === 'floor');
    this.change((c) => {
      if (all) for (const r of Object.values(c.r)) r[row.slot] = id;
      else if (row.room) c.r[row.room][row.slot] = id;
      else c[row.slot] = id;
    });
  }

  toggle(row) {
    if (row.id === '_all') { this.allRooms = !this.allRooms; this.refresh(); return; }
    this.change((c) => { c.l[row.id] = c.l[row.id] ? 0 : 1; });
  }

  saveA() { this.A = this.conf.clone(); this.showingA = false; this.refresh(); }

  flipAB() {
    if (!this.A) { this.saveA(); return; }
    if (this.showingA) { this.conf.set(this.B); this.showingA = false; }
    else { this.B = this.conf.clone(); this.conf.set(this.A); this.showingA = true; }
    this.conf.applying.then(() => this.refresh());
    this.refresh();
  }

  update() {                          // every frame: follow the room you stand in
    if (this.pinned) return;
    const r = this.roomAt();
    if (r !== this.room) { this.room = r; this.refresh(); }
  }

  refresh() { for (const f of this.listeners) f(); }

  // ---------------------------------------------------------------- desktop panel
  mountHTML(el) {
    const draw = () => {
      const rows = this.rows();
      el.innerHTML = '';
      for (const row of rows) {
        const line = document.createElement('div');
        line.className = 'row ' + row.kind;
        if (row.kind === 'title') {
          const sel = document.createElement('select');
          sel.innerHTML = `<option value="">Room where I stand</option>` +
            this.rooms().filter((r) => r.own_atlas || true).map((r) => `<option value="${r.id}">${r.name}</option>`).join('');
          sel.value = this.pinned ? this.room : '';
          sel.onchange = () => { this.pinned = !!sel.value; this.room = sel.value || this.roomAt(); this.refresh(); };
          line.innerHTML = `<b>${row.label}</b>`;
          line.appendChild(sel);
        } else if (row.kind === 'choice') {
          const sel = document.createElement('select');
          sel.innerHTML = row.opts.map((o) => `<option value="${o.id}">${o.name}</option>`).join('');
          sel.value = row.value;
          sel.onchange = () => this.pick(row, sel.value);
          line.innerHTML = `<span>${row.label}</span>`;
          line.appendChild(sel);
        } else if (row.kind === 'design') {
          const prev = document.createElement('button'), next = document.createElement('button'), name = document.createElement('b');
          prev.textContent = '◀'; prev.title = 'Previous design'; prev.disabled = this.hi <= 0; prev.onclick = () => this.prevDesign();
          next.textContent = 'Next design ▶'; next.title = 'Next design (N key, X button in VR)'; next.onclick = () => this.nextDesign();
          name.textContent = row.text;
          line.innerHTML = '<span>Design</span>';
          line.append(prev, name, next);
        } else if (row.kind === 'toggle') {
          line.innerHTML = `<label><input type="checkbox" ${row.value ? 'checked' : ''}> ${row.label}</label>`;
          line.querySelector('input').onchange = () => this.toggle(row);
        } else if (row.kind === 'ab') {
          const a = document.createElement('button');
          a.textContent = 'Keep as A';
          a.onclick = () => this.saveA();
          const f = document.createElement('button');
          f.textContent = this.showingA ? 'Back to current (B)' : 'Show A (B)';
          f.disabled = !this.A;
          f.onclick = () => this.flipAB();
          const l = document.createElement('button');
          l.textContent = 'Copy link';
          l.onclick = () => this.onSaveLink && this.onSaveLink();
          line.append(a, f, l);
        }
        el.appendChild(line);
      }
      this.drawSaved(el);
    };
    this.listeners.push(draw);
    draw();
  }

  saved() { try { return JSON.parse(localStorage.getItem('hy-designs') || '{}'); } catch { return {}; } }

  drawSaved(el) {
    const box = document.createElement('div');
    box.className = 'row saved';
    const designs = this.saved();
    box.innerHTML = `<span>Saved designs</span>`;
    const input = document.createElement('input');
    input.placeholder = 'name';
    const save = document.createElement('button');
    save.textContent = 'Save';
    save.onclick = () => {
      const n = input.value.trim();
      if (!n) return;
      const d = this.saved();
      d[n] = this.conf.encode(this.conf.cfg);
      localStorage.setItem('hy-designs', JSON.stringify(d));
      this.refresh();
    };
    box.append(input, save);
    for (const [name, code] of Object.entries(designs)) {
      const b = document.createElement('button');
      b.textContent = name;
      b.onclick = () => { this.conf.set(this.conf.decode(code)).then(() => this.refresh()); };
      const x = document.createElement('button');
      x.textContent = '×';
      x.title = 'Forget this design';
      x.onclick = () => { const d = this.saved(); delete d[name]; localStorage.setItem('hy-designs', JSON.stringify(d)); this.refresh(); };
      const line = document.createElement('div');
      line.className = 'design';
      line.append(b, x);
      box.appendChild(line);
    }
    el.appendChild(box);
  }

  // ---------------------------------------------------------------- VR panel (canvas on the left controller)
  // 30 cm wide, drawn at 768 px across (about 2.6 px per mm). The canvas keeps one size (a texture that
  // changes size is re-allocated); the plane shows only its used top part.
  makeVR() {
    const W = 768, ROW = 92, PAD = 10, MAXROWS = 14, M = 0.30;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = PAD * 2 + ROW * MAXROWS;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(M, M),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, toneMapped: false, depthTest: false }));
    mesh.renderOrder = 10;
    mesh.rotation.x = -0.75;               // tilted towards the eye when the wrist is turned up
    mesh.visible = false;
    this.vr = { canvas, tex, mesh, W, ROW, PAD, M, hover: null };
    this.listeners.push(() => this.drawVR());
    this.drawVR();
    return mesh;
  }

  drawVR() {
    if (!this.vr) return;
    const { canvas, tex, W, ROW, PAD, M, hover } = this.vr;
    const g = canvas.getContext('2d');
    const rows = this.rows();
    const used = PAD * 2 + ROW * rows.length;
    const X = 30, AL = W - 190, AR = W - 80;          // text start, left and right arrow centres
    const arrow = (cx, y, dir, hot) => {
      g.fillStyle = hot ? '#7fd4ff' : '#26313a';
      g.beginPath(); g.arc(cx, y + ROW / 2, 34, 0, 7); g.fill();
      g.fillStyle = hot ? '#0b1116' : '#9fe0ff';
      g.beginPath();
      const s = 15, cy = y + ROW / 2;
      if (dir < 0) { g.moveTo(cx + s * 0.6, cy - s); g.lineTo(cx - s * 0.8, cy); g.lineTo(cx + s * 0.6, cy + s); }
      else { g.moveTo(cx - s * 0.6, cy - s); g.lineTo(cx + s * 0.8, cy); g.lineTo(cx - s * 0.6, cy + s); }
      g.fill();
    };
    const fit = (text, font, max) => {           // shorten a value that would run into the arrows
      g.font = font;
      if (g.measureText(text).width <= max) return text;
      while (text.length > 1 && g.measureText(text + '…').width > max) text = text.slice(0, -1);
      return text + '…';
    };
    g.clearRect(0, 0, W, canvas.height);
    g.fillStyle = 'rgba(14,16,20,0.96)';
    g.beginPath(); g.roundRect(0, 0, W, used, 30); g.fill();
    g.strokeStyle = 'rgba(127,212,255,0.35)'; g.lineWidth = 3;
    g.beginPath(); g.roundRect(1.5, 1.5, W - 3, used - 3, 29); g.stroke();
    g.textBaseline = 'middle';
    rows.forEach((row, i) => {
      const y = PAD + i * ROW;
      const h = hover && hover.row === i ? hover : null;
      if (i > 0) { g.fillStyle = 'rgba(255,255,255,0.07)'; g.fillRect(X, y, W - 2 * X, 2); }
      if (h && row.kind !== 'title') { g.fillStyle = 'rgba(127,212,255,0.14)'; g.beginPath(); g.roundRect(10, y + 4, W - 20, ROW - 8, 16); g.fill(); }
      if (row.kind === 'title' || row.kind === 'choice' || row.kind === 'design') {
        const title = row.kind === 'title';
        const o = row.kind === 'choice' ? row.opts.find((x) => x.id === row.value) : { name: row.text };
        g.fillStyle = title ? '#ffffff' : '#b9c6cf';
        g.font = title ? '700 40px system-ui' : '500 26px system-ui';
        g.fillText(title ? fit(row.label, '700 40px system-ui', AL - 50 - X) : row.label, X, y + (title ? 36 : 26));
        g.fillStyle = title ? '#9fb0bb' : '#ffffff';
        const font = title ? '24px system-ui' : '600 34px system-ui';
        g.font = font;
        g.fillText(fit(title ? row.sub : (o ? o.name : row.value), font, AL - 50 - X), X, y + (title ? 70 : 62));
        arrow(AL, y, -1, h && h.col === 'left');
        arrow(AR, y, 1, h && h.col === 'right');
      } else if (row.kind === 'toggle') {
        g.fillStyle = '#ffffff'; g.font = '600 32px system-ui';
        g.fillText(fit(row.label, '600 32px system-ui', W - 210 - X), X, y + ROW / 2);
        g.fillStyle = row.value ? '#7fd4ff' : '#3b434a';
        g.beginPath(); g.roundRect(W - 170, y + ROW / 2 - 24, 120, 48, 24); g.fill();
        g.fillStyle = '#ffffff'; g.beginPath(); g.arc(row.value ? W - 74 : W - 146, y + ROW / 2, 19, 0, 7); g.fill();
        g.fillStyle = row.value ? '#7fd4ff' : '#7d8890'; g.font = '600 22px system-ui';
        g.fillText(row.value ? 'on' : 'off', W - 222, y + ROW / 2);
      } else if (row.kind === 'ab') {
        const bw = (W - 2 * X - 20) / 2;
        [[X, 'Keep as A', true], [X + bw + 20, this.A ? (this.showingA ? 'Back (B button)' : 'Show A (B button)') : 'Show A: keep one first', !!this.A]]
          .forEach(([bx, label, on], k) => {
            const hot = h && (k === 0 ? h.x < W / 2 : h.x >= W / 2) && on;
            g.fillStyle = hot ? '#7fd4ff' : '#26313a';
            g.beginPath(); g.roundRect(bx, y + 12, bw, ROW - 24, 16); g.fill();
            g.fillStyle = hot ? '#0b1116' : (on ? '#ffffff' : '#7d8890');
            g.font = '600 28px system-ui'; g.textAlign = 'center';
            g.fillText(fit(label, '600 28px system-ui', bw - 24), bx + bw / 2, y + ROW / 2);
            g.textAlign = 'start';
          });
      }
    });
    tex.needsUpdate = true;
    // show only the used top part of the canvas, bottom edge at the controller
    const frac = used / canvas.height, hM = M * used / W;
    const geo = new THREE.PlaneGeometry(M, hM);
    const uv = geo.attributes.uv;
    for (let k = 0; k < uv.count; k++) uv.setY(k, 1 - (1 - uv.getY(k)) * frac);
    this.vr.mesh.geometry.dispose();
    this.vr.mesh.geometry = geo;
    const a = this.vr.mesh.rotation.x;                 // centre half a height up the tilted plane
    this.vr.mesh.position.set(0, 0.04 + Math.cos(a) * hM / 2, -0.07 + Math.sin(a) * hM / 2);
    this.vr.rows = rows;
    this.vr.used = used;
  }

  // uv of a ray hit on the panel -> row and column; click=true performs the action
  pointVR(uv, click) {
    const { canvas, W, ROW, PAD } = this.vr;
    const px = uv.x * W, py = (1 - uv.y) * canvas.height;
    const i = Math.floor((py - PAD) / ROW);
    const rows = this.vr.rows || this.rows();
    const right = px > W - 135, left = px > W - 245 && !right;
    const col = right ? 'right' : left ? 'left' : 'text';
    const prev = this.vr.hover;
    this.vr.hover = i >= 0 && i < rows.length ? { row: i, col, x: px } : null;
    const changed = !prev !== !this.vr.hover || (prev && (prev.row !== this.vr.hover.row || prev.col !== this.vr.hover.col
      || (prev.x < W / 2) !== (this.vr.hover.x < W / 2)));
    if (changed) this.drawVR();
    if (!click || !this.vr.hover) return;
    const row = rows[i];
    if (row.kind === 'title') {
      const ids = this.rooms().map((r) => r.id);
      const k = ids.indexOf(this.room);
      if (left || right) { this.pinned = true; this.room = ids[(k + (right ? 1 : -1) + ids.length) % ids.length]; }
      else { this.pinned = false; this.room = this.roomAt(); }
      this.refresh();
    } else if (row.kind === 'design') { if (left) this.prevDesign(); else this.nextDesign(); }
    else if (row.kind === 'choice') this.step(row, left ? -1 : 1);
    else if (row.kind === 'toggle') this.toggle(row);
    else if (row.kind === 'ab') { if (px < W / 2) this.saveA(); else this.flipAB(); }
  }
}
