import React, { useState, useEffect, useLayoutEffect, useRef, useMemo } from "react";
import { imgUrl } from "./imgUrl";

// ─── SpinPicker ───────────────────────────────────────────────────────────
// A slot-machine style reel of sleeves that spins through the current
// selection (folder + search filter) and lands on a random record.

const PAD = 16;              // slots kept on each side of the centre between spins
const MAX_DIST = 72;         // furthest a spin can travel (in sleeves)
const CENTER = MAX_DIST + PAD;
const REEL_LEN = CENTER * 2 + 1; // reel extends both ways so it can spin either direction
const GAP = 14;
const RECENT_KEY = "crate.spin.recent";
const MUTE_KEY = "crate.spin.muted";

let uidSeq = 0;
const slot = (album) => ({ uid: ++uidSeq, album });
const rand = (pool) => pool[Math.floor(Math.random() * pool.length)];

function loadRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; }
}

function rememberWinner(id) {
  const next = [id, ...loadRecent().filter((x) => x !== id)].slice(0, 10);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch {}
}

// Avoid repeating recent winners when the pool is big enough
function pickWinner(pool) {
  const recent = new Set(loadRecent());
  const fresh = pool.filter((a) => !recent.has(a.id));
  return rand(fresh.length >= Math.min(5, pool.length) && fresh.length > 0 ? fresh : pool);
}

// Fill with random records, but never the same record twice in a row
function randomSlots(pool, n, prev) {
  const out = [];
  let last = prev;
  for (let i = 0; i < n; i++) {
    let a = rand(pool);
    if (pool.length > 1 && a === last) a = rand(pool);
    out.push(slot(a));
    last = a;
  }
  return out;
}

const mod = (a, n) => ((a % n) + n) % n;

// What the current sort is "about" for a record: shown big while the reel spins
export function sortKey(album, sort, locale) {
  if (!album) return "";
  if (sort === "year") return album.year > 0 ? String(album.year) : "—";
  if (sort === "value") return album.value != null ? `€${Math.round(album.value)}` : "—";
  if (sort === "added") {
    // stored as unix seconds
    const v = album.dateAdded;
    const d = v ? new Date(typeof v === "number" && v < 1e12 ? v * 1000 : v) : null;
    return d && !isNaN(d) ? d.toLocaleDateString(locale || "en-GB", { month: "short", year: "numeric" }) : "—";
  }
  const s = (sort === "title" ? album.title : album.artistsSort || album.artist) || "";
  const ch = s.trim().charAt(0).toUpperCase();
  return /[A-ZÆØÅÄÖÜ]/.test(ch) ? ch : /[0-9]/.test(ch) ? "#" : ch || "—";
}

// Short mechanical click via WebAudio
function useTicker() {
  const ctxRef = useRef(null);
  return () => {
    try {
      if (!ctxRef.current) ctxRef.current = new (window.AudioContext || window.webkitAudioContext)();
      const ctx = ctxRef.current;
      if (ctx.state === "suspended") ctx.resume();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "square";
      osc.frequency.setValueAtTime(1400 + Math.random() * 200, now);
      gain.gain.setValueAtTime(0.035, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.035);
    } catch {}
  };
}

const ReelSleeve = ({ album, size }) => {
  const url = album.coverImage ? imgUrl(album.coverImage) : null;
  return (
    <div style={{ width: size, height: size, background: "#111", overflow: "hidden", position: "relative" }}>
      {url ? (
        <img src={url} alt="" draggable={false}
          style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
      ) : (
        <div style={{
          position: "absolute", inset: 0, display: "flex", flexDirection: "column",
          alignItems: "center", justifyContent: "center", gap: 6, padding: 12,
          color: "#777", textAlign: "center",
        }}>
          <div style={{ fontFamily: "var(--ui)", fontSize: Math.max(10, size * 0.07) }}>{album.title}</div>
          <div style={{ fontFamily: "var(--mono)", fontSize: Math.max(8, size * 0.05), letterSpacing: "0.08em" }}>
            {album.artist.toUpperCase()}
          </div>
        </div>
      )}
    </div>
  );
};
// Coverflow geometry. Steeper than the main flip view for a more dramatic spin.
const FLOW_ANGLE = 74;

