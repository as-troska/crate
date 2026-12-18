import { GIFEncoder, quantize, applyPalette } from "gifenc";
import { imgUrl } from "./imgUrl";
import { sortKey } from "./SpinPicker";

// ─── Spin GIF ─────────────────────────────────────────────────────────────
// Draws a spin of the picker that lands on a given record, frame by frame on
// a canvas, in the style of the current view (coverflow, side by side or
// grid), and encodes it as an animated GIF.

const FPS = 20;
const FRAME_MS = 1000 / FPS;
const HOLD_MS = 5000;           // last frame stays up this long before the loop restarts
const FLOW_ANGLE = 74;
const W = 440;

const easeOut = (t) => 1 - Math.pow(1 - t, 4.5);
const easeSoft = (t) => 1 - Math.pow(1 - t, 3);
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const mod = (a, n) => ((a % n) + n) % n;
// crate-pop: 1 → 1.08 at 40% → 1.04
const pop = (k) => (k <= 0 ? 1 : k < 0.4 ? 1 + 0.08 * easeSoft(k / 0.4) : 1.08 - 0.04 * easeSoft(Math.min(1, (k - 0.4) / 0.6)));

function loadImage(url) {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

async function loadCovers(albums) {
  const map = new Map();
  await Promise.all([...new Set(albums)].map(async (a) => {
    map.set(a, await loadImage(a.coverImage ? imgUrl(a.coverImage) : null));
  }));
  return map;
}

function fitText(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(s + "…").width > maxW) s = s.slice(0, -1);
  return s.trimEnd() + "…";
}

// Letter-spaced text (canvas letterSpacing is not everywhere yet)
function spacedText(ctx, text, x, y, spacing) {
  const chars = [...text];
  const total = chars.reduce((w, c) => w + ctx.measureText(c).width, 0) + spacing * (chars.length - 1);
  let cx = x - total / 2;
  const align = ctx.textAlign;
  ctx.textAlign = "left";
  for (const c of chars) {
    ctx.fillText(c, cx, y);
    cx += ctx.measureText(c).width + spacing;
  }
  ctx.textAlign = align;
}

// A sleeve: the cover, or a dark square with title and artist when there is none
function drawSleeve(ctx, img, album, x, y, s) {
  if (img) {
    ctx.drawImage(img, x, y, s, s);
    return;
  }
  ctx.fillStyle = "#111";
  ctx.fillRect(x, y, s, s);
  ctx.fillStyle = "#777";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `${Math.max(9, s * 0.07)}px sans-serif`;
  ctx.fillText(fitText(ctx, album.title, s - 16), x + s / 2, y + s / 2 - 6);
  ctx.font = `${Math.max(7, s * 0.05)}px monospace`;
  ctx.fillText(fitText(ctx, album.artist.toUpperCase(), s - 16), x + s / 2, y + s / 2 + 10);
}

// One sleeve in coverflow: a 3D-rotated square drawn as thin vertical strips,
// each scaled by its own depth, which gives the CSS perspective look.
function drawFlowSleeve(ctx, src, cx, cy, X, Z, deg, s, persp) {
  const phi = (deg * Math.PI) / 180;
  const cos = Math.cos(phi), sin = Math.sin(phi);
  const N = Math.max(8, Math.round((s * Math.abs(cos)) / 2));
  const srcW = src.width, srcH = src.height;
  for (let j = 0; j < N; j++) {
    const u0 = -s / 2 + (s * j) / N;
    const u1 = -s / 2 + (s * (j + 1)) / N;
    const p = (u) => {
      const z = Z - u * sin;
      const f = persp / (persp - z);
      return { x: cx + (X + u * cos) * f, h: s * f };
    };
    const a = p(u0), b = p(u1);
    const h = (a.h + b.h) / 2;
    const left = Math.min(a.x, b.x);
    const w = Math.abs(b.x - a.x) + 0.6; // overlap a hair so no seams show
    ctx.drawImage(src, (srcW * j) / N, 0, srcW / N, srcH, left, cy - h / 2, w, h);
  }
}

