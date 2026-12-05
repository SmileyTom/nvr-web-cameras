// Timeline for one day: a lane per camera, recordings as bars, a playhead.
// Drag (or swipe) to move, wheel / pinch / buttons to zoom, click or tap to pick a moment.
const AXIS = 18;            // px for the time labels
const GUTTER = 26;          // px for the camera icons
const MIN_SPAN = 120;       // s, deepest zoom
const STEPS = [60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600];

export class Timeline {
  constructor(root, {onPick, onHover}) {
    this.root = root;
    this.canvas = root.querySelector('canvas');
    this.context = this.canvas.getContext('2d');
    this.onPick = onPick;
    this.onHover = onHover;
    this.lanes = [];          // [{ref, icon, name}]
    this.bars = [];           // [{lane, start, end, kind, coverage, mark, item}]
    this.bands = [];          // [{lane, start, end}] background, e.g. nest box occupied
    this.dayStart = 0; this.dayEnd = 86400;
    this.viewStart = 0; this.viewEnd = 86400;
    this.playhead = null;
    this.now = null;          // end of available time (today), null for past days
    this.pointers = new Map();
    this.drag = null;
    this.touchedAt = 0;       // last user interaction; the view follows the playhead only when idle
    this.frame = 0;
    new ResizeObserver(() => this.resize()).observe(root);
    this.canvas.addEventListener('pointerdown', e => this.down(e));
    this.canvas.addEventListener('pointermove', e => this.move(e));
    this.canvas.addEventListener('pointerup', e => this.up(e));
    this.canvas.addEventListener('pointercancel', e => { this.pointers.delete(e.pointerId); this.drag = null; });
    this.canvas.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') this.onHover(null); });
    this.canvas.addEventListener('wheel', e => this.wheel(e), {passive: false});
    root.querySelector('[data-zoom="in"]')?.addEventListener('click', () => this.zoomBy(0.5));
    root.querySelector('[data-zoom="out"]')?.addEventListener('click', () => this.zoomBy(2));
  }

  // ---------- data ----------
  setDay(dayStart, dayEnd, now) {
    const changed = dayStart !== this.dayStart;
    this.dayStart = dayStart; this.dayEnd = dayEnd; this.now = now;
    if (changed) { this.viewStart = dayStart; this.viewEnd = dayEnd; }
    this.request();
  }
  secondsPerPixel() { return (this.viewEnd - this.viewStart) / Math.max(1, this.canvas.clientWidth - GUTTER); }
  setData(lanes, bars, bands = []) { this.lanes = lanes; this.bars = bars; this.bands = bands; this.request(); }
  setPlayhead(seconds, follow) {
    this.playhead = seconds;
    if (follow && seconds != null && Date.now() - this.touchedAt > 5000) {
      const span = this.viewEnd - this.viewStart;
      if (seconds < this.viewStart || seconds > this.viewEnd - span * 0.05) this.setView(seconds - span * 0.3, seconds + span * 0.7);
    }
    this.request();
  }
  reveal(seconds) {    // make sure a moment is visible, e.g. when a recording is picked from the list
    const span = this.viewEnd - this.viewStart;
    if (seconds < this.viewStart || seconds > this.viewEnd) this.setView(seconds - span / 2, seconds + span / 2);
  }

  // ---------- geometry ----------
  get width() { return this.canvas.clientWidth; }
  get height() { return this.canvas.clientHeight; }
  laneHeight() { return this.lanes.length ? Math.max(6, Math.min(16, (this.height - AXIS - 2) / this.lanes.length)) : 0; }
  xOf(seconds) { return GUTTER + (seconds - this.viewStart) / (this.viewEnd - this.viewStart) * (this.width - GUTTER); }
  timeAt(x) { return this.viewStart + (Math.max(GUTTER, x) - GUTTER) / (this.width - GUTTER) * (this.viewEnd - this.viewStart); }
  laneAt(y) {
    const index = Math.floor((y - AXIS) / this.laneHeight());
    return index >= 0 && index < this.lanes.length ? this.lanes[index].ref : null;
  }
  setView(start, end) {
    const max = this.dayEnd - this.dayStart;
    let span = Math.min(max, Math.max(MIN_SPAN, end - start));
    start = Math.min(this.dayEnd - span, Math.max(this.dayStart, start));
    this.viewStart = start; this.viewEnd = start + span;
    this.request();
  }
  zoomBy(factor, around) {
    const span = this.viewEnd - this.viewStart;
    const anchor = around ?? (this.playhead != null && this.playhead >= this.viewStart && this.playhead <= this.viewEnd ? this.playhead : this.viewStart + span / 2);
    const ratio = (anchor - this.viewStart) / span;
    const next = span * factor;
    this.touchedAt = Date.now();
    this.setView(anchor - next * ratio, anchor + next * (1 - ratio));
  }