const easeOut = (t) => 1 - Math.pow(1 - t, 4.5);

// mode follows the main view: "flow" (coverflow), "flat" (side by side) or "grid"
// The pool arrives in the collection's current sort order, and the reel follows it:
// sleeves pass in that order, so a spin sorted by artist runs through the alphabet.
export default function SpinPicker({ pool, mode = "flow", sort = "added", startAlbum = null, t, theme, feel, narrow, onOpen, onClose }) {
  const rootRef = useRef(null);
  const viewRef = useRef(null);
  const pointerRef = useRef(null);
  const slotEls = useRef([]);
  const shownRef = useRef(new Set());
  const animRef = useRef(null);
  const pRef = useRef(CENTER);          // current (fractional) reel position under the pointer
  const lastTickRef = useRef(CENTER);
  const tick = useTicker();

  const [viewW, setViewW] = useState(1000);
  const [viewH, setViewH] = useState(600);
  const poolIndex = useMemo(() => new Map(pool.map((a, i) => [a, i])), [pool]);
  // Start on the record the main view is focused on, with its sorted neighbours around it
  const [reel, setReel] = useState(() => {
    if (pool.length === 0) return [];
    const start = startAlbum && pool.includes(startAlbum) ? pool.indexOf(startAlbum) : Math.floor(Math.random() * pool.length);
    return Array.from({ length: REEL_LEN }, (_, i) => slot(pool[mod(start + i - CENTER, pool.length)]));
  });
  const sortLabelRef = useRef(null);
  const [winIdx, setWinIdx] = useState(CENTER);
  const [phase, setPhase] = useState("idle"); // idle | dragging | prepare | spinning | landed
  const [spinId, setSpinId] = useState(0);
  const [spinMs, setSpinMs] = useState(5000);
  const [muted, setMuted] = useState(() => localStorage.getItem(MUTE_KEY) === "1");
  // grid mode
  const gridRef = useRef(null);
  const timersRef = useRef([]);
  const [gridBox, setGridBox] = useState({ w: 0, h: 0 });
  const [cells, setCells] = useState([]);
  const [hl, setHl] = useState(-1);
  const isGrid = mode === "grid";

  const reduceMotion = typeof window !== "undefined"
    && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  const flow = mode === "flow";
  // As large as the screen allows, leaving room for header, result text and hint
  const size = Math.round(Math.max(130, narrow
    ? Math.min(viewW * 0.66, viewH - 340)
    : Math.min(480, viewW * (flow ? 0.3 : 0.34), viewH - 350)));
  const step = size + GAP;
  const rad = (FLOW_ANGLE * Math.PI) / 180;
  const flowSafeX = (size / 2) * (1 + Math.cos(rad)) + 6;
  const flowSpacing = Math.round(size * 0.2);
  // px of finger travel per sleeve while dragging
  const dragStep = flow ? Math.round(size * 0.42) : step;
  const reelH = flow ? Math.round(size * 1.12) + 40 : size + 24;

  useEffect(() => {
    const ro = new ResizeObserver(([e]) => { setViewW(e.contentRect.width); setViewH(e.contentRect.height); });
    ro.observe(rootRef.current);
    return () => ro.disconnect();
  }, []);

  // ── Imperative layout: position each sleeve around the fractional position p ──
  const geomRef = useRef(null);
  geomRef.current = { flow, size, step, flowSafeX, flowSpacing, viewW, reelH };

  function layout() {
    const g = geomRef.current;
    const p = pRef.current;
    const range = g.flow
      ? Math.min(14, Math.ceil((g.viewW / 2 - g.flowSafeX) / g.flowSpacing) + 2)
      : Math.ceil(g.viewW / 2 / g.step) + 1;
    const lo = Math.max(0, Math.floor(p - range));
    const hi = Math.min(REEL_LEN - 1, Math.ceil(p + range));
    const nowShown = new Set();
    for (let i = lo; i <= hi; i++) {
      const el = slotEls.current[i];
      if (!el) continue;
      const o = i - p;
      const abs = Math.abs(o);
      let transform, z;
      if (g.flow) {
        const a = Math.max(-1, Math.min(1, o));
        const x = abs <= 1 ? o * g.flowSafeX : Math.sign(o) * (g.flowSafeX + (abs - 1) * g.flowSpacing);
        // push back far enough that the angled inner edge stays behind the centre sleeve
        const depth = -Math.min(abs, 1) * g.size * 0.5 - Math.max(0, abs - 1) * 12;
        transform = `translate3d(${x}px,0,${depth}px) rotateY(${-a * FLOW_ANGLE}deg)`;
        z = 1000 - Math.round(abs * 10);
      } else {
        transform = `translate3d(${o * g.step}px,0,0)`;
        z = 1;
      }
      el.style.transform = transform;
      el.style.zIndex = z;
      el.style.visibility = "visible";
      nowShown.add(i);
    }
    shownRef.current.forEach((i) => {
      if (!nowShown.has(i) && slotEls.current[i]) slotEls.current[i].style.visibility = "hidden";
    });
    shownRef.current = nowShown;

    // tick when a new sleeve reaches the pointer
    const idx = Math.round(p);
    if (idx !== lastTickRef.current) {
      lastTickRef.current = idx;
      passTick();
      updateSortLabel(idx);
    }
  }

  function updateSortLabel(idx) {
    const el = sortLabelRef.current;
    const a = reelRef.current[idx]?.album;
    if (el && a) el.textContent = sortKey(a, sortRef.current, t.date_locale);
  }
  const sortRef = useRef(sort);
  sortRef.current = sort;

  function passTick() {
    if (!mutedRef.current) tick();
    pointerRef.current?.animate(
      [{ transform: "translateX(-50%) rotate(-22deg)" }, { transform: "translateX(-50%) rotate(0deg)" }],
      { duration: 140, easing: "ease-out" }
    );
  }
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  function animateTo(target, ms, ease, done) {
    cancelAnimationFrame(animRef.current);
    const from = pRef.current;
    const t0 = performance.now();
    const frame = (now) => {
      const k = Math.min(1, (now - t0) / ms);
      pRef.current = from + (target - from) * ease(k);
      layout();
      if (k < 1) animRef.current = requestAnimationFrame(frame);
      else done?.();
    };
    animRef.current = requestAnimationFrame(frame);
  }

  useEffect(() => () => cancelAnimationFrame(animRef.current), []);

  // Re-layout whenever the DOM or geometry changes (not on every animation frame)
  useLayoutEffect(() => {
    lastTickRef.current = Math.round(pRef.current); // no tick from a re-layout
    layout();
    updateSortLabel(Math.round(pRef.current));
  }, [reel, mode, size, viewW]);

  // dir: 1 = reel moves left (finger swiped left), -1 = right.
  // power: release velocity in px/ms; a harder flick travels further.
  function spin({ dir = 1, power = null } = {}) {
    if (phase === "spinning" || phase === "prepare" || pool.length === 0) return;
    if (isGrid) { spinGrid(); return; }
    cancelAnimationFrame(animRef.current);
    const winner = pickWinner(pool);
    const dist = power == null
      ? 46 + Math.floor(Math.random() * 10)
      : Math.round(Math.max(26, Math.min(MAX_DIST, 26 + power * 16 + Math.random() * 4)));
    // Keep the slots around the current position so the re-centre is invisible
    const c = Math.round(pRef.current);
    const frac = pRef.current - c;
    const keep = reel.slice(c - PAD, c + PAD + 1);
    const w = CENTER + dir * dist;
    // Everything outside the kept slots is the sorted collection, positioned so
    // the winner lands at w: the last stretch before landing runs in sort order.
    const wi = poolIndex.get(winner) ?? 0;
    const n = pool.length;
    const next = Array.from({ length: REEL_LEN }, (_, i) =>
      i >= CENTER - PAD && i <= CENTER + PAD
        ? keep[i - (CENTER - PAD)]
        : slot(pool[mod(wi + i - w, n)])
    );
    pRef.current = CENTER + frac;
    setReel(next);
    setWinIdx(w);
    setSpinMs(reduceMotion ? 700 : 3400 + dist * 34);
    setPhase("prepare");
    setSpinId((n) => n + 1);
  }

  // Start the spin once the rebuilt reel is in the DOM
  useLayoutEffect(() => {
    if (phase !== "prepare") return;
    setPhase("spinning");
    const target = winIdx;
    animateTo(target, spinMs, easeOut, () => {
      setPhase("landed");
      rememberWinner(reelRef.current[target].album.id);
    });
  }, [spinId, phase]);
  const reelRef = useRef(reel);
  reelRef.current = reel;

  // ── Grid mode: a highlight hops from sleeve to sleeve and settles on one ──
  const gridGap = narrow ? 6 : 10;
  const gridTarget = narrow ? 84 : 132;
  const gridCols = Math.max(3, Math.floor((gridBox.w + gridGap) / (gridTarget + gridGap)));
  const gridCell = Math.floor((gridBox.w - gridGap * (gridCols - 1)) / gridCols);
  const gridRows = gridCell > 0 ? Math.max(2, Math.floor((gridBox.h + gridGap) / (gridCell + gridGap))) : 0;
  const gridCount = Math.min(gridCols * gridRows, pool.length);

  useEffect(() => {
    if (!isGrid) return;
    const el = gridRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setGridBox({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [isGrid]);

  // The grid shows a consecutive run of the sorted collection, so neighbours in
  // the grid are neighbours in the sort (e.g. a stretch of the alphabet).
  const gridStartRef = useRef(0);
  function gridWindow(start) {
    const n = pool.length;
    const st = Math.max(0, Math.min(start, n - gridCount));
    gridStartRef.current = st;
    return pool.slice(st, st + gridCount).map(slot);
  }

  // (Re)fill the grid when its size changes
  useEffect(() => {
    if (!isGrid || gridCount <= 0 || phase === "spinning") return;
    if (cells.length === gridCount) return;
    const around = startAlbum && poolIndex.has(startAlbum)
      ? poolIndex.get(startAlbum) - Math.floor(gridCount / 2)
      : Math.floor(Math.random() * pool.length);
    setCells(gridWindow(around));
    setHl(-1);
    if (phase === "landed") setPhase("idle");
  }, [isGrid, gridCount]);

  useEffect(() => () => timersRef.current.forEach(clearTimeout), []);

  // A light chases through the grid in reading (= sort) order, slows down and
  // stops on the winner
  function spinGrid() {
    if (cells.length === 0) return;
    const N = cells.length;
    const winner = pickWinner(pool);
    const wi = poolIndex.get(winner) ?? 0;
    let nextCells = cells;
    let target = wi - gridStartRef.current;
    if (target < 0 || target >= N || cells[target]?.album !== winner) {
      // jump to the stretch of the sort the winner lives in
      nextCells = gridWindow(wi - Math.floor(Math.random() * N));
      target = wi - gridStartRef.current;
      setCells(nextCells);
    }
    const from = hl >= 0 && hl < N ? hl : 0;
    let hops = mod(target - from, N) || N;
    while (hops < Math.max(20, N)) hops += N;

    // Timing: fast at first, then slowing down, about the same total time for any grid size
    const total = reduceMotion ? 800 : 4600;
    const weights = Array.from({ length: hops }, (_, k) => 1 + 16 * Math.pow((k + 1) / hops, 3.5));
    const wsum = weights.reduce((a, b) => a + b, 0);

    timersRef.current.forEach(clearTimeout);
    timersRef.current = [];
    setPhase("spinning");
    setSpinId((n) => n + 1);
    let at = 0;
    for (let k = 0; k < hops; k++) {
      at += (total * weights[k]) / wsum;
      const idx = mod(from + k + 1, N);
      const last = k === hops - 1;
      timersRef.current.push(setTimeout(() => {
        setHl(idx);
        passTick();
        const el = sortLabelRef.current;
        if (el) el.textContent = sortKey(nextCells[idx]?.album, sortRef.current, t.date_locale);
        if (last) {
          setPhase("landed");
          rememberWinner(nextCells[target].album.id);
        }
      }, at));
    }
  }

  // ── Drag / swipe the reel ──
  function onPointerDown(e) {
    if (phase === "spinning" || phase === "prepare") return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    cancelAnimationFrame(animRef.current);
    const d = {
      x0: e.clientX, y0: e.clientY, p0: pRef.current,
      lastX: e.clientX, lastT: e.timeStamp, v: 0, axis: null, prevPhase: phase,
    };
    const limit = 3 * dragStep;

    const move = (ev) => {
      const dx = ev.clientX - d.x0;
      const dy = ev.clientY - d.y0;
      if (!d.axis) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        d.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        if (d.axis === "x") setPhase("dragging");
      }
      if (d.axis !== "x") return;
      const dt = ev.timeStamp - d.lastT;
      if (dt > 0) d.v = 0.6 * ((ev.clientX - d.lastX) / dt) + 0.4 * d.v;
      d.lastX = ev.clientX; d.lastT = ev.timeStamp;
      // follow the finger, with a soft limit
      const eff = Math.abs(dx) <= limit ? dx : Math.sign(dx) * (limit + (Math.abs(dx) - limit) * 0.25);
      pRef.current = d.p0 - eff / dragStep;
      layout();
    };

    const up = (ev) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (d.axis !== "x") return; // a tap: let click handlers run
      const dx = ev.clientX - d.x0;
      // Ignore stale velocity if the finger paused before release
      const v = ev.timeStamp - d.lastT > 80 ? 0 : d.v;
      if (Math.abs(dx) > 40 || Math.abs(v) > 0.3) {
        const dir = (Math.abs(v) > 0.3 ? v : dx) < 0 ? 1 : -1;
        spinRef.current({ dir, power: Math.max(Math.abs(v), 0.4) });
      } else {
        const back = d.prevPhase === "dragging" ? "idle" : d.prevPhase;
        animateTo(d.p0, 260, easeOut, () => setPhase(back));
      }
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  // Latest spin() for handlers registered in an earlier render
  const spinRef = useRef(spin);
  spinRef.current = spin;

  // Spin once on open (grid mode waits until its cells exist)
  const autoSpunRef = useRef(false);
  useEffect(() => {
    if (autoSpunRef.current) return;
    if (isGrid && cells.length === 0) return;
    autoSpunRef.current = true;
    spin();
  }, [cells.length]);

  // Keyboard: capture so the flip view behind doesn't react
  useEffect(() => {
    const onKey = (e) => {
      if (e.target.tagName === "INPUT") return;
      if (e.key === "Escape") { e.stopPropagation(); onClose(); return; }
      if (e.key === " " || e.key === "Spacebar") { e.preventDefault(); e.stopPropagation(); spin(); return; }
      if (e.key === "Enter") {
        e.preventDefault(); e.stopPropagation();
        if (phase === "landed" && winner) onOpen(winner); else spin();
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  });

  function toggleMute() {
    setMuted((m) => {
      try { localStorage.setItem(MUTE_KEY, m ? "0" : "1"); } catch {}
      return !m;
    });
  }

  const landed = phase === "landed";
  const winner = !landed ? null : isGrid ? cells[hl]?.album || null : reel[winIdx].album;
  const spinning = phase === "spinning" || phase === "prepare";

  const btnBase = {
    padding: "12px 22px", cursor: "pointer",
    fontFamily: feel.uppercase ? "var(--mono)" : "var(--ui)",
    fontSize: feel.uppercase ? 12 : 14,
    letterSpacing: feel.uppercase ? "0.14em" : "0.02em",
    textTransform: feel.uppercase ? "uppercase" : "none",
    fontWeight: 600, display: "flex", alignItems: "center", gap: 10,
  };

  const iconBtn = (active) => ({
    width: 30, height: 30, borderRadius: 4, cursor: "pointer",
    background: active ? theme.accent : "transparent",
    border: active ? 0 : `0.5px solid ${theme.hairline}`,
    color: active ? theme.accentInk : theme.inkMuted,
    display: "flex", alignItems: "center", justifyContent: "center",
  });

  const edgeMask = flow
    ? "linear-gradient(90deg, transparent 0%, #000 12%, #000 88%, transparent 100%)"
    : "linear-gradient(90deg, transparent 0%, #000 22%, #000 78%, transparent 100%)";

  return (
    <div ref={rootRef} style={{
      position: "absolute", inset: 0, zIndex: 450,
      background: `radial-gradient(ellipse at 50% 45%, ${theme.surface} 0%, ${theme.bg} 70%)`,
      display: "flex", flexDirection: "column",
      animation: "crate-fadein 220ms ease-out",
    }}>
      {/* Top bar */}
      <div style={{
        padding: narrow ? "12px 14px" : "16px 22px",
        display: "flex", alignItems: "center", gap: narrow ? 8 : 14,
        borderBottom: `0.5px solid ${theme.hairline}`,
      }}>
        <div style={{
          fontFamily: feel.titleSerif ? "var(--display)" : "var(--ui)",
          fontSize: narrow ? 18 : 24, fontWeight: feel.titleSerif ? 500 : 600,
          fontStyle: feel.titleSerif ? "italic" : "normal", color: theme.ink,
          whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0,
        }}>{t.spin_title}</div>
        {!narrow && (
          <div style={{
            fontFamily: "var(--mono)", fontSize: 10.5, letterSpacing: "0.10em",
            color: theme.inkMuted, textTransform: "uppercase",
          }}>{pool.length} {t.spin_pool}</div>
        )}
        <div style={{ flex: 1 }} />
        <button onClick={toggleMute} title={muted ? "Sound on" : "Sound off"} style={iconBtn(false)}>
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.1">
            <path d="M2 5 H4.5 L8 2 V12 L4.5 9 H2 Z" fill="currentColor" stroke="none" />
            {muted
              ? <><line x1="10" y1="5" x2="13" y2="9" /><line x1="13" y1="5" x2="10" y2="9" /></>
              : <><path d="M10 4.5 Q11.8 7 10 9.5" /><path d="M11.5 3 Q14.2 7 11.5 11" /></>}
          </svg>
        </button>
        <button onClick={onClose} style={{
          background: "transparent", border: `0.5px solid ${theme.hairline}`,
          padding: "6px 12px", color: theme.inkMuted, cursor: "pointer",
          fontFamily: "var(--mono)", fontSize: 9.5, letterSpacing: "0.10em", textTransform: "uppercase",
        }}>{t.close}</button>
      </div>

      {/* Reel / grid */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center", minHeight: 0 }}>
        {isGrid ? (
          <div ref={gridRef} style={{
            flex: 1, minHeight: 0, margin: narrow ? "14px 12px 6px" : "22px 28px 8px",
            display: "flex", alignItems: "center", justifyContent: "center",
          }}>
            <div style={{
              display: "grid", gap: gridGap,
              gridTemplateColumns: `repeat(${gridCols}, ${gridCell}px)`,
            }}>
              {cells.map((c, i) => {
                const on = i === hl && (spinning || landed);
                const isWinner = landed && i === hl;
                const dim = (spinning || landed) && !on;
                // grow inwards at the edges so the highlighted sleeve stays on screen
                const col = i % gridCols, row = Math.floor(i / gridCols);
                const lastRow = Math.ceil(cells.length / gridCols) - 1;
                const origin = `${col === 0 ? "left" : col === gridCols - 1 ? "right" : "center"} ${row === 0 ? "top" : row === lastRow ? "bottom" : "center"}`;
                return (
                  <div key={c.uid}
                    onClick={isWinner ? () => onOpen(c.album) : undefined}
                    style={{
                      width: gridCell, height: gridCell, position: "relative",
                      zIndex: on ? 2 : 1,
                      transformOrigin: origin,
                      cursor: isWinner ? "pointer" : "default",
                      transform: isWinner ? "scale(1.14)" : on ? "scale(1.07)" : "scale(1)",
                      opacity: dim ? (landed ? 0.22 : 0.42) : 1,
                      filter: dim && landed ? "grayscale(0.7)" : "none",
                      transition: landed
                        ? "transform 420ms cubic-bezier(.2,.7,.2,1), opacity 420ms, filter 420ms"
                        : "transform 90ms ease-out, opacity 140ms",
                      boxShadow: on ? `0 0 0 2px ${theme.accent}, 0 0 28px ${theme.accent}88` : "0 6px 14px rgba(0,0,0,0.4)",
                    }}>
                    <div style={{
                      width: "100%", height: "100%",
                      animation: isWinner ? "crate-pop 520ms cubic-bezier(.2,.7,.2,1) forwards" : "none",
                    }}>
                      <ReelSleeve album={c.album} size={gridCell} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
        <div style={{ position: "relative", padding: "24px 0 18px" }}>
          {/* Pointer */}
          <div ref={pointerRef} style={{
            position: "absolute", top: 4, left: "50%", transform: "translateX(-50%)",
            transformOrigin: "50% 0", zIndex: 3, pointerEvents: "none",
          }}>
            <svg width="22" height="28" viewBox="0 0 22 28">
              <path d="M2 2 H20 L11 26 Z" fill={theme.accent} />
            </svg>
          </div>
          <div style={{
            position: "absolute", bottom: 4, left: "50%", transform: "translateX(-50%) rotate(180deg)",
            zIndex: 3, pointerEvents: "none", opacity: 0.5,
          }}>
            <svg width="14" height="18" viewBox="0 0 22 28"><path d="M2 2 H20 L11 26 Z" fill={theme.accent} /></svg>
          </div>

          <div ref={viewRef} onPointerDown={onPointerDown} style={{
            position: "relative", height: reelH, overflow: "hidden",
            touchAction: "pan-y", userSelect: "none", WebkitUserSelect: "none",
            cursor: spinning ? "default" : phase === "dragging" ? "grabbing" : "grab",
            WebkitMaskImage: edgeMask, maskImage: edgeMask,
            perspective: flow ? Math.round(size * 4) : "none",
            perspectiveOrigin: "50% 50%",
          }}>
            <div style={{
              position: "absolute", left: "50%", top: (reelH - size) / 2,
              width: 0, height: size, transformStyle: "preserve-3d",
            }}>
              {reel.map((s, i) => {
                const isWinner = landed && i === winIdx;
                const dim = landed && !isWinner;
                return (
                  <div
                    key={s.uid}
                    ref={(el) => { slotEls.current[i] = el; }}
                    onClick={isWinner ? () => onOpen(s.album) : undefined}
                    style={{
                      position: "absolute", left: -size / 2, top: 0,
                      width: size, height: size,
                      visibility: "hidden", willChange: "transform",
                      cursor: isWinner ? "pointer" : "default",
                    }}
                  >
                    <div style={{
                      width: "100%", height: "100%",
                      transform: dim && !flow ? "scale(0.86)" : "scale(1)",
                      opacity: dim ? (flow ? 0.45 : 0.35) : 1,
                      filter: dim ? "grayscale(0.6)" : "none",
                      transition: "transform 420ms cubic-bezier(.2,.7,.2,1), opacity 420ms, filter 420ms",
                      boxShadow: "0 12px 24px rgba(0,0,0,0.45)",
                    }}>
                      <div style={{
                        width: "100%", height: "100%",
                        animation: isWinner ? "crate-pop 520ms cubic-bezier(.2,.7,.2,1) forwards" : "none",
                        outline: isWinner ? `2px solid ${theme.accent}` : "none",
                        outlineOffset: 4,
                      }}>
                        <ReelSleeve album={s.album} size={size} />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
        )}

        {/* Result */}
        <div style={{
          minHeight: narrow ? 150 : 170, padding: "8px 20px 0",
          display: "flex", flexDirection: "column", alignItems: "center", gap: 6, textAlign: "center",
        }}>
          {winner ? (
            <div key={spinId} style={{
              display: "flex", flexDirection: "column", alignItems: "center", gap: 6,
              animation: "crate-slideup 360ms cubic-bezier(.2,.7,.2,1)",
            }}>
              <div style={{
                fontFamily: feel.titleSerif ? "var(--display)" : "var(--ui)",
                fontSize: narrow ? 22 : (feel.titleSerif ? 34 : 26),
                fontWeight: feel.titleSerif ? 500 : 650,
                fontStyle: feel.titleSerif ? "italic" : "normal",
                color: theme.ink, lineHeight: 1.1, maxWidth: "90vw",
                display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden",
              }}>{winner.title}</div>
              <div style={{ fontFamily: "var(--ui)", fontSize: narrow ? 14 : 15, color: theme.inkMuted }}>
                {winner.artist}
                {winner.year > 0 && <><span style={{ color: theme.inkDim, margin: "0 6px" }}>·</span>{winner.year}</>}
                {winner.genres?.[0] && <><span style={{ color: theme.inkDim, margin: "0 6px" }}>·</span>{winner.genres[0]}</>}
              </div>
              <div style={{ display: "flex", gap: 10, marginTop: narrow ? 10 : 14, flexWrap: "wrap", justifyContent: "center" }}>
                <button onClick={() => onOpen(winner)} style={{
                  ...btnBase, background: theme.accent, color: theme.accentInk, border: 0,
                }}>
                  <svg width="11" height="11" viewBox="0 0 10 10" fill={theme.accentInk}><polygon points="2,1 9,5 2,9" /></svg>
                  {t.spin_open}
                </button>
                <button onClick={() => spin()} style={{
                  ...btnBase, background: "transparent", color: theme.ink,
                  border: `0.5px solid ${theme.hairlineStrong}`,
                }}>
                  <DiceIcon size={14} />
                  {t.spin_again}
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, marginTop: 4 }}>
              {(
                <div ref={sortLabelRef} style={{
                  fontFamily: feel.titleSerif ? "var(--display)" : "var(--ui)",
                  fontSize: narrow ? 40 : 54, lineHeight: 1, fontWeight: feel.titleSerif ? 500 : 700,
                  fontStyle: feel.titleSerif ? "italic" : "normal",
                  color: theme.accent, minHeight: narrow ? 40 : 54,
                  fontVariantNumeric: "tabular-nums",
                }} />
              )}
              <div style={{
                fontFamily: "var(--mono)", fontSize: 11, letterSpacing: "0.18em",
                color: theme.accent, textTransform: "uppercase",
                animation: spinning ? "crate-pulse 1.2s ease-in-out infinite" : "none",
              }}>{spinning ? `${t.spin_spinning}${t["sort_" + sort] ? " · " + t["sort_" + sort] : ""}` : ""}</div>
            </div>
          )}
        </div>
      </div>

      <div style={{
        padding: "0 0 16px", textAlign: "center",
        fontFamily: "var(--mono)", fontSize: 9, color: theme.inkDim,
        letterSpacing: "0.18em", textTransform: "uppercase",
      }}>{isGrid ? (narrow ? "" : t.spin_hint_grid) : narrow ? t.spin_hint_touch : t.spin_hint}</div>
    </div>
  );
}

export const DiceIcon = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 14 14" fill="none">
    <rect x="1.5" y="1.5" width="11" height="11" rx="2.2" stroke="currentColor" strokeWidth="1.1" />
    <circle cx="4.6" cy="4.6" r="1" fill="currentColor" />
    <circle cx="7" cy="7" r="1" fill="currentColor" />
    <circle cx="9.4" cy="9.4" r="1" fill="currentColor" />
  </svg>
);