// A square canvas with the sleeve, so coverflow strips can sample a missing cover too
function sleeveCanvas(img, album, s) {
  const c = document.createElement("canvas");
  c.width = c.height = Math.round(s);
  drawSleeve(c.getContext("2d"), img, album, 0, 0, c.width);
  return c;
}

// The glow behind the reel, drawn once and reused for every frame. A fixed
// bit of noise breaks up the banding a 256-colour palette gives a soft gradient;
// it is the same in every frame, so it costs nothing in the frame diffs.
const bgCache = new Map();
function drawBackground(ctx, theme, H) {
  const key = `${theme.surface}|${theme.bg}|${H}`;
  let bg = bgCache.get(key);
  if (!bg) {
    bg = document.createElement("canvas");
    bg.width = W; bg.height = H;
    const c = bg.getContext("2d", { willReadFrequently: true });
    const g = c.createRadialGradient(W / 2, H * 0.45, 0, W / 2, H * 0.45, Math.hypot(W / 2, H * 0.55));
    g.addColorStop(0, theme.surface);
    g.addColorStop(0.7, theme.bg);
    g.addColorStop(1, theme.bg);
    c.fillStyle = g;
    c.fillRect(0, 0, W, H);
    const img = c.getImageData(0, 0, W, H);
    let seed = 1234567;
    for (let i = 0; i < img.data.length; i += 4) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const n = ((seed >> 16) % 7) - 3;
      img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
    }
    c.putImageData(img, 0, 0);
    bgCache.set(key, bg);
  }
  ctx.drawImage(bg, 0, 0);
}

function drawPointer(ctx, theme, x, y, angle, scale = 1, alpha = 1, flip = false) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(x, y);
  if (flip) ctx.rotate(Math.PI);
  ctx.rotate(angle);
  ctx.scale(scale, scale);
  ctx.fillStyle = theme.accent;
  ctx.beginPath();
  ctx.moveTo(-9, 0); ctx.lineTo(9, 0); ctx.lineTo(0, 24); ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// Text under the reel: the sort key while spinning, then the record
function drawCaption(ctx, o, y, spinning, landedAt, now, key) {
  const { theme, feel, fonts, t, album, sort } = o;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  if (landedAt == null || now < landedAt) {
    ctx.fillStyle = theme.accent;
    ctx.font = `${feel.titleSerif ? "italic 500" : "700"} 44px ${fonts.display}`;
    ctx.fillText(key, W / 2, y + 42);
    if (spinning) {
      ctx.globalAlpha = 0.65 + 0.35 * Math.cos((now / 1200) * Math.PI * 2);
      ctx.font = `10px ${fonts.mono}`;
      const label = `${t.spin_spinning}${t["sort_" + sort] ? " · " + t["sort_" + sort] : ""}`.toUpperCase();
      spacedText(ctx, label, W / 2, y + 64, 1.8);
      ctx.globalAlpha = 1;
    }
    return;
  }
  // slide up and fade in (crate-slideup 360ms)
  const k = easeSoft(clamp01((now - landedAt) / 360));
  const dy = (1 - k) * 14;
  ctx.globalAlpha = k;
  ctx.fillStyle = theme.ink;
  ctx.font = `${feel.titleSerif ? "italic 500 30px" : "650 24px"} ${fonts.display}`;
  ctx.fillText(fitText(ctx, album.title, W - 40), W / 2, y + 30 + dy);
  ctx.fillStyle = theme.inkMuted;
  ctx.font = `14px ${fonts.ui}`;
  const sub = [album.artist, album.year > 0 ? album.year : null, album.genres?.[0]].filter(Boolean).join("  ·  ");
  ctx.fillText(fitText(ctx, sub, W - 40), W / 2, y + 54 + dy);
  ctx.globalAlpha = 1;
}

function drawMark(ctx, o, H) {
  ctx.fillStyle = o.theme.inkDim;
  ctx.font = `9px ${o.fonts.mono}`;
  ctx.textAlign = "center";
  spacedText(ctx, (o.t.appName || "Crate").toUpperCase(), W / 2, H - 12, 3);
}