  // ---------- input ----------
  local(event) { const rect = this.canvas.getBoundingClientRect(); return [event.clientX - rect.left, event.clientY - rect.top]; }
  down(event) {
    this.canvas.setPointerCapture(event.pointerId);
    this.pointers.set(event.pointerId, this.local(event));
    this.touchedAt = Date.now();
    if (this.pointers.size === 1) {
      const [x, y] = this.local(event);
      this.drag = {x, y, viewStart: this.viewStart, moved: false};
    } else if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.drag = {pinch: Math.abs(a[0] - b[0]) || 1, span: this.viewEnd - this.viewStart, anchor: this.timeAt((a[0] + b[0]) / 2), moved: true};
    }
  }
  move(event) {
    const [x, y] = this.local(event);
    if (!this.pointers.has(event.pointerId)) {
      if (event.pointerType === 'mouse') this.onHover({time: this.timeAt(x), lane: this.laneAt(y), x});
      return;
    }
    this.pointers.set(event.pointerId, [x, y]);
    const drag = this.drag;
    if (!drag) return;
    this.touchedAt = Date.now();
    if (drag.pinch && this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      const span = drag.span * drag.pinch / (Math.abs(a[0] - b[0]) || 1);
      const ratio = ((a[0] + b[0]) / 2 - GUTTER) / (this.width - GUTTER);
      this.setView(drag.anchor - span * ratio, drag.anchor + span * (1 - ratio));
    } else if (!drag.pinch) {
      if (Math.abs(x - drag.x) > 4) drag.moved = true;
      if (drag.moved) {
        const shift = (x - drag.x) / (this.width - GUTTER) * (this.viewEnd - this.viewStart);
        const span = this.viewEnd - this.viewStart;
        this.setView(drag.viewStart - shift, drag.viewStart - shift + span);
        this.onHover(null);
      }
    }
  }
  up(event) {
    const [x, y] = this.local(event);
    this.pointers.delete(event.pointerId);
    const drag = this.drag;
    if (this.pointers.size === 0) this.drag = null;
    if (drag && !drag.moved && !drag.pinch && x >= GUTTER) this.onPick({time: this.timeAt(x), lane: this.laneAt(y)});
  }
  wheel(event) {
    event.preventDefault();
    this.touchedAt = Date.now();
    const [x] = this.local(event);
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      const span = this.viewEnd - this.viewStart;
      const shift = event.deltaX / (this.width - GUTTER) * span;
      this.setView(this.viewStart + shift, this.viewEnd + shift);
    } else {
      this.zoomBy(Math.exp(event.deltaY * 0.0025), this.timeAt(x));
    }
  }

  // ---------- drawing ----------
  resize() {
    const ratio = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(this.width * ratio);
    this.canvas.height = Math.round(this.height * ratio);
    this.context.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.request();
  }
  request() { if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.draw(); }); }
  colour(name) {
    this.colours ??= {};
    return this.colours[name] ??= getComputedStyle(this.root).getPropertyValue(`--${name}`).trim() || '#888';
  }
  draw() {
    const g = this.context, w = this.width, h = this.height;
    if (!w || !h) return;
    g.clearRect(0, 0, w, h);
    const laneH = this.laneHeight();
    const span = this.viewEnd - this.viewStart;

    // lanes
    this.lanes.forEach((lane, index) => {
      const top = AXIS + index * laneH;
      if (index % 2) { g.fillStyle = 'rgba(255,255,255,.035)'; g.fillRect(GUTTER, top, w - GUTTER, laneH); }
      g.font = `${Math.min(12, laneH - 2)}px system-ui, sans-serif`;
      g.textBaseline = 'middle'; g.textAlign = 'center';
      g.fillStyle = '#bcb0be';
      g.fillText(lane.icon || '•', GUTTER / 2, top + laneH / 2 + 0.5);
    });
    const laneIndex = new Map(this.lanes.map((lane, index) => [lane.ref, index]));

    // future (today after now)
    if (this.now != null && this.now < this.viewEnd) {
      const x = Math.max(GUTTER, this.xOf(this.now));
      g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(x, AXIS, w - x, h - AXIS);
    }

    // bands (e.g. nest box occupied): a tinted strip behind the bars of that lane
    // (unsicher: hatched, e.g. departure not determined; befund: a warning marker, drawn after the bars)
    for (const band of this.bands) {
      const index = laneIndex.get(band.lane);
      if (band.befund || index === undefined || band.end < this.viewStart || band.start > this.viewEnd) continue;
      const x1 = Math.max(GUTTER, this.xOf(band.start)), x2 = Math.min(w, this.xOf(band.end));
      const top = AXIS + index * laneH, width = Math.max(1, x2 - x1);
      if (band.unsicher) {
        g.save(); g.beginPath(); g.rect(x1, top, width, laneH); g.clip();
        g.strokeStyle = 'rgba(245,200,102,.45)'; g.lineWidth = 1;
        for (let x = x1 - laneH; x < x2; x += 6) { g.beginPath(); g.moveTo(x, top + laneH); g.lineTo(x + laneH, top); g.stroke(); }
        g.restore();
        continue;
      }
      g.fillStyle = 'rgba(245,200,102,.16)'; g.fillRect(x1, top, width, laneH);
      g.fillStyle = 'rgba(245,200,102,.75)'; g.fillRect(x1, top + laneH - 1.5, width, 1.5);
    }

    // bars: coverage first, events on top
    for (const pass of [true, false]) {
      for (const bar of this.bars) {
        if (bar.coverage !== pass || bar.end < this.viewStart || bar.start > this.viewEnd) continue;
        const index = laneIndex.get(bar.lane);
        if (index === undefined) continue;
        const x1 = Math.max(GUTTER, this.xOf(bar.start)), x2 = Math.min(w, this.xOf(bar.end));
        const top = AXIS + index * laneH;
        if (pass) { g.fillStyle = 'rgba(129,147,184,.38)'; g.fillRect(x1, top + 1, Math.max(1, x2 - x1), laneH - 2); }
        else {
          g.fillStyle = this.colour(`kind-${bar.kind}`); g.fillRect(x1, top + 2, Math.max(2, x2 - x1), laneH - 4);
          if (bar.mark) {   // conspicuously long (night analysis): a warning cap above the bar
            g.fillStyle = '#ffb02e'; g.fillRect(x1 - 1, top, Math.max(4, x2 - x1 + 2), 2.5);
          }
        }
      }
    }

    // findings of the night analysis (e.g. a marten at the nest box): a red marker across the lane
    for (const band of this.bands) {
      const index = laneIndex.get(band.lane);
      if (!band.befund || index === undefined || band.start < this.viewStart || band.start > this.viewEnd) continue;
      const x = Math.round(this.xOf(band.start)), top = AXIS + index * laneH;
      if (x < GUTTER) continue;
      g.fillStyle = '#ff5c5c'; g.fillRect(x - 1, top, 3, laneH); g.fillRect(x - 4, top, 9, 3);
    }

    // axis
    const step = STEPS.find(s => s / span * (w - GUTTER) >= 64) || STEPS.at(-1);
    g.font = '10px system-ui, sans-serif'; g.textBaseline = 'middle'; g.textAlign = 'left';
    for (let t = this.dayStart + Math.ceil((this.viewStart - this.dayStart) / step) * step; t <= this.viewEnd; t += step) {
      const x = Math.round(this.xOf(t)) + 0.5;
      g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(x, AXIS - 4, 1, h - AXIS + 4);
      g.fillStyle = '#9d93a9';
      g.fillText(new Date(t * 1000).toLocaleTimeString('de-DE', {hour: '2-digit', minute: '2-digit'}), x + 3, AXIS / 2);
    }

    // playhead
    if (this.playhead != null && this.playhead >= this.viewStart && this.playhead <= this.viewEnd) {
      const x = Math.round(this.xOf(this.playhead)) + 0.5;
      g.fillStyle = '#f7f2ec'; g.fillRect(x - 0.5, AXIS - 2, 2, h - AXIS + 2);
      g.beginPath(); g.moveTo(x - 5, AXIS - 7); g.lineTo(x + 6, AXIS - 7); g.lineTo(x + 0.5, AXIS - 1); g.closePath(); g.fill();
    }
  }
}
