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

  // one list of rows both UIs draw
  rows() {
    const cfg = this.conf.cfg, room = this.room, R = [];
    R.push({ kind: 'title', label: room ? this.roomName(room) : 'Outside', sub: this.pinned ? 'chosen' : 'where you stand' });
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
  makeVR() {
    const W = 512, ROW = 56;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = ROW * 12;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const h = 0.22 * canvas.height / W;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.22, h),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, toneMapped: false, depthTest: false }));
    mesh.renderOrder = 10;
    mesh.position.set(0, 0.05, -0.11);
    mesh.rotation.x = -0.9;
    mesh.visible = false;
    this.vr = { canvas, tex, mesh, W, ROW, hover: null };
    this.listeners.push(() => this.drawVR());
    this.drawVR();
    return mesh;
  }

  drawVR() {
    if (!this.vr) return;
    const { canvas, tex, W, ROW, hover } = this.vr;
    const g = canvas.getContext('2d');
    const rows = this.rows();
    canvas.height = ROW * rows.length + 8;
    g.clearRect(0, 0, W, canvas.height);
    g.fillStyle = 'rgba(18,18,22,0.92)';
    g.beginPath(); g.roundRect(0, 0, W, canvas.height, 22); g.fill();
    rows.forEach((row, i) => {
      const y = 4 + i * ROW;
      const hot = hover && hover.row === i;
      if (hot && row.kind !== 'title') { g.fillStyle = 'rgba(127,212,255,0.16)'; g.fillRect(8, y + 3, W - 16, ROW - 6); }
      g.fillStyle = '#eee';
      g.textBaseline = 'middle';
      if (row.kind === 'title') {
        g.font = '600 28px system-ui'; g.fillText(row.label, 22, y + ROW / 2 - 6);
        g.font = '18px system-ui'; g.fillStyle = '#9ab'; g.fillText(row.sub, 22, y + ROW / 2 + 18);
        g.fillStyle = '#7fd4ff'; g.font = '30px system-ui'; g.fillText('◂', W - 96, y + ROW / 2); g.fillText('▸', W - 46, y + ROW / 2);
      } else if (row.kind === 'choice') {
        g.font = '20px system-ui'; g.fillStyle = '#9ab'; g.fillText(row.label, 22, y + 16);
        const o = row.opts.find((x) => x.id === row.value);
        g.font = '24px system-ui'; g.fillStyle = '#fff'; g.fillText(o ? o.name : row.value, 22, y + 40);
        g.fillStyle = '#7fd4ff'; g.font = '30px system-ui'; g.fillText('◂', W - 96, y + ROW / 2); g.fillText('▸', W - 46, y + ROW / 2);
      } else if (row.kind === 'toggle') {
        g.font = '24px system-ui'; g.fillText(row.label, 22, y + ROW / 2);
        g.fillStyle = row.value ? '#7fd4ff' : '#444';
        g.beginPath(); g.roundRect(W - 96, y + 14, 70, 28, 14); g.fill();
        g.fillStyle = '#fff'; g.beginPath(); g.arc(row.value ? W - 40 : W - 82, y + 28, 11, 0, 7); g.fill();
      } else if (row.kind === 'ab') {
        g.font = '22px system-ui';
        g.fillStyle = '#2c2c34'; g.beginPath(); g.roundRect(18, y + 8, 220, ROW - 16, 10); g.fill();
        g.beginPath(); g.roundRect(W - 238, y + 8, 220, ROW - 16, 10); g.fill();
        g.fillStyle = '#fff';
        g.fillText('Keep as A', 40, y + ROW / 2);
        g.fillText(this.A ? (this.showingA ? 'Back (B button)' : 'Show A (B button)') : '—', W - 222, y + ROW / 2);
      }
    });
    tex.needsUpdate = true;
    const h = 0.22 * canvas.height / W;
    this.vr.mesh.geometry.dispose();
    this.vr.mesh.geometry = new THREE.PlaneGeometry(0.22, h);
    this.vr.rows = rows;
  }

  // uv of a ray hit on the panel -> row and column; click=true performs the action
  pointVR(uv, click) {
    const { canvas, W, ROW } = this.vr;
    const px = uv.x * W, py = (1 - uv.y) * canvas.height;
    const i = Math.floor((py - 4) / ROW);
    const rows = this.vr.rows || this.rows();
    const prev = this.vr.hover && this.vr.hover.row;
    this.vr.hover = i >= 0 && i < rows.length ? { row: i } : null;
    if (prev !== (this.vr.hover && this.vr.hover.row)) this.drawVR();
    if (!click || !this.vr.hover) return;
    const row = rows[i];
    const right = px > W - 70, left = px > W - 120 && !right;
    if (row.kind === 'title') {
      const ids = this.rooms().map((r) => r.id);
      const k = ids.indexOf(this.room);
      if (left || right) { this.pinned = true; this.room = ids[(k + (right ? 1 : -1) + ids.length) % ids.length]; }
      else { this.pinned = false; this.room = this.roomAt(); }
      this.refresh();
    } else if (row.kind === 'choice') this.step(row, left ? -1 : 1);
    else if (row.kind === 'toggle') this.toggle(row);
    else if (row.kind === 'ab') { if (px < W / 2) this.saveA(); else this.flipAB(); }
  }
}