// ── Reel (coverflow / side by side) ──
function reelScene(o, covers) {
  const { pool, mode } = o;
  const flow = mode === "flow";
  const n = pool.length;
  const wi = Math.max(0, pool.indexOf(o.album));
  const dist = 30 + Math.floor(Math.random() * 8);
  const spinMs = 2600 + dist * 34;
  const size = flow ? 190 : 170;
  const GAP = 14;
  const step = size + GAP;
  const rad = (FLOW_ANGLE * Math.PI) / 180;
  const flowSafeX = (size / 2) * (1 + Math.cos(rad)) + 6;
  const flowSpacing = Math.round(size * 0.2);
  const reelH = flow ? Math.round(size * 1.12) + 40 : size + 24;
  const viewTop = 34;
  const cy = viewTop + reelH / 2;
  const capY = viewTop + reelH + 18;
  const H = Math.round(capY + 96);
  const persp = size * 4;
  const range = flow
    ? Math.min(14, Math.ceil((W / 2 - flowSafeX) / flowSpacing) + 2)
    : Math.ceil(W / 2 / step) + 1;
  // reel slot k holds the record k places before the winner, in sort order
  const albumAt = (k) => pool[mod(wi + k - dist, n)];
  const needed = [];
  for (let k = -range; k <= dist + range; k++) needed.push(albumAt(k));

  const strips = new Map();
  const stripSrc = (a) => {
    if (!strips.has(a)) strips.set(a, sleeveCanvas(covers.get(a), a, 300));
    return strips.get(a);
  };

  const view = document.createElement("canvas");
  view.width = W; view.height = reelH;
  const vctx = view.getContext("2d");
  const hasFilter = "filter" in vctx;
  const scratch = document.createElement("canvas");
  scratch.width = W; scratch.height = reelH;
  const scratchCtx = scratch.getContext("2d");

  let lastIdx = 0, lastTickAt = -1e9;
  return {
    H,
    needed,
    duration: spinMs + (flow ? 1400 : 700),
    draw(ctx, now) {
      const k = clamp01(now / spinMs);
      const p = dist * easeOut(k);
      const landedAt = k >= 1 ? spinMs : null;
      const idx = Math.round(p);
      if (idx !== lastIdx) { lastIdx = idx; lastTickAt = now; }
      const landK = landedAt == null ? 0 : clamp01((now - landedAt) / 420);
      const popK = landedAt == null ? 0 : clamp01((now - landedAt) / 520);
      // coverflow: after the pop the winner keeps growing until it fills the reel
      const zoomK = flow && landedAt != null ? easeInOut(clamp01((now - landedAt - 450) / 700)) : 0;
      const winScale = pop(popK) + 0.2 * zoomK;

      drawBackground(ctx, o.theme, H);

      // sleeves, far ones first
      vctx.clearRect(0, 0, W, reelH);
      const items = [];
      for (let i = Math.floor(p - range); i <= Math.ceil(p + range); i++) items.push(i);
      items.sort((a, b) => Math.abs(b - p) - Math.abs(a - p));
      const top = (reelH - size) / 2;
      for (const i of items) {
        const off = i - p;
        const abs = Math.abs(off);
        const a = albumAt(i);
        const isWinner = landedAt != null && i === dist;
        const dim = landedAt != null && !isWinner ? landK : 0;
        vctx.save();
        // coverflow dims the rest by darkening, not fading, so nothing shows through
        if (!flow || !hasFilter) vctx.globalAlpha = 1 - dim * (flow ? 0.55 : 0.65);
        if (hasFilter && dim > 0) vctx.filter = flow ? `grayscale(${0.6 * dim}) brightness(${1 - 0.45 * dim})` : `grayscale(${0.6 * dim})`;
        if (flow) {
          const ang = Math.max(-1, Math.min(1, off));
          const x = abs <= 1 ? off * flowSafeX : Math.sign(off) * (flowSafeX + (abs - 1) * flowSpacing);
          const depth = -Math.min(abs, 1) * size * 0.5 - Math.max(0, abs - 1) * 12;
          if (isWinner) {
            const s = size * winScale;
            drawSleeve(vctx, covers.get(a), a, W / 2 - s / 2, reelH / 2 - s / 2, s);
          } else if (dim > 0) {
            // strips overlap a hair; dim the whole sleeve at once so no seams show
            scratchCtx.clearRect(0, 0, W, reelH);
            drawFlowSleeve(scratchCtx, stripSrc(a), W / 2, reelH / 2, x, depth, -ang * FLOW_ANGLE, size, persp);
            vctx.drawImage(scratch, 0, 0);
          } else {
            drawFlowSleeve(vctx, stripSrc(a), W / 2, reelH / 2, x, depth, -ang * FLOW_ANGLE, size, persp);
          }
        } else {
          const sc = isWinner ? pop(popK) : 1 - 0.14 * dim;
          const s = size * sc;
          const x = W / 2 + off * step - s / 2;
          vctx.shadowColor = "rgba(0,0,0,0.45)";
          vctx.shadowBlur = 20;
          vctx.shadowOffsetY = 10;
          vctx.fillStyle = "#111";
          vctx.fillRect(x, top + (size - s) / 2, s, s);
          vctx.shadowColor = "transparent";
          drawSleeve(vctx, covers.get(a), a, x, top + (size - s) / 2, s);
        }
        vctx.restore();
        if (isWinner) {
          const s = size * winScale;
          vctx.strokeStyle = o.theme.accent;
          vctx.lineWidth = 2;
          vctx.strokeRect(W / 2 - s / 2 - 5, reelH / 2 - s / 2 - 5, s + 10, s + 10);
        }
      }
      // fade the ends of the reel into the background
      const edge = flow ? 0.12 : 0.22;
      const mask = vctx.createLinearGradient(0, 0, W, 0);
      mask.addColorStop(0, "rgba(0,0,0,0)");
      mask.addColorStop(edge, "#000");
      mask.addColorStop(1 - edge, "#000");
      mask.addColorStop(1, "rgba(0,0,0,0)");
      vctx.globalCompositeOperation = "destination-in";
      vctx.fillStyle = mask;
      vctx.fillRect(0, 0, W, reelH);
      vctx.globalCompositeOperation = "source-over";
      ctx.drawImage(view, 0, viewTop);

      // pointer kicks back each time a sleeve passes it
      const kick = clamp01((now - lastTickAt) / 140);
      drawPointer(ctx, o.theme, W / 2, viewTop - 26, (-22 * (1 - easeSoft(kick)) * Math.PI) / 180);
      drawPointer(ctx, o.theme, W / 2, viewTop + reelH + 14, 0, 0.64, 0.5, true);

      drawCaption(ctx, o, capY, k < 1, landedAt, now, sortKey(albumAt(idx), o.sort, o.t.date_locale));
      drawMark(ctx, o, H);
    },
  };
}

