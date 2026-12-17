import React, { useState, useEffect, useLayoutEffect, useRef } from "react";
import { imgUrl } from "./imgUrl";

// ─── SpinPicker ───────────────────────────────────────────────────────────
// A slot-machine style reel of sleeves that spins through the current
// selection (folder + search filter) and lands on a random record.

const PAD = 8;               // slots kept on each side of the centre between spins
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

export default function SpinPicker({ pool, t, theme, feel, narrow, onOpen, onClose }) {
  const rootRef = useRef(null);
  const viewRef = useRef(null);
  const trackRef = useRef(null);
  const pointerRef = useRef(null);
  const rafRef = useRef(null);
  const tick = useTicker();

  const [viewW, setViewW] = useState(1000);
  const [viewH, setViewH] = useState(600);
  const [reel, setReel] = useState(() => randomSlots(pool, REEL_LEN, null));
  const [pos, setPos] = useState(CENTER);
  const [winIdx, setWinIdx] = useState(CENTER);
  const [dragDx, setDragDx] = useState(0);
  const [transMs, setTransMs] = useState(0); // 0 = no transition
  const [phase, setPhase] = useState("idle"); // idle | dragging | prepare | spinning | landed
  const [spinId, setSpinId] = useState(0);
  const [muted, setMuted] = useState(() => localStorage.getItem(MUTE_KEY) === "1");

  const reduceMotion = typeof window !== "undefined"
    && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  // As large as the screen allows, leaving room for header, result text and a
  // glimpse of the neighbouring sleeves
  const size = Math.round(Math.max(140, narrow
    ? Math.min(viewW * 0.68, viewH - 290)
    : Math.min(480, viewW * 0.34, viewH - 340)));
  const step = size + GAP;
  const offsetFor = (i) => viewW / 2 - (i * step + size / 2);

  useEffect(() => {
    const el = viewRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => { setViewW(e.contentRect.width); });
    ro.observe(el);
    const ro2 = new ResizeObserver(([e]) => { setViewH(e.contentRect.height); });
    ro2.observe(rootRef.current);
    return () => { ro.disconnect(); ro2.disconnect(); };
  }, []);

  // dir: 1 = reel moves left (finger swiped left), -1 = right.
  // power: release velocity in px/ms; a harder flick travels further.
  function spin({ dir = 1, power = null } = {}) {
    if (phase === "spinning" || phase === "prepare" || pool.length === 0) return;
    const winner = pickWinner(pool);
    const dist = power == null
      ? 48 + Math.floor(Math.random() * 8)
      : Math.round(Math.max(26, Math.min(MAX_DIST, 26 + power * 16 + Math.random() * 4)));
    // Keep the slots around the current centre so the reset is invisible
    const keep = reel.slice(pos - PAD, pos + PAD + 1);
    const left = randomSlots(pool, CENTER - PAD, null);
    const right = randomSlots(pool, CENTER - PAD, keep[keep.length - 1].album);
    const next = [...left, ...keep, ...right];
    const w = CENTER + dir * dist;
    next[w] = slot(winner);
    if (pool.length > 1) {
      // keep neighbours of the winner distinct from it, for a clean landing
      [w - 1, w + 1].forEach((i) => {
        if (next[i].album === winner) next[i] = slot(rand(pool.filter((a) => a !== winner)));
      });
    }
    setReel(next);
    setTransMs(0);
    setPos(CENTER);
    setWinIdx(w);
    setPhase("prepare");
    setSpinId((n) => n + 1);
  }

  // After the reel resets (no transition), force a reflow, then start the spin
  useLayoutEffect(() => {
    if (phase !== "prepare") return;
    trackRef.current?.getBoundingClientRect();
    const dist = Math.abs(winIdx - CENTER);
    setTransMs(reduceMotion ? 700 : 3400 + dist * 34);
    setDragDx(0);
    setPos(winIdx);
    setPhase("spinning");
  }, [spinId, phase]);

  // ── Drag / swipe the reel to spin ──
  const dragRef = useRef(null);

  function passTick() {
    if (!muted) tick();
    pointerRef.current?.animate(
      [{ transform: "translateX(-50%) rotate(-22deg)" }, { transform: "translateX(-50%) rotate(0deg)" }],
      { duration: 140, easing: "ease-out" }
    );
  }

  function onPointerDown(e) {
    if (phase === "spinning" || phase === "prepare") return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const d = {
      x0: e.clientX, y0: e.clientY, lastX: e.clientX, lastT: e.timeStamp, v: 0,
      axis: null, prevPhase: phase, lastIdx: 0,
    };
    dragRef.current = d;
    const limit = 3 * step;

    const move = (ev) => {
      const dx = ev.clientX - d.x0;
      const dy = ev.clientY - d.y0;
      if (!d.axis) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        d.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        if (d.axis === "x") { setTransMs(0); setPhase("dragging"); }
      }
      if (d.axis !== "x") return;
      const dt = ev.timeStamp - d.lastT;
      if (dt > 0) d.v = 0.6 * ((ev.clientX - d.lastX) / dt) + 0.4 * d.v;
      d.lastX = ev.clientX; d.lastT = ev.timeStamp;
      // follow the finger, with a soft limit
      const eff = Math.abs(dx) <= limit ? dx : Math.sign(dx) * (limit + (Math.abs(dx) - limit) * 0.25);
      setDragDx(eff);
      const idx = Math.round(-eff / step);
      if (idx !== d.lastIdx) { d.lastIdx = idx; passTick(); }
    };

    const up = (ev) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      dragRef.current = null;
      if (d.axis !== "x") return; // a tap — let click handlers run
      const dx = ev.clientX - d.x0;
      // Ignore stale velocity if the finger paused before release
      const v = ev.timeStamp - d.lastT > 80 ? 0 : d.v;
      if (Math.abs(dx) > 40 || Math.abs(v) > 0.3) {
        const dir = (Math.abs(v) > 0.3 ? v : dx) < 0 ? 1 : -1;
        spinRef.current({ dir, power: Math.max(Math.abs(v), 0.4) });
      } else {
        setTransMs(250);
        setDragDx(0);
        setPhase(d.prevPhase === "dragging" ? "idle" : d.prevPhase);
      }
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  // Latest spin() for handlers registered in an earlier render
  const spinRef = useRef(spin);
  spinRef.current = spin;

  // Ticking sound + pointer flick each time a sleeve passes the centre
  useEffect(() => {
    if (phase !== "spinning") return;
    let lastIdx = null;
    const loop = () => {
      const el = trackRef.current;
      if (el) {
        const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
        const idx = Math.floor((viewW / 2 - m.m41 + GAP / 2) / step);
        if (lastIdx !== null && idx !== lastIdx) passTick();
        lastIdx = idx;
      }
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafRef.current);
  }, [phase, viewW, step, muted]);

  function onTransitionEnd(e) {
    if (e.target !== trackRef.current || phase !== "spinning") return;
    setPhase("landed");
    rememberWinner(reel[winIdx].album.id);
  }

  // Spin once on open
  useEffect(() => { spin(); }, []);

  // Keyboard: capture so the flip view behind doesn't react
  useEffect(() => {
    const onKey = (e) => {
      if (e.target.tagName === "INPUT") return;
      if (e.key === "Escape") { e.stopPropagation(); onClose(); return; }
      if (e.key === " " || e.key === "Spacebar") { e.preventDefault(); e.stopPropagation(); spin(); return; }
      if (e.key === "Enter") {
        e.preventDefault(); e.stopPropagation();
        if (phase === "landed") onOpen(reel[winIdx].album); else spin();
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
  const winner = landed ? reel[winIdx].album : null;
  const spinning = phase === "spinning" || phase === "prepare";

  const btnBase = {
    padding: "12px 22px", cursor: "pointer",
    fontFamily: feel.uppercase ? "var(--mono)" : "var(--ui)",
    fontSize: feel.uppercase ? 12 : 14,
    letterSpacing: feel.uppercase ? "0.14em" : "0.02em",
    textTransform: feel.uppercase ? "uppercase" : "none",
    fontWeight: 600, display: "flex", alignItems: "center", gap: 10,
  };

  return (
    <div ref={rootRef} style={{
      position: "absolute", inset: 0, zIndex: 450,
      background: `radial-gradient(ellipse at 50% 45%, ${theme.surface} 0%, ${theme.bg} 70%)`,
      display: "flex", flexDirection: "column",
      animation: "crate-fadein 220ms ease-out",
    }}>
      {/* Top bar */}
      <div style={{
        padding: narrow ? "14px 16px" : "16px 22px",
        display: "flex", alignItems: "center", gap: 14,
        borderBottom: `0.5px solid ${theme.hairline}`,
      }}>
        <div style={{
          fontFamily: feel.titleSerif ? "var(--display)" : "var(--ui)",
          fontSize: narrow ? 20 : 24, fontWeight: feel.titleSerif ? 500 : 600,
          fontStyle: feel.titleSerif ? "italic" : "normal", color: theme.ink,
        }}>{t.spin_title}</div>
        {!narrow && (
          <div style={{
            fontFamily: "var(--mono)", fontSize: 10.5, letterSpacing: "0.10em",
            color: theme.inkMuted, textTransform: "uppercase",
          }}>{pool.length} {t.spin_pool}</div>
        )}
        <div style={{ flex: 1 }} />
        <button onClick={toggleMute} title={muted ? "Sound on" : "Sound off"} style={{
          width: 30, height: 30, borderRadius: 4, cursor: "pointer",
          background: "transparent", border: `0.5px solid ${theme.hairline}`, color: theme.inkMuted,
          display: "flex", alignItems: "center", justifyContent: "center",
        }}>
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

      {/* Reel */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center", minHeight: 0 }}>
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
            position: "relative", height: size + 24, overflow: "hidden",
            touchAction: "pan-y", userSelect: "none", WebkitUserSelect: "none",
            cursor: spinning ? "default" : phase === "dragging" ? "grabbing" : "grab",
            WebkitMaskImage: "linear-gradient(90deg, transparent 0%, #000 22%, #000 78%, transparent 100%)",
            maskImage: "linear-gradient(90deg, transparent 0%, #000 22%, #000 78%, transparent 100%)",
          }}>
            <div
              ref={trackRef}
              onTransitionEnd={onTransitionEnd}
              style={{
                position: "absolute", top: 12, left: 0, height: size,
                display: "flex", gap: GAP,
                transform: `translate3d(${offsetFor(pos) + dragDx}px,0,0)`,
                transition: transMs === 0 ? "none"
                  : transMs < 1000 ? `transform ${transMs}ms cubic-bezier(.2,.7,.2,1)`
                  : `transform ${transMs}ms cubic-bezier(0.1, 0.75, 0.12, 1)`,
                willChange: "transform",
              }}
            >
              {reel.map((s, i) => {
                const isWinner = landed && i === winIdx;
                return (
                  <div key={s.uid} style={{
                    flex: "0 0 auto", width: size, height: size, position: "relative",
                    transform: landed && !isWinner ? "scale(0.86)" : "scale(1)",
                    opacity: landed && !isWinner ? 0.35 : 1,
                    filter: landed && !isWinner ? "grayscale(0.6)" : "none",
                    transition: "transform 420ms cubic-bezier(.2,.7,.2,1), opacity 420ms, filter 420ms",
                    boxShadow: "0 14px 30px rgba(0,0,0,0.45)",
                    cursor: isWinner ? "pointer" : "default",
                  }} onClick={isWinner ? () => onOpen(s.album) : undefined}>
                    <div style={{
                      width: "100%", height: "100%",
                      animation: isWinner ? "crate-pop 520ms cubic-bezier(.2,.7,.2,1) forwards" : "none",
                      outline: isWinner ? `2px solid ${theme.accent}` : "none",
                      outlineOffset: 4,
                    }}>
                      <ReelSleeve album={s.album} size={size} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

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
                fontSize: narrow ? 24 : (feel.titleSerif ? 34 : 26),
                fontWeight: feel.titleSerif ? 500 : 650,
                fontStyle: feel.titleSerif ? "italic" : "normal",
                color: theme.ink, lineHeight: 1.1, maxWidth: "90vw",
              }}>{winner.title}</div>
              <div style={{ fontFamily: "var(--ui)", fontSize: 15, color: theme.inkMuted }}>
                {winner.artist}
                {winner.year > 0 && <><span style={{ color: theme.inkDim, margin: "0 6px" }}>·</span>{winner.year}</>}
                {winner.genres?.[0] && <><span style={{ color: theme.inkDim, margin: "0 6px" }}>·</span>{winner.genres[0]}</>}
              </div>
              <div style={{ display: "flex", gap: 10, marginTop: 14, flexWrap: "wrap", justifyContent: "center" }}>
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
            <div style={{
              fontFamily: "var(--mono)", fontSize: 11, letterSpacing: "0.18em",
              color: theme.accent, textTransform: "uppercase", marginTop: 20,
              animation: spinning ? "crate-pulse 1.2s ease-in-out infinite" : "none",
            }}>{spinning ? t.spin_spinning : ""}</div>
          )}
        </div>
      </div>

      {(
        <div style={{
          padding: "0 0 16px", textAlign: "center",
          fontFamily: "var(--mono)", fontSize: 9, color: theme.inkDim,
          letterSpacing: "0.18em", textTransform: "uppercase",
        }}>{narrow ? t.spin_hint_touch : t.spin_hint}</div>
      )}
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