// ── Grid: a light hops through a stretch of the sort and settles on the record ──
function gridScene(o, covers) {
  const { pool } = o;
  const n = pool.length;
  const wi = Math.max(0, pool.indexOf(o.album));
  const N = Math.min(15, n);
  const cols = Math.min(5, N);
  const rows = Math.ceil(N / cols);
  const gap = 8;
  const cell = Math.floor((W - 48 - gap * (cols - 1)) / cols);
  const gridW = cols * cell + gap * (cols - 1);
  const gridH = rows * cell + gap * (rows - 1);
  const gx = (W - gridW) / 2, gy = 26;
  const capY = gy + gridH + 18;
  const H = Math.round(capY + 96);
  const st = Math.max(0, Math.min(wi - Math.floor(Math.random() * N), n - N));
  const cells = pool.slice(st, st + N);
  const target = wi - st;

  const from = Math.floor(Math.random() * N);
  let hops = mod(target - from, N) || N;
  while (hops < Math.max(20, N)) hops += N;
  const total = 4200;
  const weights = Array.from({ length: hops }, (_, k) => 1 + 16 * Math.pow((k + 1) / hops, 3.5));
  const wsum = weights.reduce((a, b) => a + b, 0);
  const times = [];
  let at = 0;
  for (let k = 0; k < hops; k++) { at += (total * weights[k]) / wsum; times.push(at); }
  const hasFilter = "filter" in document.createElement("canvas").getContext("2d");

  return {
    H,
    needed: cells,
    duration: total + 1700,
    draw(ctx, now) {
      let h = -1, hopAt = 0;
      for (let k = 0; k < hops && times[k] <= now; k++) { h = mod(from + k + 1, N); hopAt = times[k]; }
      const landedAt = now >= total ? times[hops - 1] : null;
      const spinning = h >= 0 && landedAt == null;
      const landK = landedAt == null ? 0 : clamp01((now - landedAt) / 420);
      const popK = landedAt == null ? 0 : clamp01((now - landedAt) / 520);
      // after the pop, the winner flies to the middle and fills the grid's height
      const zoomK = landedAt == null ? 0 : easeInOut(clamp01((now - landedAt - 450) / 700));
      const big = Math.min(gridW, gridH) - 6;

      drawBackground(ctx, o.theme, H);
      const order = cells.map((_, i) => i).sort((a, b) => (a === h) - (b === h));
      const lastRow = rows - 1;
      for (const i of order) {
        const a = cells[i];
        const col = i % cols, row = Math.floor(i / cols);
        const on = i === h;
        const isWinner = on && landedAt != null;
        const dim = h >= 0 && !on;
        let sc = 1;
        if (isWinner) sc = 1.07 + 0.07 * easeSoft(landK) + (pop(popK) - 1);
        else if (on) sc = 1 + 0.07 * clamp01((now - hopAt) / 90);
        // grow inwards at the edges
        const ox = col === 0 ? 0 : col === cols - 1 ? 1 : 0.5;
        const oy = row === 0 ? 0 : row === lastRow ? 1 : 0.5;
        const x0 = gx + col * (cell + gap), y0 = gy + row * (cell + gap);
        let s = cell * sc;
        let x = x0 + (cell - s) * ox, y = y0 + (cell - s) * oy;
        if (isWinner && zoomK > 0) {
          // the rest of the grid sinks back behind it
          ctx.save();
          ctx.globalAlpha = 0.55 * zoomK;
          ctx.fillStyle = o.theme.bg;
          ctx.fillRect(0, 0, W, gy + gridH + 12);
          ctx.restore();
          const s1 = big;
          const x1 = W / 2 - s1 / 2, y1 = gy + gridH / 2 - s1 / 2;
          x += (x1 - x) * zoomK; y += (y1 - y) * zoomK; s += (s1 - s) * zoomK;
        }
        ctx.save();
        if (dim) {
          ctx.globalAlpha = landedAt != null ? 0.42 - 0.2 * landK : 0.42;
          if (hasFilter && landK > 0) ctx.filter = `grayscale(${0.7 * landK})`;
        }
        if (on) {
          ctx.shadowColor = o.theme.accent;
          ctx.shadowBlur = 24 + 16 * zoomK;
        } else {
          ctx.shadowColor = "rgba(0,0,0,0.4)";
          ctx.shadowBlur = 12;
          ctx.shadowOffsetY = 6;
        }
        ctx.fillStyle = "#111";
        ctx.fillRect(x, y, s, s);
        ctx.restore();
        ctx.save();
        if (dim) {
          ctx.globalAlpha = landedAt != null ? 0.42 - 0.2 * landK : 0.42;
          if (hasFilter && landK > 0) ctx.filter = `grayscale(${0.7 * landK})`;
        }
        drawSleeve(ctx, covers.get(a), a, x, y, s);
        ctx.restore();
        if (on) {
          ctx.strokeStyle = o.theme.accent;
          ctx.lineWidth = 2;
          const pad = 1 + 4 * zoomK;
          ctx.strokeRect(x - pad, y - pad, s + pad * 2, s + pad * 2);
        }
      }
      const key = h >= 0 ? sortKey(cells[h], o.sort, o.t.date_locale) : "";
      drawCaption(ctx, o, capY, spinning, landedAt, now, key);
      drawMark(ctx, o, H);
    },
  };
}

// Pixels that changed since the last frame; the rest become transparent so
// the previous frame shows through, which keeps the file much smaller.
// Returns null when nothing changed.
function diffFrame(rgba, prev, px, first) {
  if (first) {
    prev.set(rgba);
    const palette = quantize(rgba, 256);
    return { index: applyPalette(rgba, palette), opts: { palette, repeat: 0 } };
  }
  const changed = new Uint8Array(px);
  let count = 0;
  for (let i = 0; i < px; i++) {
    const j = i * 4;
    const d = Math.abs(rgba[j] - prev[j]) + Math.abs(rgba[j + 1] - prev[j + 1]) + Math.abs(rgba[j + 2] - prev[j + 2]);
    if (d > 9) { changed[i] = 1; count++; }
  }
  if (count === 0) return null;
  const compact = new Uint8Array(count * 4);
  for (let i = 0, c = 0; i < px; i++) {
    if (!changed[i]) continue;
    const j = i * 4;
    compact[c++] = rgba[j]; compact[c++] = rgba[j + 1]; compact[c++] = rgba[j + 2]; compact[c++] = 255;
    prev[j] = rgba[j]; prev[j + 1] = rgba[j + 1]; prev[j + 2] = rgba[j + 2];
  }
  const palette = quantize(compact, 255);
  const index = applyPalette(rgba, palette);
  const transparentIndex = palette.length;
  palette.push([0, 0, 0]);
  for (let i = 0; i < px; i++) if (!changed[i]) index[i] = transparentIndex;
  return { index, opts: { palette, transparent: true, transparentIndex, dispose: 1 } };
}

// o: { album, pool, mode: "flow" | "flat" | "grid", sort, theme, feel, fonts, t }
export async function renderSpinGif(o, onProgress) {
  const pool = o.pool.includes(o.album) ? o.pool : [o.album, ...o.pool];
  const opts = { ...o, pool };
  const fontSpecs = [
    `italic 500 30px ${o.fonts.display}`, `700 44px ${o.fonts.display}`,
    `14px ${o.fonts.ui}`, `10px ${o.fonts.mono}`,
  ];
  await Promise.all(fontSpecs.map((f) => document.fonts?.load(f).catch(() => {})));

  const covers = new Map();
  const scene = (o.mode === "grid" ? gridScene : reelScene)(opts, covers);
  const loaded = await loadCovers(scene.needed);
  loaded.forEach((img, a) => covers.set(a, img));

  const H = scene.H;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const gif = GIFEncoder();
  const prev = new Uint8ClampedArray(W * H * 4);
  const frames = Math.ceil(scene.duration / FRAME_MS);
  // A frame is written once the next one is known, so a run of identical
  // frames just lengthens the one before it.
  let pending = null;
  const flush = (extra = 0) => {
    if (!pending) return;
    gif.writeFrame(pending.index, W, H, { ...pending.opts, delay: Math.round(pending.delay + extra) });
  };
  for (let f = 0; f <= frames; f++) {
    ctx.save();
    scene.draw(ctx, f * FRAME_MS);
    ctx.restore();
    const fr = diffFrame(ctx.getImageData(0, 0, W, H).data, prev, W * H, f === 0);
    if (fr) {
      flush();
      pending = { ...fr, delay: FRAME_MS };
    } else {
      pending.delay += FRAME_MS;
    }
    onProgress?.(f / frames);
    if (f % 3 === 0) await new Promise((r) => setTimeout(r));
  }
  flush(HOLD_MS - FRAME_MS);
  gif.finish();
  return new Blob([gif.bytes()], { type: "image/gif" });
}
