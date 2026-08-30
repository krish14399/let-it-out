import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import * as Tone from "tone";
import { Volume2, VolumeX, ArrowLeft, ArrowRight, Trash2, User, LogOut, Sparkles, Lock, Camera, ArrowDownUp, Check } from "lucide-react";

// Supabase client comes from env vars (see supabaseClient.js).
// Empty vars => supabase is null => the app runs in guest/local mode.
import { supabase, isSupabaseConfigured } from "./supabaseClient";

/* =========================================================================
   Carry - a small private room for the things you feel.
   Single-file working app. Views: Home / Bag / Jar / Memory.
   Three and only three actions: CRUMBLED (Bag), BIRD (release), STAR (Jar).
   ========================================================================= */

/* ----------------------------- data model ------------------------------ */
// Memory = { id, text, createdAt, updatedAt, state: 'BAG'|'RELEASED'|'JAR', archived }
const STATE = { BAG: "BAG", RELEASED: "RELEASED", JAR: "JAR" };
const ACTION_TO_STATE = { CRUMBLED: STATE.BAG, BIRD: STATE.RELEASED, STAR: STATE.JAR };

const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const nowISO = () => new Date().toISOString();
const fmtDate = (iso) =>
  new Date(iso).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

// points for a chunky 5-point star centred on the origin
function starPts(r) {
  const a = [];
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 ? r * 0.46 : r;
    const ang = (Math.PI / 5) * i - Math.PI / 2;
    a.push(`${(rad * Math.cos(ang)).toFixed(1)},${(rad * Math.sin(ang)).toFixed(1)}`);
  }
  return a.join(" ");
}

/* ------------------------ persistence (repository) --------------------- */
// Platform-agnostic repository. Uses the artifact storage API when present,
// falls back to an in-memory store so the app still runs anywhere.
/* -------------------------- persistence layer -------------------------- */
// Guest memories live in localStorage; signed-in memories live in Supabase.
// Both are reached through the same load / persist helpers below, so nothing
// else in the app needs to know where a memory is actually stored.
const LS_MEM = "letitout:memories";
const LS_SET = "letitout:settings";

// Storage adapter: prefer the artifact storage API (reliable in preview),
// fall back to localStorage (real web deployment). Same call sites either way.
const kv = {
  async get(key) {
    try {
      if (typeof window !== "undefined" && window.storage) {
        const r = await window.storage.get(key);
        return r ? r.value : null;
      }
    } catch (_) {}
    try {
      if (typeof localStorage !== "undefined") return localStorage.getItem(key);
    } catch (_) {}
    return null;
  },
  async set(key, val) {
    try {
      if (typeof window !== "undefined" && window.storage) { await window.storage.set(key, val); return; }
    } catch (_) {}
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(key, val);
    } catch (_) {}
  },
  async del(key) {
    try {
      if (typeof window !== "undefined" && window.storage) { await window.storage.delete(key); return; }
    } catch (_) {}
    try {
      if (typeof localStorage !== "undefined") localStorage.removeItem(key);
    } catch (_) {}
  },
};

const localRepo = {
  async load() {
    let raw = await kv.get(LS_MEM);
    if (raw == null) { const legacy = await kv.get("carry:memories"); if (legacy != null) raw = legacy; }
    try { return raw ? JSON.parse(raw) : []; } catch (_) { return []; }
  },
  async save(memories) { await kv.set(LS_MEM, JSON.stringify(memories)); },
  async clear() { await kv.del(LS_MEM); },
  async loadSettings() {
    let raw = await kv.get(LS_SET);
    if (raw == null) { const legacy = await kv.get("carry:settings"); if (legacy != null) raw = legacy; }
    try { return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
  },
  async saveSettings(s) { await kv.set(LS_SET, JSON.stringify(s)); },
  async dismissMigration() { await kv.set("letitout:migrated", "1"); },
  async migrationDismissed() { return (await kv.get("letitout:migrated")) === "1"; },
};

const rowToMem = (r) => ({
  id: r.id,
  text: r.content,
  state: r.state,
  archived: !!r.archived,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const memToRow = (userId, m) => ({
  id: m.id,
  user_id: userId,
  content: m.text,
  state: m.state,
  archived: !!m.archived,
  created_at: m.createdAt,
  updated_at: m.updatedAt || m.createdAt,
});

const cloudRepo = {
  async list(userId) {
    const { data, error } = await supabase.from("memories").select("*").eq("user_id", userId);
    if (error) throw error;
    return (data || []).map(rowToMem);
  },
  // mirror the working set: upsert everything present, delete what's gone
  async syncAll(userId, memories) {
    if (memories.length) {
      const { error } = await supabase
        .from("memories")
        .upsert(memories.map((m) => memToRow(userId, m)), { onConflict: "id" });
      if (error) throw error;
    }
    const { data, error: e2 } = await supabase.from("memories").select("id").eq("user_id", userId);
    if (e2) throw e2;
    const keep = new Set(memories.map((m) => m.id));
    const remove = (data || []).map((r) => r.id).filter((id) => !keep.has(id));
    if (remove.length) {
      const { error: e3 } = await supabase.from("memories").delete().eq("user_id", userId).in("id", remove);
      if (e3) throw e3;
    }
  },
  // merge guest memories into the account without deleting anything (idempotent)
  async migrate(userId, memories) {
    if (!memories.length) return;
    const { error } = await supabase
      .from("memories")
      .upsert(memories.map((m) => memToRow(userId, m)), { onConflict: "id", ignoreDuplicates: true });
    if (error) throw error;
  },
};

async function loadMemories(userId) {
  if (userId && supabase) return cloudRepo.list(userId);
  return localRepo.load();
}
async function persistMemories(memories, userId) {
  if (userId && supabase) return cloudRepo.syncAll(userId, memories);
  await localRepo.save(memories);
  return undefined;
}

/* ------------------------------- sound --------------------------------- */
// Gentle synthesised placeholders via Tone.js - no external audio assets.
// Isolated here so real recorded assets can replace it later.
const Sound = (() => {
  let ready = false;
  let noise, noiseFilter, bell, bird;
  async function ensure() {
    if (ready) return true;
    try {
      await Tone.start();
      // crinkle: white noise through a high-pass for a dry, papery texture
      noiseFilter = new Tone.Filter(1600, "highpass").toDestination();
      noise = new Tone.NoiseSynth({
        noise: { type: "white" },
        envelope: { attack: 0.001, decay: 0.05, sustain: 0 },
        volume: -18,
      }).connect(noiseFilter);
      bell = new Tone.Synth({
        oscillator: { type: "triangle" },
        envelope: { attack: 0.01, decay: 0.6, sustain: 0.02, release: 0.9 },
        volume: -10,
      }).toDestination();
      bird = new Tone.Synth({
        oscillator: { type: "triangle" },
        envelope: { attack: 0.004, decay: 0.05, sustain: 0.0, release: 0.05 },
        volume: -9,
      }).toDestination();
      ready = true;
      return true;
    } catch (_) {
      return false;
    }
  }
  const play = async (name) => {
    if (!(await ensure())) return;
    const t = Tone.now();
    try {
      if (name === "crumple") {
        // a soft cluster of short, randomised crackles = paper being crushed
        for (let k = 0; k < 9; k++) {
          const dt = k * 0.04 + Math.random() * 0.02;
          const f = 1400 + Math.random() * 2400;
          noiseFilter.frequency.setValueAtTime(f, t + dt);
          noise.triggerAttackRelease(0.015 + Math.random() * 0.03, t + dt, 0.12 + Math.random() * 0.26);
        }
      } else if (name === "bird") {
        // a few quick chirps that sweep up then settle
        const chirp = (t0) => {
          bird.triggerAttack(1700, t0);
          bird.frequency.setValueAtTime(1500, t0);
          bird.frequency.exponentialRampToValueAtTime(3000, t0 + 0.05);
          bird.frequency.exponentialRampToValueAtTime(2100, t0 + 0.1);
          bird.triggerRelease(t0 + 0.12);
        };
        chirp(t);
        chirp(t + 0.17);
        chirp(t + 0.33);
      } else if (name === "star") {
        bell.triggerAttackRelease("C6", "8n", t);
        bell.triggerAttackRelease("E6", "8n", t + 0.12);
        bell.triggerAttackRelease("G6", "4n", t + 0.24);
      } else if (name === "leaf") {
        bell.triggerAttackRelease("A4", "16n", t);
      } else if (name === "bloom") {
        bell.triggerAttackRelease("E5", "4n", t);
        bell.triggerAttackRelease("A5", "4n", t + 0.15);
        bell.triggerAttackRelease("C6", "2n", t + 0.3);
        bell.triggerAttackRelease("E6", "2n", t + 0.3);
      }
    } catch (_) {
      /* ignore */
    }
  };
  return { play, ensure };
})();

/* --------------------------- reduced motion ---------------------------- */
const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ============================ SVG artwork ============================== */

function StarGlyph({ size = 22, tone = "#d8b24a", accent = "#c99a2e" }) {
  // Folded origami-style 5-point star (two-tone facets).
  const pts = [];
  for (let i = 0; i < 5; i++) {
    const a = (Math.PI / 2.5) * i - Math.PI / 2;
    pts.push([50 + 46 * Math.cos(a), 50 + 46 * Math.sin(a)]);
  }
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden="true">
      {pts.map((p, i) => {
        const next = pts[(i + 1) % 5];
        return (
          <polygon
            key={i}
            points={`50,50 ${p[0]},${p[1]} ${next[0]},${next[1]}`}
            fill={i % 2 ? accent : tone}
            stroke="#b5851f"
            strokeWidth="0.6"
          />
        );
      })}
    </svg>
  );
}

function LetItGoBadge({ size = 74 }) {
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden="true">
      <circle cx="50" cy="50" r="47" fill="#f3e9d0" stroke="#b89a6a" strokeWidth="1.6" />
      <circle cx="50" cy="50" r="43" fill="none" stroke="#b89a6a" strokeWidth="0.7" opacity="0.6" />
      {/* origami dove */}
      <polygon points="52,28 66,17 58,31" fill="#d8caa8" stroke="#b0a07e" strokeWidth="0.9" strokeLinejoin="round" />
      <polygon points="41,31 51,24 60,31 51,38" fill="#e6d9bc" stroke="#b0a07e" strokeWidth="0.9" strokeLinejoin="round" />
      <polygon points="44,27 50,13 57,29" fill="#f1e7d0" stroke="#b0a07e" strokeWidth="0.9" strokeLinejoin="round" />
      <polygon points="41,30 32,26 43,26" fill="#efe4cc" stroke="#b0a07e" strokeWidth="0.9" strokeLinejoin="round" />
      {/* star + dashed trail */}
      <g transform="translate(69 22)">
        <polygon points={starPts(4)} fill="#d9b24a" stroke="#a8842a" strokeWidth="0.7" strokeLinejoin="round" />
      </g>
      <path d="M40 34 Q31 40 39 45" fill="none" stroke="#c9a86e" strokeWidth="1" strokeDasharray="2 2" opacity="0.7" />
      {/* wordmark */}
      <text x="50" y="60" textAnchor="middle" fontFamily="Georgia, 'Times New Roman', serif" fontStyle="italic" fontSize="15" fill="#5a4a38">let it out</text>
    </svg>
  );
}

function PlantGrowth({ leafCount, lilyBloomed, starsInCurrentJar }) {
  // A base plant that always looks alive: pot + sprout with 2 leaves per side.
  // Jar-driven growth leaves (one per completed jar) then climb above the base.
  const soilY = 236;

  const leaf = (key, x, y, side, scale, tone) => (
    <g key={key} transform={`translate(${x} ${y}) scale(${side * scale} ${scale}) rotate(-16)`}>
      <path
        d="M0 0 C 15 -12 36 -10 49 2 C 36 14 15 14 0 5 Z"
        fill={tone}
        stroke="#5f6f45"
        strokeWidth="0.8"
      />
      <path d="M3 3 C 19 0 34 0 46 2" fill="none" stroke="#5f6f45" strokeWidth="0.8" opacity="0.55" />
    </g>
  );

  // always-present base foliage: 2 rows => 2 leaves per side
  const baseRows = [216, 196];

  // growth leaves climb, auto-compressing so they always fit
  const n = Math.min(leafCount, 22);
  const bottom = 182;
  const top = 44;
  const spacing = Math.min(14, (bottom - top) / Math.max(n, 1));
  const growth = [];
  let lastY = bottom;
  for (let i = 0; i < n; i++) {
    const y = bottom - (i + 1) * spacing;
    growth.push({ y, side: i % 2 === 0 ? -1 : 1, i });
    lastY = y;
  }
  const stemTopY = n > 0 ? lastY - 8 : baseRows[baseRows.length - 1] - 16;

  return (
    <svg viewBox="0 0 200 300" width="100%" height="100%" aria-hidden="true">
      {/* pot body (behind the plant) */}
      <path
        d="M54 236 L146 236 L136 296 Q100 306 64 296 Z"
        fill="#b9724f"
        stroke="#9c5c3c"
        strokeWidth="2"
      />
      <path d="M64 296 Q100 306 136 296" fill="none" stroke="#8a4f34" strokeWidth="2" opacity="0.5" />

      {/* stem */}
      <path
        d={`M100 ${soilY} C 95 ${soilY - 46}, 105 ${stemTopY + 44}, 100 ${stemTopY}`}
        fill="none"
        stroke="#6f8050"
        strokeWidth="5"
        strokeLinecap="round"
      />

      {/* base leaves - 2 per side, always present */}
      {baseRows.map((y, idx) => (
        <g key={"base" + idx}>
          {leaf("bl" + idx, 100, y, -1, 1, idx % 2 ? "#7c8a5f" : "#8ba05f")}
          {leaf("br" + idx, 100, y - 3, 1, 1, idx % 2 ? "#8ba05f" : "#7c8a5f")}
        </g>
      ))}

      {/* growth leaves - one per completed jar */}
      {growth.map((g) => leaf("g" + g.i, 100, g.y, g.side, 0.92, g.i % 3 === 0 ? "#8ba05f" : "#7c8a5f"))}

      {/* lily blooms only at 200 */}
      {lilyBloomed && (
        <g transform={`translate(100 ${stemTopY - 4})`}>
          <g className="carry-bloom">
            {[0, 72, 144, 216, 288].map((deg) => (
              <ellipse
                key={deg}
                cx="0"
                cy="-16"
                rx="9"
                ry="20"
                fill="#f2c6d6"
                stroke="#e0a3ba"
                strokeWidth="1"
                transform={`rotate(${deg})`}
              />
            ))}
            <circle cx="0" cy="0" r="7" fill="#e8b84a" />
          </g>
        </g>
      )}

      {/* pot rim + soil (front) so the stem looks planted */}
      <path d="M48 226 L152 226 L148 242 L52 242 Z" fill="#c67f57" stroke="#9c5c3c" strokeWidth="2" />
      <ellipse cx="100" cy="230" rx="49" ry="7" fill="#5f4a38" />
      <ellipse cx="100" cy="229" rx="45" ry="5" fill="#6e5642" />
    </svg>
  );
}

function BagArt({ size = 104 }) {
  const h = Math.round((size * 130) / 120);
  return (
    <svg viewBox="0 0 120 130" width={size} height={h} aria-hidden="true">
      <ellipse cx="60" cy="120" rx="42" ry="6" fill="rgba(90,70,50,0.16)" />
      {/* handles */}
      <path d="M44 52 C 41 26, 65 24, 65 50" fill="none" stroke="#8a5c3c" strokeWidth="5" strokeLinecap="round" />
      <path d="M55 52 C 55 24, 79 26, 76 52" fill="none" stroke="#8a5c3c" strokeWidth="5" strokeLinecap="round" />
      {/* body */}
      <rect x="25" y="46" width="70" height="66" rx="17" fill="#b58c63" stroke="#9a6c46" strokeWidth="2" />
      <rect x="33" y="54" width="54" height="50" rx="12" fill="none" stroke="#8f6240" strokeWidth="1.6" opacity="0.5" />
      <path d="M30 58 Q60 50 90 58" fill="none" stroke="#caa27b" strokeWidth="2" opacity="0.5" />
      {/* worn spots */}
      <ellipse cx="51" cy="72" rx="4.2" ry="3" fill="#6f4a30" opacity="0.45" transform="rotate(-18 51 72)" />
      <ellipse cx="71" cy="86" rx="4.6" ry="3" fill="#6f4a30" opacity="0.45" transform="rotate(12 71 86)" />
      <ellipse cx="56" cy="95" rx="3.8" ry="2.6" fill="#6f4a30" opacity="0.45" transform="rotate(-8 56 95)" />
    </svg>
  );
}

function JarArt({ size = 104, count = 0 }) {
  const h = Math.round((size * 140) / 120);
  const colors = [
    ["#6f9f93", "#3f6f63"],
    ["#c07a54", "#8a4f34"],
    ["#d9b24a", "#a8842a"],
  ];
  const spots = [
    [58, 86, -8, 14],
    [46, 104, 10, 12],
    [72, 102, -6, 12],
    [60, 116, 6, 10],
    [45, 88, 14, 10],
    [75, 88, -12, 10],
    [53, 118, -6, 9],
    [69, 116, 8, 9],
    [61, 98, 2, 10],
    [50, 110, -10, 9],
  ];
  const n = Math.max(0, Math.min(count, spots.length));
  const body =
    "M36 48 Q34 40 60 40 Q86 40 84 48 L86 106 Q86 128 60 130 Q34 128 34 106 Z";
  return (
    <svg viewBox="0 0 120 140" width={size} height={h} aria-hidden="true">
      {/* ground shadow */}
      <ellipse cx="60" cy="138" rx="34" ry="6" fill="rgba(90,70,50,0.14)" />
      {/* glass body */}
      <path d={body} fill="#eef4f0" fillOpacity="0.5" stroke="#9bb3ac" strokeWidth="2.4" strokeLinejoin="round" />
      {/* origami stars, seated inside the jar */}
      {spots.slice(0, n).map((s, i) => {
        const [x, y, rot, r] = s;
        const [fill, stroke] = colors[i % 3];
        return (
          <g key={i} transform={`translate(${x} ${y}) rotate(${rot})`}>
            <polygon points={starPts(r)} fill={fill} stroke={stroke} strokeWidth="1.3" strokeLinejoin="round" />
            <polygon points={starPts(r * 0.5)} fill="rgba(255,255,255,0.28)" />
          </g>
        );
      })}
      {/* open mouth: double rim for glass thickness */}
      <ellipse cx="60" cy="40" rx="26" ry="6.5" fill="#e8efeb" fillOpacity="0.8" stroke="#9bb3ac" strokeWidth="2.4" />
      <ellipse cx="60" cy="41.6" rx="20" ry="4.4" fill="none" stroke="#9bb3ac" strokeWidth="1.3" opacity="0.6" />
      {/* glass highlight */}
      <path d="M44 54 Q40 80 47 108" fill="none" stroke="#ffffff" strokeWidth="3" opacity="0.45" strokeLinecap="round" />
    </svg>
  );
}

function CrumpledArt({ size = 64 }) {
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden="true">
      <path
        d="M18 30 L40 18 L64 24 L84 40 L78 66 L58 82 L30 78 L14 58 Z"
        fill="#efe6d4"
        stroke="#cdbfa3"
        strokeWidth="1.5"
      />
      <path
        d="M40 18 L46 46 L18 30 M84 40 L52 50 L78 66 M30 78 L48 54 L58 82 M52 50 L46 46 M52 50 L58 82"
        fill="none"
        stroke="#c3b393"
        strokeWidth="1.2"
        opacity="0.8"
      />
    </svg>
  );
}

function BirdArt({ size = 64 }) {
  const h = Math.round((size * 110) / 120);
  return (
    <svg viewBox="0 0 120 110" width={size} height={h} aria-hidden="true">
      {/* back wing (raised) */}
      <polygon points="60,48 92,14 74,52" fill="#c9b892" stroke="#b0a07e" strokeWidth="1" strokeLinejoin="round" />
      {/* tail */}
      <polygon points="66,58 104,84 70,70" fill="#d8caa8" stroke="#b0a07e" strokeWidth="1" strokeLinejoin="round" />
      {/* body */}
      <polygon points="40,58 60,44 74,58 60,76" fill="#e6d9bc" stroke="#b0a07e" strokeWidth="1" strokeLinejoin="round" />
      {/* front wing (raised) */}
      <polygon points="44,46 52,8 66,50" fill="#f1e7d0" stroke="#b0a07e" strokeWidth="1" strokeLinejoin="round" />
      {/* head + beak */}
      <polygon points="40,54 18,44 42,44" fill="#efe4cc" stroke="#b0a07e" strokeWidth="1" strokeLinejoin="round" />
      {/* fold creases */}
      <path d="M60 44 L60 76 M52 8 L60 50 M92 14 L66 52" stroke="#c3b590" strokeWidth="0.8" fill="none" opacity="0.7" />
    </svg>
  );
}

/* ============================== app ================================== */

const PALETTE = {
  ink: "#4a3f35",
  inkSoft: "#7a6c5c",
  cream: "#fbf6ec",
  line: "#e7dcc6",
};

// Procedural fibre grain (fractal noise) as an inline SVG data-URI - no assets.
const PAPER_GRAIN =
  'url("data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">' +
      '<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" stitchTiles="stitch"/>' +
      '<feColorMatrix type="saturate" values="0"/></filter>' +
      '<rect width="200" height="200" filter="url(#n)"/></svg>'
  ) +
  '")';

// Slightly torn top deckle, faintly irregular bottom, clean sides.
const PAPER_CLIP =
  "polygon(0% 1.8%, 7% 0.4%, 14% 2.0%, 21% 0.5%, 29% 2.2%, 37% 0.6%, 45% 2.0%, " +
  "53% 0.5%, 61% 2.2%, 69% 0.6%, 77% 1.9%, 85% 0.4%, 93% 2.0%, 100% 0.8%, " +
  "100% 99.3%, 87% 99.7%, 73% 99.2%, 59% 99.7%, 45% 99.2%, 31% 99.7%, 17% 99.2%, 5% 99.6%, 0% 99.1%)";

const LOGO_SRC =
  "data:image/jpeg;base64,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";


/* ---------------------- export helpers (local only) -------------------- */
function dateStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 0);
}
// Dependency-free PDF of kept (Bag + Jar) memories in the Let It Out style.
function buildMemoriesPDFString(memories) {
  const PAGE_W = 595.28, PAGE_H = 841.89, M = 64;
  const contentW = PAGE_W - M * 2;
  const ink = "0.290 0.247 0.208 rg";
  const soft = "0.478 0.424 0.361 rg";
  const ruleCol = "0.827 0.749 0.639 RG";
  const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const toL1 = (s) => Array.from(String(s)).map((ch) => (ch.codePointAt(0) <= 255 ? ch : "?")).join("");
  const dateFmt = (iso) => new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const wrap = (text, size, maxW) => {
    const maxChars = Math.max(8, Math.floor(maxW / (size * 0.5)));
    const out = [];
    String(text).split(/\r?\n/).forEach((par) => {
      if (par.trim() === "") { out.push(""); return; }
      let line = "";
      par.split(/\s+/).forEach((w) => {
        if (w.length > maxChars) {
          if (line) { out.push(line); line = ""; }
          for (let i = 0; i < w.length; i += maxChars) out.push(w.slice(i, i + maxChars));
          return;
        }
        if ((line ? line + " " + w : w).length <= maxChars) line = line ? line + " " + w : w;
        else { out.push(line); line = w; }
      });
      if (line) out.push(line);
    });
    return out;
  };
  const items = memories
    .filter((m) => (m.state === "BAG" || m.state === "JAR") && !m.archived)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const pages = [];
  let ops = [], y = 0;
  const startPage = () => { ops = []; y = PAGE_H - M; };
  const endPage = () => { pages.push(ops); };
  const need = (h) => { if (y - h < M) { endPage(); startPage(); } };
  const text = (x, yy, size, font, color, str) =>
    ops.push(`BT ${color} /${font} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${yy.toFixed(2)} Tm (${esc(toL1(str))}) Tj ET`);
  const rule = (yy) => ops.push(`${ruleCol} 0.8 w ${M.toFixed(2)} ${yy.toFixed(2)} m ${(PAGE_W - M).toFixed(2)} ${yy.toFixed(2)} l S`);
  startPage();
  text(M, y, 24, "F2", ink, "Let It Out"); y -= 20;
  text(M, y, 12, "F3", soft, "Your memories - a quiet keepsake"); y -= 16;
  text(M, y, 10, "F1", soft, "Exported " + dateFmt(new Date().toISOString()) + "   -   " + items.length + (items.length === 1 ? " memory" : " memories")); y -= 14;
  rule(y); y -= 26;
  if (items.length === 0) {
    text(M, y, 12, "F3", soft, "No kept memories yet.");
  } else {
    items.forEach((m) => {
      const label = m.state === "JAR" ? "Kept in the Jar" : "Carried in the Bag";
      const bodyLines = wrap(m.text, 12, contentW);
      need(20 + bodyLines.length * 16 + 24);
      text(M, y, 12, "F2", ink, dateFmt(m.createdAt));
      const lw = label.length * 10 * 0.5;
      text(PAGE_W - M - lw, y, 10, "F3", soft, label);
      y -= 18;
      bodyLines.forEach((ln) => { need(16); text(M, y, 12, "F1", ink, ln); y -= 16; });
      y -= 10; rule(y); y -= 18;
    });
  }
  endPage();
  const objs = [];
  objs.push([1, "<< /Type /Catalog /Pages 2 0 R >>"]);
  const kids = pages.map((_, i) => `${6 + i * 2} 0 R`).join(" ");
  objs.push([2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`]);
  objs.push([3, "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>"]);
  objs.push([4, "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding >>"]);
  objs.push([5, "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic /Encoding /WinAnsiEncoding >>"]);
  pages.forEach((arr, i) => {
    const content = arr.join("\n");
    objs.push([6 + i * 2, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W.toFixed(2)} ${PAGE_H.toFixed(2)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${7 + i * 2} 0 R >>`]);
    objs.push([7 + i * 2, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`]);
  });
  objs.sort((a, b) => a[0] - b[0]);
  let out = "%PDF-1.4\n";
  const offsets = {};
  objs.forEach(([num, body]) => { offsets[num] = out.length; out += `${num} 0 obj\n${body}\nendobj\n`; });
  const xrefPos = out.length;
  const maxNum = objs[objs.length - 1][0];
  out += `xref\n0 ${maxNum + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= maxNum; n++) out += `${String(offsets[n] || 0).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${maxNum + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return out;
}
function buildMemoriesPDF(memories) {
  const s = buildMemoriesPDFString(memories);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
  return new Blob([bytes], { type: "application/pdf" });
}

/* ------------------------------ Toggle --------------------------------- */
function Toggle({ label, desc, checked, onChange }) {
  return (
    <div style={styles.toggleRow}>
      <div style={{ flex: 1 }}>
        <div style={styles.toggleLabel}>{label}</div>
        {desc && <div style={styles.toggleDesc}>{desc}</div>}
      </div>
      <button
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={onChange}
        style={{ ...styles.switch, ...(checked ? styles.switchOn : {}) }}
      >
        <span style={{ ...styles.knob, ...(checked ? styles.knobOn : {}) }} />
      </button>
    </div>
  );
}

/* Preview-only stand-in for the Google account real sign-in returns.
   The real path (Supabase OAuth) lives in App.signInWithGoogle and runs
   whenever Supabase is configured; this modal only appears in preview. */
function PreviewSignInModal({ onCancel, onConfirm }) {
  const [nm, setNm] = useState("");
  const [em, setEm] = useState("");
  const valid = /\S+@\S+\.\S+/.test(em);
  return (
    <div style={styles.modalScrim} role="dialog" aria-modal="true" aria-label="Continue with Google">
      <div style={styles.modalCard}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
          <GoogleG size={20} />
          <h2 style={styles.modalTitle}>Continue with Google</h2>
        </div>
        <p style={styles.modalText}>
          Preview mode - this stands in for the Google account real sign-in returns. No Google account is contacted
          here; live sign-in activates once Supabase is configured for deployment.
        </p>
        <label style={styles.fieldLabel} htmlFor="pv-name">Name</label>
        <input id="pv-name" style={styles.nameInput} value={nm} onChange={(e) => setNm(e.target.value)} placeholder="Your name" />
        <label style={styles.fieldLabel} htmlFor="pv-email">Email</label>
        <input id="pv-email" type="email" style={styles.nameInput} value={em} onChange={(e) => setEm(e.target.value)} placeholder="you@gmail.com" />
        <div style={styles.modalRow}>
          <button style={styles.softBtn} onClick={onCancel}>Cancel</button>
          <button style={{ ...styles.primaryBtn, opacity: valid ? 1 : 0.5 }} disabled={!valid} onClick={() => onConfirm({ name: nm, email: em })}>Continue</button>
        </div>
      </div>
    </div>
  );
}

function GoogleG({ size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24s.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

// Read an image file, center-crop to a square, and shrink to a small data URL.
function fileToAvatarDataUrl(file, cb) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      try {
        const size = 220;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        const min = Math.min(img.width, img.height);
        const sx = (img.width - min) / 2;
        const sy = (img.height - min) / 2;
        ctx.drawImage(img, sx, sy, min, min, 0, 0, size, size);
        cb(canvas.toDataURL("image/jpeg", 0.85));
      } catch (_) {
        cb(reader.result);
      }
    };
    img.onerror = () => cb(reader.result);
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

function ProfileView({ setRoute, session, supabaseReady, onSignIn, onMockSignIn, onSignOut, soundOn, toggleSound, animationsOn, toggleMotion, memories, onExportPDF, onExportJSON, onDeleteAll, avatarPhoto, onSetPhoto, onRemovePhoto }) {
  const [confirming, setConfirming] = useState(false);
  const [showSignIn, setShowSignIn] = useState(false);
  const fileRef = useRef(null);

  const signedIn = !!session;
  const user = session?.user;
  const email = user?.email || "";
  const meta = user?.user_metadata || {};
  const dispName = meta.full_name || meta.name || (email ? email.split("@")[0] : "");
  const avatar = meta.avatar_url || null;
  const initial = dispName ? dispName[0].toUpperCase() : null;
  const shownAvatar = avatarPhoto || avatar;

  const carried = memories.filter((m) => m.state === "BAG" && !m.archived).length;
  const preserved = memories.filter((m) => m.state === "JAR" && !m.archived).length;
  const releasedCount = memories.filter((m) => m.state === "RELEASED").length;
  const total = carried + preserved + releasedCount;
  const starCount = preserved;
  const leafCount = Math.floor(starCount / 10);
  const starsInCurrentJar = starCount % 10;
  const toNextLeaf = 10 - starsInCurrentJar;
  const lilyBloomed = starCount >= 200;

  const handleSignInClick = () => {
    if (supabaseReady) onSignIn();
    else setShowSignIn(true);
  };

  return (
    <div style={styles.pageWrap}>
      <BackBar title="My Space" subtitle="A little corner, just for you." onBack={() => setRoute({ page: "home", id: null })} />
      <div style={styles.profWrap}>

        <section style={styles.profSection} aria-label="Personal">
          <h2 style={styles.profHeading}>Personal</h2>
          <div style={styles.profPersonal}>
            <div style={styles.avatarWrap}>
              <div style={styles.avatar} aria-hidden="true">
                {shownAvatar ? <img src={shownAvatar} alt="" style={styles.avatarImg} /> : initial || <User size={22} />}
              </div>
              <button
                type="button"
                style={styles.avatarCamera}
                onClick={() => fileRef.current && fileRef.current.click()}
                aria-label={avatarPhoto ? "Change profile photo" : "Add profile photo"}
              >
                <Camera size={13} />
              </button>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                style={{ display: "none" }}
                onChange={(e) => {
                  const f = e.target.files && e.target.files[0];
                  if (f) onSetPhoto(f);
                  e.target.value = "";
                }}
              />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              {signedIn ? (
                <>
                  <div style={styles.signedName}>{dispName || "Signed in"}</div>
                  {email && <div style={styles.signedEmail}>{email}</div>}
                  <div style={styles.providerTag}><GoogleG size={13} /> Signed in with Google</div>
                </>
              ) : (
                <>
                  <div style={styles.signedName}>Guest</div>
                  <div style={styles.signedEmail}>Not signed in</div>
                </>
              )}
              <div style={styles.photoControls}>
                <button style={styles.linkBtnSmall} onClick={() => fileRef.current && fileRef.current.click()}>
                  {avatarPhoto ? "Change photo" : "Add photo"}
                </button>
                {avatarPhoto && (
                  <button style={styles.linkBtnSmall} onClick={onRemovePhoto}>Remove</button>
                )}
              </div>
            </div>
          </div>
          <div style={styles.authRow}>
            {signedIn ? (
              <button style={styles.softBtn} onClick={onSignOut}>Sign out</button>
            ) : (
              <button style={styles.googleBtn} onClick={handleSignInClick}>
                <GoogleG size={16} /> Continue with Google
              </button>
            )}
          </div>
          {!signedIn && (
            <p style={styles.profNote}>Sign in to keep your memories safe and accessible wherever you are.</p>
          )}
        </section>

        <section style={styles.profSection} aria-label="Your journey">
          <h2 style={styles.profHeading}>Your Journey</h2>
          <p style={styles.profSub}>
            {total === 0 ? "Nothing let out yet." : `You've let out ${total} ${total === 1 ? "thought" : "thoughts"}.`}
          </p>
          <div style={styles.journeyGrid}>
            <div style={styles.journeyStat}>
              <div style={styles.journeyIcon}><BagArt size={46} /></div>
              <div style={styles.journeyCount}>{carried}</div>
              <div style={styles.journeyLabel}>Carried</div>
            </div>
            <div style={styles.journeyStat}>
              <div style={styles.journeyIcon}><JarArt size={40} count={Math.min(preserved, 10)} /></div>
              <div style={styles.journeyCount}>{preserved}</div>
              <div style={styles.journeyLabel}>Preserved</div>
            </div>
            <div style={styles.journeyStat}>
              <div style={styles.journeyIcon}><BirdArt size={46} /></div>
              <div style={styles.journeyCount}>{releasedCount}</div>
              <div style={styles.journeyLabel}>Released</div>
            </div>
          </div>
        </section>

        <section style={styles.profSection} aria-label="Your garden">
          <h2 style={styles.profHeading}>Your Garden</h2>
          <div style={styles.gardenRow}>
            <div style={styles.gardenPlant}>
              <PlantGrowth leafCount={leafCount} lilyBloomed={lilyBloomed} starsInCurrentJar={starsInCurrentJar} />
            </div>
            <p style={styles.gardenText}>
              {starCount === 0
                ? "Nothing growing yet - preserve a good moment as a star to begin. Every 10 stars grows a new leaf."
                : lilyBloomed
                ? `${starCount} stars brought the lily into full bloom.`
                : leafCount === 0
                ? `${starCount} of 10 stars toward your first leaf - ${toNextLeaf} more to grow it.`
                : `${leafCount} ${leafCount === 1 ? "leaf has" : "leaves have"} grown from ${leafCount * 10} stars. ${toNextLeaf} more ${toNextLeaf === 1 ? "star" : "stars"} for the next.`}
            </p>
          </div>
        </section>

        <section style={styles.profSection} aria-label="Preferences">
          <h2 style={styles.profHeading}>Preferences</h2>
          <div style={styles.prefRow}>
            <span style={styles.prefIcon}><Volume2 size={18} /></span>
            <div style={{ flex: 1 }}><Toggle label="Sounds" checked={soundOn} onChange={toggleSound} /></div>
          </div>
          <div style={{ height: 10 }} />
          <div style={styles.prefRow}>
            <span style={styles.prefIcon}><Sparkles size={18} /></span>
            <div style={{ flex: 1 }}><Toggle label="Gentle motion" checked={animationsOn} onChange={toggleMotion} /></div>
          </div>
        </section>

        <section style={styles.profSection} aria-label="Your memories">
          <h2 style={styles.profHeading}>Your Memories</h2>
          <div style={styles.privacyRow}><Lock size={15} /> Your thoughts are private.</div>
          <div style={styles.exportRow}>
            <button style={styles.softBtn} onClick={onExportPDF}>Export as PDF</button>
            <button style={styles.softBtn} onClick={onExportJSON}>Export as JSON</button>
          </div>
          <p style={styles.profNote}>Released memories aren't included - once a bird flies away, it's gone for good.</p>
          <div style={styles.dangerZone}>
            {!confirming ? (
              <button style={styles.dangerBtn} onClick={() => setConfirming(true)}>Delete all memories</button>
            ) : (
              <div style={styles.confirmBox} role="alertdialog" aria-label="Confirm delete all memories">
                <p style={styles.confirmText}>Delete everything in your Bag and Jar? This can't be undone.</p>
                <div style={styles.confirmRow}>
                  <button style={styles.softBtn} onClick={() => setConfirming(false)}>Keep them</button>
                  <button style={styles.dangerBtnSolid} onClick={() => { onDeleteAll(); setConfirming(false); }}>Delete all</button>
                </div>
              </div>
            )}
          </div>
        </section>

        <div style={styles.profFooter}>
          <div style={styles.footerBrand}>Let It Out</div>
          <div style={styles.footerQuote}>"Some things are easier to release on paper."</div>
          <div style={styles.footerVersion}>Version 1.0</div>
        </div>
      </div>

      {showSignIn && !supabaseReady && (
        <PreviewSignInModal
          onCancel={() => setShowSignIn(false)}
          onConfirm={(u) => { setShowSignIn(false); onMockSignIn(u); }}
        />
      )}
    </div>
  );
}



export default function App() {
  const [memories, setMemories] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [route, setRoute] = useState({ page: "home", id: null });
  const [draft, setDraft] = useState("");
  const [entryDate, setEntryDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [phase, setPhase] = useState("writing"); // writing | choosing
  const [soundOn, setSoundOn] = useState(false);
  const [animationsOn, setAnimationsOn] = useState(true);
  const [profileName, setProfileName] = useState("");
  const [avatarPhoto, setAvatarPhoto] = useState("");
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [overlay, setOverlay] = useState(null); // {action, text, onDone}
  const [showDev, setShowDev] = useState(false);
  const [session, setSession] = useState(null);
  const [authReady, setAuthReady] = useState(!isSupabaseConfigured);
  const [migratePrompt, setMigratePrompt] = useState(false);
  const liveRef = useRef(null);
  const skipSaveRef = useRef(false);
  const migrationHandledRef = useRef(false);
  const userId = session?.user?.id || null;

  /* auth session (null when not configured or signed out) */
  useEffect(() => {
    if (!supabase) {
      setAuthReady(true);
      return;
    }
    let alive = true;
    supabase.auth.getSession().then(({ data }) => {
      if (alive) {
        setSession(data.session || null);
        setAuthReady(true);
      }
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s || null));
    return () => {
      alive = false;
      sub?.subscription?.unsubscribe?.();
    };
  }, []);

  /* load memories from the active source whenever the signed-in user changes */
  useEffect(() => {
    if (!authReady) return;
    let alive = true;
    (async () => {
      let mems = [];
      try {
        mems = await loadMemories(userId);
      } catch (_) {
        mems = localRepo.load();
      }
      if (!alive) return;
      skipSaveRef.current = true;
      setMemories(Array.isArray(mems) ? mems : []);
      setLoaded(true);
      // offer guest -> account migration once per sign-in
      if (userId && supabase && !migrationHandledRef.current) {
        const guest = await localRepo.load();
        const dismissed = await localRepo.migrationDismissed();
        if (guest.length > 0 && !dismissed) setMigratePrompt(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [userId, authReady]);

  /* persist on change to the active source */
  useEffect(() => {
    if (!loaded) return;
    if (skipSaveRef.current) {
      skipSaveRef.current = false;
      return;
    }
    persistMemories(memories, userId).catch(() => {});
  }, [memories, loaded, userId]);

  /* load settings once, then persist on change (settings stay on-device) */
  useEffect(() => {
    let alive = true;
    (async () => {
      const s = await localRepo.loadSettings();
      if (!alive) return;
      if (s) {
        if (typeof s.soundOn === "boolean") setSoundOn(s.soundOn);
        if (typeof s.animationsOn === "boolean") setAnimationsOn(s.animationsOn);
        if (typeof s.name === "string") setProfileName(s.name);
        if (typeof s.photo === "string") setAvatarPhoto(s.photo);
      }
      setSettingsLoaded(true);
    })();
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (settingsLoaded) localRepo.saveSettings({ soundOn, animationsOn, name: profileName, photo: avatarPhoto });
  }, [soundOn, animationsOn, profileName, avatarPhoto, settingsLoaded]);

  /* derived collections & growth - the single source of truth */
  const derived = useMemo(() => {
    const bag = memories
      .filter((m) => m.state === STATE.BAG && !m.archived)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const jar = memories
      .filter((m) => m.state === STATE.JAR && !m.archived)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const starCount = jar.length;
    const completedJars = Math.floor(starCount / 10);
    const starsInCurrentJar = starCount % 10;
    const leafCount = completedJars;
    const lilyBloomed = starCount >= 200;
    return { bag, jar, starCount, completedJars, starsInCurrentJar, leafCount, lilyBloomed };
  }, [memories]);

  const prevLeaves = useRef(0);
  const prevBloom = useRef(false);
  useEffect(() => {
    if (!loaded) {
      prevLeaves.current = derived.leafCount;
      prevBloom.current = derived.lilyBloomed;
      return;
    }
    if (derived.leafCount > prevLeaves.current && soundOn) Sound.play("leaf");
    if (derived.lilyBloomed && !prevBloom.current && soundOn) Sound.play("bloom");
    prevLeaves.current = derived.leafCount;
    prevBloom.current = derived.lilyBloomed;
  }, [derived.leafCount, derived.lilyBloomed, loaded, soundOn]);

  const say = (msg) => {
    if (liveRef.current) liveRef.current.textContent = msg;
  };

  const toggleSound = async () => {
    const next = !soundOn;
    setSoundOn(next);
    if (next) await Sound.ensure();
  };

  const toggleMotion = () => setAnimationsOn((v) => !v);

  const exportJSON = () => {
    const blob = new Blob([JSON.stringify(memories, null, 2)], { type: "application/json" });
    downloadBlob(blob, `let-it-out-memories-${dateStamp()}.json`);
    say("Memories exported as JSON.");
  };
  const exportPDF = () => {
    const blob = buildMemoriesPDF(memories);
    downloadBlob(blob, `let-it-out-memories-${dateStamp()}.pdf`);
    say("Memories exported as PDF.");
  };
  const deleteAllMemories = () => {
    setMemories([]);
    say("All memories deleted.");
  };
  const setPhoto = (file) =>
    fileToAvatarDataUrl(file, (url) => {
      setAvatarPhoto(url);
      say("Photo updated.");
    });
  const removePhoto = () => {
    setAvatarPhoto("");
    say("Photo removed.");
  };

  const signInWithGoogle = async () => {
    if (!supabase) return;
    await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: window.location.origin },
    });
  };
  const signOut = async () => {
    if (supabase && !session?.preview) await supabase.auth.signOut();
    setSession(null);
    say("Signed out.");
  };
  // preview-only: set a session-shaped mock so the signed-in UI is demonstrable
  const mockSignIn = (profile) => {
    setSession({
      user: {
        id: "preview-" + Math.random().toString(36).slice(2, 9),
        email: (profile.email || "").trim(),
        user_metadata: {
          full_name: (profile.name || "").trim() || (profile.email || "").split("@")[0],
          avatar_url: null,
        },
      },
      preview: true,
    });
    say("Signed in for preview.");
  };
  const migrateKeep = async () => {
    const guest = await localRepo.load();
    try {
      await cloudRepo.migrate(userId, guest);
      await localRepo.clear();
      await localRepo.dismissMigration();
      const mems = await cloudRepo.list(userId);
      skipSaveRef.current = true;
      setMemories(mems);
      say("Your memories were added to your account.");
    } catch (_) {
      say("Couldn't move your memories. They're still saved on this device.");
    }
    migrationHandledRef.current = true;
    setMigratePrompt(false);
  };
  const migrateFresh = async () => {
    // don't migrate and don't delete the local memories
    await localRepo.dismissMigration();
    migrationHandledRef.current = true;
    setMigratePrompt(false);
  };

  /* run a transform animation, then commit the change */
  const runAction = useCallback(
    (action, text, commit, doneMsg) => {
      const reduced = prefersReducedMotion() || !animationsOn;
      const dur = reduced ? 260 : 1500;
      if (soundOn) {
        if (action === "CRUMBLED") Sound.play("crumple");
        else if (action === "BIRD") Sound.play("bird");
        else if (action === "STAR") Sound.play("star");
      }
      setOverlay({ action, text, reduced });
      window.setTimeout(() => {
        commit();
        setOverlay(null);
        say(doneMsg);
      }, dur);
    },
    [soundOn, animationsOn]
  );

  /* new entry from the writing paper */
  const chooseForDraft = (action) => {
    const text = draft.trim();
    if (!text) return;
    const state = ACTION_TO_STATE[action];
    const created = entryDate ? new Date(entryDate + "T12:00:00").toISOString() : nowISO();
    runAction(
      action,
      text,
      () => {
        if (action === "BIRD") {
          // released: recorded as RELEASED, excluded from every collection
          setMemories((ms) => [
            ...ms,
            {
              id: uid(),
              text,
              createdAt: created,
              updatedAt: nowISO(),
              state: STATE.RELEASED,
              archived: true,
            },
          ]);
        } else {
          setMemories((ms) => [
            ...ms,
            {
              id: uid(),
              text,
              createdAt: created,
              updatedAt: nowISO(),
              state,
              archived: false,
            },
          ]);
        }
        setDraft("");
        setEntryDate(new Date().toISOString().slice(0, 10));
        setPhase("writing");
      },
      action === "CRUMBLED"
        ? "Placed in the bag."
        : action === "BIRD"
        ? "Released. It has flown away."
        : "Kept in the jar as a star."
    );
  };

  /* change an existing memory's action */
  const changeMemory = (mem, action) => {
    runAction(
      action,
      mem.text,
      () => {
        setMemories((ms) =>
          ms.map((m) =>
            m.id === mem.id
              ? {
                  ...m,
                  state: ACTION_TO_STATE[action],
                  archived: action === "BIRD",
                  updatedAt: nowISO(),
                }
              : m
          )
        );
        setRoute({ page: action === "BIRD" ? "home" : action === "CRUMBLED" ? "bag" : "jar", id: null });
      },
      action === "CRUMBLED"
        ? "Moved to the bag."
        : action === "BIRD"
        ? "Released and let go."
        : "Kept in the jar."
    );
  };

  const deleteMemory = (id) => {
    setMemories((ms) => ms.filter((m) => m.id !== id));
    setRoute((r) => (r.id === id ? { page: "home", id: null } : r));
    say("Memory removed.");
  };
  const deleteMemories = (ids) => {
    if (!ids || !ids.length) return;
    const set = new Set(ids);
    setMemories((ms) => ms.filter((m) => !set.has(m.id)));
    say(`${ids.length} ${ids.length === 1 ? "memory" : "memories"} removed.`);
  };

  /* dev-only seeding (drives the REAL model; never fakes the visual) */
  const seedStars = (target) => {
    setMemories((ms) => {
      const cur = ms.filter((m) => m.state === STATE.JAR && !m.archived).length;
      const add = Math.max(0, target - cur);
      const extra = [];
      for (let i = 0; i < add; i++) {
        const d = new Date(Date.now() - i * 3600_000).toISOString();
        extra.push({
          id: uid(),
          text: `A small good thing (${cur + i + 1}).`,
          createdAt: d,
          updatedAt: d,
          state: STATE.JAR,
          archived: false,
        });
      }
      return [...ms, ...extra];
    });
  };
  const clearAll = () => setMemories([]);

  if (!loaded) {
    return (
      <div style={styles.boot}>
        <StyleTag />
        <div style={{ color: PALETTE.inkSoft }}>opening the room…</div>
      </div>
    );
  }

  const openMemory = memories.find((m) => m.id === route.id) || null;

  return (
    <div style={styles.root} className={animationsOn ? undefined : "carry-no-motion"}>
      <StyleTag />
      <div aria-live="polite" ref={liveRef} style={styles.srOnly} />

      <main style={styles.main}>
        <div style={styles.topRight}>
          <button
            onClick={toggleSound}
            style={styles.soundBtn}
            aria-pressed={soundOn}
            aria-label={soundOn ? "Sound on. Mute sound." : "Sound off. Turn sound on."}
            title={soundOn ? "Sound on" : "Sound off"}
          >
            {soundOn ? <Volume2 size={18} /> : <VolumeX size={18} />}
          </button>
          <button style={styles.soundBtn} aria-label="Open your space" title="Your space" onClick={() => setRoute({ page: "profile", id: null })}>
            <User size={18} />
          </button>
        </div>

        {route.page === "home" && (
          <HomeView
            draft={draft}
            setDraft={setDraft}
            entryDate={entryDate}
            setEntryDate={setEntryDate}
            phase={phase}
            setPhase={setPhase}
            chooseForDraft={chooseForDraft}
            derived={derived}
            setRoute={setRoute}
          />
        )}
        {route.page === "bag" && (
          <BagView bag={derived.bag} setRoute={setRoute} onDelete={deleteMemory} onDeleteMany={deleteMemories} />
        )}
        {route.page === "jar" && (
          <JarView derived={derived} setRoute={setRoute} onDelete={deleteMemory} onDeleteMany={deleteMemories} />
        )}
        {route.page === "memory" && openMemory && (
          <MemoryView mem={openMemory} onChange={changeMemory} onDelete={deleteMemory} setRoute={setRoute} />
        )}
        {route.page === "memory" && !openMemory && (
          <div style={styles.centerNote}>
            <p style={{ color: PALETTE.inkSoft }}>That memory is no longer here.</p>
            <button style={styles.linkBtn} onClick={() => setRoute({ page: "home", id: null })}>
              Back to the room
            </button>
          </div>
        )}
        {route.page === "profile" && (
          <ProfileView
            setRoute={setRoute}
            session={session}
            supabaseReady={isSupabaseConfigured}
            onSignIn={signInWithGoogle}
            onMockSignIn={mockSignIn}
            onSignOut={signOut}
            soundOn={soundOn}
            toggleSound={toggleSound}
            animationsOn={animationsOn}
            toggleMotion={toggleMotion}
            memories={memories}
            onExportPDF={exportPDF}
            onExportJSON={exportJSON}
            onDeleteAll={deleteAllMemories}
            avatarPhoto={avatarPhoto}
            onSetPhoto={setPhoto}
            onRemovePhoto={removePhoto}
          />
        )}
      </main>

      <DevPanel
        show={showDev}
        setShow={setShowDev}
        derived={derived}
        seedStars={seedStars}
        clearAll={clearAll}
      />

      {overlay && <TransformOverlay overlay={overlay} />}

      {migratePrompt && (
        <div style={styles.modalScrim} role="alertdialog" aria-label="Keep your memories">
          <div style={styles.modalCard}>
            <h2 style={styles.modalTitle}>Keep your memories?</h2>
            <p style={styles.modalText}>
              These memories are saved on this device. Would you like to keep them in your Let It Out account?
            </p>
            <div style={styles.modalRow}>
              <button style={styles.softBtn} onClick={migrateFresh}>Start fresh</button>
              <button style={styles.primaryBtn} onClick={migrateKeep}>Keep my memories</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------- header -------------------------------- */
function Header({ route, setRoute, soundOn, toggleSound, bagCount, jarCount }) {
  const go = (page) => setRoute({ page, id: null });
  const tab = (page, label) => (
    <button
      onClick={() => go(page)}
      aria-current={route.page === page ? "page" : undefined}
      style={{
        ...styles.navTab,
        ...(route.page === page ? styles.navTabActive : {}),
      }}
    >
      {label}
    </button>
  );
  return (
    <header style={styles.header}>
      <button
        style={styles.brandBadge}
        onClick={() => go("home")}
        aria-label="Let It Out - go to the room"
      >
        let it out
      </button>
      <nav style={styles.nav} aria-label="Main">
        {tab("home", "Room")}
        {tab("bag", "Bag")}
        {tab("jar", "Jar")}
      </nav>
      <button
        onClick={toggleSound}
        style={styles.soundBtn}
        aria-pressed={soundOn}
        aria-label={soundOn ? "Sound on. Mute sound." : "Sound off. Turn sound on."}
        title={soundOn ? "Sound on" : "Sound off"}
      >
        {soundOn ? <Volume2 size={18} /> : <VolumeX size={18} />}
      </button>
      <button
        style={styles.soundBtn}
        aria-label="Profile (sign-in placeholder)"
        title="Profile"
        onClick={() => {}}
      >
        <User size={18} />
      </button>
    </header>
  );
}

/* -------------------------------- home --------------------------------- */
function HomeView({ draft, setDraft, entryDate, setEntryDate, phase, setPhase, chooseForDraft, derived, setRoute }) {
  return (
    <div style={styles.room} aria-label="Your room">
      <div style={styles.roomTop}>
        <div style={styles.badgeHolder}>
          <img src={LOGO_SRC} alt="Let It Out" style={styles.logoImg} />
        </div>
      </div>
      <h1 style={styles.question}>What are you carrying?</h1>

      {/* paper */}
      <section style={styles.paperStage} aria-label="Writing paper">
        <div style={styles.paperWrap} className="carry-paper-in">
          <div style={styles.paper}>
            <div style={styles.paperGrain} aria-hidden="true" />
            <div style={styles.paperInner}>
              <textarea
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  if (phase !== "writing") setPhase("writing");
                }}
                placeholder="Feel free to start…"
                style={styles.textarea}
                aria-label="Write what you are carrying"
                rows={5}
              />
              {phase === "writing" ? (
                <div style={styles.paperFooter}>
                  <label style={styles.dateWrap}>
                    <span style={styles.dateLabel}>Date</span>
                    <input
                      type="date"
                      value={entryDate}
                      max={new Date().toISOString().slice(0, 10)}
                      onChange={(e) => setEntryDate(e.target.value)}
                      style={styles.dateInput}
                      aria-label="Date for this entry"
                    />
                  </label>
                  <button
                    style={{ ...styles.submitRound, opacity: draft.trim() ? 1 : 0.4 }}
                    disabled={!draft.trim()}
                    onClick={() => setPhase("choosing")}
                    aria-label="Place on paper and choose an action"
                  >
                    <ArrowRight size={20} />
                  </button>
                </div>
              ) : (
                <ActionButtons onChoose={chooseForDraft} onCancel={() => setPhase("writing")} />
              )}
            </div>
          </div>
        </div>
      </section>

      {/* bottom shelf: plant on the left, bag + jar on the right */}
      <div style={styles.shelf}>
        <div
          style={styles.plantBtn}
          role="img"
          aria-label={`Plant. ${derived.leafCount} ${derived.leafCount === 1 ? "leaf" : "leaves"}, ${derived.starCount} stars kept.${derived.lilyBloomed ? " The lily has bloomed." : ""}`}
        >
          <PlantGrowth
            leafCount={derived.leafCount}
            lilyBloomed={derived.lilyBloomed}
            starsInCurrentJar={derived.starsInCurrentJar}
          />
        </div>

        <div style={styles.objPair}>
          <button
            style={styles.objBtn}
            onClick={() => setRoute({ page: "bag", id: null })}
            aria-label={`Open the bag. ${derived.bag.length} kept.`}
          >
            <span style={styles.objArtWrap}>
              <BagArt size={104} />
              <span style={styles.badge} aria-hidden="true">{derived.bag.length}</span>
            </span>
          </button>
          <button
            style={styles.objBtn}
            onClick={() => setRoute({ page: "jar", id: null })}
            aria-label={`Open the jar. ${derived.jar.length} stars.`}
          >
            <span style={styles.objArtWrap}>
              <JarArt size={104} count={Math.min(derived.jar.length, 10)} />
              <span style={styles.badge} aria-hidden="true">{derived.jar.length}</span>
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* --------------------------- action buttons ---------------------------- */
// The single reusable action component. Exactly three options.
function ActionButtons({ onChoose, onCancel }) {
  const items = [
    { key: "CRUMBLED", label: "CRUMBLED", hint: "crumple & keep in the bag" },
    { key: "BIRD", label: "BIRD", hint: "fold a bird & let it go" },
    { key: "STAR", label: "STAR", hint: "fold a star for the jar" },
  ];
  return (
    <div style={styles.actionsWrap} role="group" aria-label="Choose one action">
      {items.map((it) => (
        <button key={it.key} style={styles.actionBtn} onClick={() => onChoose(it.key)} aria-label={`${it.label}: ${it.hint}`}>
          <span aria-hidden="true" style={styles.actionIcon}>
            {it.key === "CRUMBLED" && <CrumpledArt size={40} />}
            {it.key === "BIRD" && <BirdArt size={40} />}
            {it.key === "STAR" && <StarGlyph size={34} />}
          </span>
          <span style={styles.actionLabel}>{it.label}</span>
          <span style={styles.actionHint}>{it.hint}</span>
        </button>
      ))}
      {onCancel && (
        <button style={styles.cancelBtn} onClick={onCancel} aria-label="Keep writing">
          keep writing
        </button>
      )}
    </div>
  );
}

/* --------------------------------- bag --------------------------------- */
/* Shared list for Bag & Jar: date sort, multi-select, single + bulk delete */
function MemoryCollection({ items, renderVisual, onOpen, onDelete, onDeleteMany, emptyText }) {
  const [sortDesc, setSortDesc] = useState(true);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState(() => new Set());

  const sorted = useMemo(() => {
    const arr = [...items].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    return sortDesc ? arr.reverse() : arr;
  }, [items, sortDesc]);

  const toggle = (id) =>
    setSelected((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const exitSelect = () => { setSelecting(false); setSelected(new Set()); };
  const removeSelected = () => {
    if (selected.size) onDeleteMany([...selected]);
    exitSelect();
  };

  return (
    <>
      <div style={styles.collToolbar}>
        <button
          style={{ ...styles.toolBtn, opacity: items.length ? 1 : 0.5 }}
          onClick={() => setSortDesc((s) => !s)}
          disabled={items.length === 0}
          aria-label={`Sort by date, currently ${sortDesc ? "newest first" : "oldest first"}`}
        >
          <ArrowDownUp size={14} /> {sortDesc ? "Newest first" : "Oldest first"}
        </button>
        {items.length > 0 && !selecting && (
          <button style={styles.toolBtn} onClick={() => setSelecting(true)}>Select</button>
        )}
        {selecting && (
          <div style={styles.selBar}>
            <span style={styles.selCount}>{selected.size} selected</span>
            <button
              style={{ ...styles.toolBtnDanger, opacity: selected.size ? 1 : 0.5 }}
              onClick={removeSelected}
              disabled={selected.size === 0}
            >
              <Trash2 size={14} /> Delete
            </button>
            <button style={styles.toolBtn} onClick={exitSelect}>Cancel</button>
          </div>
        )}
      </div>

      {items.length === 0 ? (
        <EmptyNote text={emptyText} />
      ) : (
        <div style={styles.grid}>
          {sorted.map((m) => {
            const isSel = selected.has(m.id);
            return (
              <div key={m.id} style={styles.crumpleCard}>
                <button
                  style={{ ...styles.crumpleOpen, ...(selecting && isSel ? styles.collOpenSel : {}) }}
                  onClick={() => (selecting ? toggle(m.id) : onOpen(m.id))}
                  aria-pressed={selecting ? isSel : undefined}
                  aria-label={
                    selecting
                      ? `${isSel ? "Deselect" : "Select"} memory from ${fmtDate(m.createdAt)}`
                      : `Open memory from ${fmtDate(m.createdAt)}: ${m.text.slice(0, 40)}`
                  }
                >
                  {renderVisual(m)}
                  <span style={styles.cardDate}>{fmtDate(m.createdAt)}</span>
                  <span style={styles.cardPeek}>{m.text.slice(0, 46)}{m.text.length > 46 ? "…" : ""}</span>
                </button>
                {selecting ? (
                  <span style={{ ...styles.selDot, ...(isSel ? styles.selDotOn : {}) }} aria-hidden="true">
                    {isSel ? <Check size={13} /> : null}
                  </span>
                ) : (
                  <button style={styles.cardDelete} onClick={() => onDelete(m.id)} aria-label="Remove this memory">
                    <Trash2 size={15} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

function BagView({ bag, setRoute, onDelete, onDeleteMany }) {
  return (
    <div style={styles.pageWrap}>
      <BackBar title="The Bag" subtitle="things you are carrying" onBack={() => setRoute({ page: "home", id: null })} />
      <MemoryCollection
        items={bag}
        renderVisual={() => <CrumpledArt size={72} />}
        onOpen={(id) => setRoute({ page: "memory", id })}
        onDelete={onDelete}
        onDeleteMany={onDeleteMany}
        emptyText="The bag is empty. Anything you crumple will rest here."
      />
    </div>
  );
}

/* --------------------------------- jar --------------------------------- */
function JarView({ derived, setRoute, onDelete, onDeleteMany }) {
  const { jar, starCount, completedJars, starsInCurrentJar, leafCount, lilyBloomed } = derived;
  const towardLily = Math.min(100, (starCount / 200) * 100);
  return (
    <div style={styles.pageWrap}>
      <BackBar title="The Jar" subtitle="good things, folded into stars" onBack={() => setRoute({ page: "home", id: null })} />

      <div style={styles.jarTop}>
        <div style={styles.jarBig}>
          <JarArt size={150} count={starsInCurrentJar} />
          <div style={styles.jarProgressText} aria-hidden="true">
            {starsInCurrentJar} / 10 in this jar
          </div>
        </div>
        <div style={styles.jarStats}>
          <Stat label="Stars kept" value={starCount} />
          <Stat label="Completed jars" value={completedJars} />
          <Stat label="Leaves on the plant" value={leafCount} />
          <div style={styles.progressBlock}>
            <div style={styles.progressLabel}>
              This jar: {starsInCurrentJar} / 10
            </div>
            <Bar pct={(starsInCurrentJar / 10) * 100} />
          </div>
          <div style={styles.progressBlock}>
            <div style={styles.progressLabel}>
              Toward the lily: {starCount} / 200 {lilyBloomed ? "- bloomed 🌸" : ""}
            </div>
            <Bar pct={towardLily} bloom={lilyBloomed} />
          </div>
        </div>
      </div>

      <MemoryCollection
        items={jar}
        renderVisual={() => <StarGlyph size={44} />}
        onOpen={(id) => setRoute({ page: "memory", id })}
        onDelete={onDelete}
        onDeleteMany={onDeleteMany}
        emptyText="No stars yet. Choose STAR on something good and it will be kept here."
      />
    </div>
  );
}

/* ------------------------------- memory -------------------------------- */
function MemoryView({ mem, onChange, onDelete, setRoute }) {
  const backTo = mem.state === STATE.JAR ? "jar" : mem.state === STATE.BAG ? "bag" : "home";
  return (
    <div style={styles.pageWrap}>
      <BackBar
        title={fmtDate(mem.createdAt)}
        subtitle={mem.state === STATE.JAR ? "kept in the jar" : mem.state === STATE.BAG ? "carried in the bag" : "released"}
        onBack={() => setRoute({ page: backTo, id: null })}
      />
      <div style={styles.memoryStage}>
        <div style={styles.memoryVisual} aria-hidden="true">
          {mem.state === STATE.JAR ? <StarGlyph size={72} /> : <CrumpledArt size={96} />}
        </div>
        <div style={styles.memoryPaper}>
          <p style={styles.memoryText}>{mem.text}</p>
        </div>
        <p style={styles.memoryHint}>Revisit it, or choose again what to do with it.</p>
        <ActionButtons onChoose={(a) => onChange(mem, a)} />
        <button style={styles.deleteLink} onClick={() => onDelete(mem.id)}>
          <Trash2 size={14} /> remove entirely
        </button>
      </div>
    </div>
  );
}

/* ------------------------- transform overlay --------------------------- */
function TransformOverlay({ overlay }) {
  const cls =
    overlay.reduced
      ? "carry-anim-fast"
      : overlay.action === "CRUMBLED"
      ? "carry-anim-crumple"
      : overlay.action === "BIRD"
      ? "carry-anim-bird"
      : "carry-anim-star";
  return (
    <div style={styles.overlay} role="status" aria-label="Transforming">
      <div className={cls} style={styles.overlayPiece}>
        {overlay.action === "CRUMBLED" && <CrumpledArt size={120} />}
        {overlay.action === "BIRD" && <BirdArt size={120} />}
        {overlay.action === "STAR" && <StarGlyph size={110} />}
      </div>
    </div>
  );
}

/* ------------------------------ small bits ----------------------------- */
function BackBar({ title, subtitle, onBack }) {
  return (
    <div style={styles.backBar}>
      <button style={styles.backBtn} onClick={onBack} aria-label="Go back">
        <ArrowLeft size={18} />
      </button>
      <div>
        <div style={styles.pageTitle}>{title}</div>
        <div style={styles.pageSub}>{subtitle}</div>
      </div>
    </div>
  );
}
function EmptyNote({ text }) {
  return <p style={styles.emptyNote}>{text}</p>;
}
function Stat({ label, value }) {
  return (
    <div style={styles.stat}>
      <div style={styles.statValue}>{value}</div>
      <div style={styles.statLabel}>{label}</div>
    </div>
  );
}
function Bar({ pct, bloom }) {
  return (
    <div style={styles.bar}>
      <div style={{ ...styles.barFill, width: `${pct}%`, background: bloom ? "#e79ab5" : "#9bab6b" }} />
    </div>
  );
}

function DevPanel({ show, setShow, derived, seedStars, clearAll }) {
  return (
    <div style={styles.devWrap}>
      <button style={styles.devToggle} onClick={() => setShow((s) => !s)}>
        {show ? "hide testing tools" : "testing tools"}
      </button>
      {show && (
        <div style={styles.devBody}>
          <div style={styles.devNote}>
            Dev only - seeds real STAR memories so you can verify thresholds. Remove before shipping.
          </div>
          <div style={styles.devRow}>
            <button style={styles.devBtn} onClick={() => seedStars(10)}>→ 10 stars (1 leaf)</button>
            <button style={styles.devBtn} onClick={() => seedStars(20)}>→ 20 stars (2 leaves)</button>
            <button style={styles.devBtn} onClick={() => seedStars(200)}>→ 200 (lily)</button>
            <button style={styles.devBtn} onClick={clearAll}>clear all</button>
          </div>
          <div style={styles.devNote}>
            stars {derived.starCount} · jars {derived.completedJars} · leaves {derived.leafCount} · lily {String(derived.lilyBloomed)}
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------ styles --------------------------------- */
function StyleTag() {
  return (
    <style>{`
      @import url('https://fonts.googleapis.com/css2?family=Patrick+Hand&display=swap');
      @keyframes carryPaperIn { from { opacity:0; transform: translateY(10px) rotate(-.4deg);} to {opacity:1; transform: translateY(0) rotate(-.4deg);} }
      .carry-paper-in { animation: carryPaperIn .6s ease-out both; }
      @keyframes carryCrumple {
        0% { transform: scale(1) rotate(0); opacity:1; }
        35% { transform: scale(.72) rotate(-8deg); }
        70% { transform: scale(.5) translate(-8vw, 18vh) rotate(-20deg); opacity:1; }
        100% { transform: scale(.28) translate(-16vw, 34vh) rotate(-30deg); opacity:0; }
      }
      .carry-anim-crumple { animation: carryCrumple 1.5s cubic-bezier(.4,0,.2,1) both; }
      @keyframes carryBird {
        0% { transform: translateY(0) rotate(0); opacity:1; }
        30% { transform: translateY(-6vh) rotate(-6deg); }
        100% { transform: translate(40vw, -60vh) rotate(18deg) scale(.4); opacity:0; }
      }
      .carry-anim-bird { animation: carryBird 1.5s cubic-bezier(.3,.1,.2,1) both; }
      @keyframes carryStar {
        0% { transform: scale(1) rotate(0); opacity:1; }
        40% { transform: scale(1.05) translateY(-4vh) rotate(40deg); }
        100% { transform: scale(.3) translate(14vw, 34vh) rotate(120deg); opacity:0; }
      }
      .carry-anim-star { animation: carryStar 1.5s cubic-bezier(.4,0,.2,1) both; }
      @keyframes carryFast { from {opacity:1;} to {opacity:0;} }
      .carry-anim-fast { animation: carryFast .26s ease both; }
      @keyframes carryBloom { from { transform: scale(.2); opacity:0;} to {transform: scale(1); opacity:1;} }
      .carry-bloom { animation: carryBloom 1.4s ease-out both; transform-origin:center; }
      @keyframes carryPulse { 0%,100%{opacity:.3; r:2.6;} 50%{opacity:.75; r:3.6;} }
      .carry-pulse { animation: carryPulse 2.4s ease-in-out infinite; }
      @keyframes carrySettle { from { transform: translateY(-8px); opacity:0;} to {transform:translateY(0); opacity:1;} }
      .carry-settle { animation: carrySettle .5s ease-out both; }
      textarea::placeholder { color:#b3a488; }
      button { font-family: inherit; cursor:pointer; }
      input[type="date"] { color:#6b5942; }
      input[type="date"]::-webkit-calendar-picker-indicator { opacity:.5; cursor:pointer; filter: sepia(0.5) saturate(0.7); }
      input[type="date"]::-webkit-inner-spin-button { display:none; }
      .carry-no-motion *, .carry-no-motion *::before, .carry-no-motion *::after { animation: none !important; transition: none !important; }
      @media (prefers-reduced-motion: reduce) {
        .carry-paper-in, .carry-bloom, .carry-pulse, .carry-settle { animation: none !important; }
      }
    `}</style>
  );
}

const font = "'Iowan Old Style','Palatino Linotype',Palatino,'Book Antiqua',Georgia,serif";
const sans = "'Segoe UI',system-ui,-apple-system,sans-serif";
const handFont = "'Patrick Hand','Bradley Hand','Segoe Print','Comic Sans MS',cursive";

const styles = {
  root: {
    minHeight: "100vh",
    fontFamily: sans,
    color: PALETTE.ink,
    background:
      "radial-gradient(120% 120% at 50% -10%, #fbf3e1 0%, #f1e6cf 55%, #e7d9bd 100%)",
    display: "flex",
    flexDirection: "column",
  },
  boot: {
    minHeight: "100vh",
    display: "grid",
    placeItems: "center",
    fontFamily: sans,
    background: "#f3e9d5",
  },
  srOnly: { position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" },
  topRight: {
    position: "absolute",
    top: 32,
    right: 22,
    display: "flex",
    gap: 8,
    zIndex: 20,
  },
  roomTop: { display: "flex", alignItems: "center", justifyContent: "flex-start", marginBottom: -6 },
  badgeHolder: { lineHeight: 0 },
  logoImg: { width: 90, height: 90, display: "block", objectFit: "cover", borderRadius: "50%" },

  /* profile / your space */
  profWrap: { maxWidth: 620, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 },
  profSection: {
    background: "#fbf6ec",
    border: "1px solid #e9dfc8",
    borderRadius: 12,
    padding: "18px 20px",
    boxShadow: "0 10px 26px -22px rgba(74,63,53,.6)",
  },
  profHeading: {
    fontFamily: font,
    fontStyle: "italic",
    fontSize: 18,
    fontWeight: 500,
    color: PALETTE.ink,
    margin: "0 0 12px",
  },
  profPersonal: { display: "flex", gap: 16, alignItems: "flex-start" },
  avatar: {
    width: 56,
    height: 56,
    borderRadius: "50%",
    background: "#efe3c9",
    border: "1px solid #ddceb0",
    display: "grid",
    placeItems: "center",
    color: "#8a6a4b",
    fontFamily: font,
    fontSize: 24,
    flex: "0 0 auto",
  },
  fieldLabel: { display: "block", fontSize: 12, color: PALETTE.inkSoft, fontFamily: font, fontStyle: "italic", marginBottom: 3 },
  nameInput: {
    width: "100%",
    border: "none",
    borderBottom: "1px solid rgba(120,95,60,0.35)",
    background: "transparent",
    fontFamily: font,
    fontSize: 16,
    color: PALETTE.ink,
    padding: "2px 0 4px",
    outline: "none",
  },
  emailRow: { display: "flex", alignItems: "baseline", gap: 8, marginTop: 12 },
  emailVal: { fontSize: 14, color: PALETTE.inkSoft, fontFamily: font },
  profNote: { fontSize: 12.5, color: PALETTE.inkSoft, margin: "12px 0 0", lineHeight: 1.5 },
  profSub: { fontSize: 14, color: PALETTE.ink, margin: "0 0 12px", fontFamily: font },

  toggleRow: { display: "flex", alignItems: "center", gap: 14 },
  toggleLabel: { fontSize: 15, color: PALETTE.ink, fontFamily: font },
  toggleDesc: { fontSize: 12.5, color: PALETTE.inkSoft, marginTop: 2, lineHeight: 1.4 },
  switch: {
    width: 46,
    height: 26,
    borderRadius: 999,
    border: "1px solid #d8c9a8",
    background: "#e9dfc8",
    padding: 0,
    position: "relative",
    flex: "0 0 auto",
    transition: "background .2s ease",
  },
  switchOn: { background: "#9bab6b", border: "1px solid #869457" },
  knob: {
    position: "absolute",
    top: 2,
    left: 2,
    width: 20,
    height: 20,
    borderRadius: "50%",
    background: "#fbf6ec",
    boxShadow: "0 1px 3px rgba(74,63,53,.4)",
    transition: "left .2s ease",
  },
  knobOn: { left: 22 },

  exportRow: { display: "flex", gap: 10, flexWrap: "wrap" },
  softBtn: {
    border: "1px solid #d8c9a8",
    background: "#fdfaf2",
    color: PALETTE.ink,
    fontFamily: font,
    fontSize: 14,
    padding: "9px 16px",
    borderRadius: 999,
    boxShadow: "0 6px 16px -12px rgba(74,63,53,.5)",
  },
  dangerZone: { marginTop: 18, paddingTop: 16, borderTop: "1px solid #ece2cd" },
  dangerBtn: {
    border: "1px solid #d9b3a3",
    background: "transparent",
    color: "#a8624a",
    fontFamily: font,
    fontSize: 14,
    padding: "9px 16px",
    borderRadius: 999,
  },
  dangerBtnSolid: {
    border: "1px solid #9c5540",
    background: "#b26a52",
    color: "#fbf1ea",
    fontFamily: font,
    fontSize: 14,
    padding: "9px 16px",
    borderRadius: 999,
  },
  confirmBox: { background: "#f7ece4", border: "1px solid #e6cdbf", borderRadius: 10, padding: "14px 16px" },
  confirmText: { margin: "0 0 12px", fontSize: 14, color: "#6e4c3e", fontFamily: font, lineHeight: 1.5 },
  confirmRow: { display: "flex", gap: 10, flexWrap: "wrap" },
  journeyGrid: { display: "flex", justifyContent: "space-around", gap: 10, marginTop: 14 },
  avatarWrap: { position: "relative", flex: "0 0 auto" },
  avatarCamera: {
    position: "absolute",
    bottom: -2,
    right: -2,
    width: 24,
    height: 24,
    borderRadius: "50%",
    background: "#fbf6ec",
    border: "1px solid #d8c9a8",
    display: "grid",
    placeItems: "center",
    color: "#8a6a4b",
    boxShadow: "0 2px 6px -2px rgba(74,63,53,.5)",
    padding: 0,
  },
  photoControls: { display: "flex", gap: 14, marginTop: 12 },
  linkBtnSmall: {
    border: "none",
    background: "transparent",
    color: "#8a6a4b",
    fontFamily: font,
    fontSize: 13,
    textDecoration: "underline",
    padding: 0,
  },
  journeyStat: { display: "flex", flexDirection: "column", alignItems: "center", gap: 2, flex: 1 },
  journeyIcon: { height: 54, display: "grid", placeItems: "center" },
  journeyCount: { fontFamily: font, fontSize: 22, color: PALETTE.ink, lineHeight: 1, marginTop: 4 },
  journeyLabel: { fontSize: 12, color: PALETTE.inkSoft, fontFamily: font, fontStyle: "italic" },
  gardenRow: { display: "flex", gap: 16, alignItems: "center" },
  gardenPlant: { width: 84, height: 124, flex: "0 0 auto" },
  gardenText: { flex: 1, fontFamily: font, fontSize: 15, color: PALETTE.inkSoft, lineHeight: 1.5, margin: 0 },
  prefRow: { display: "flex", alignItems: "center", gap: 12 },
  prefIcon: { color: PALETTE.inkSoft, display: "grid", placeItems: "center", flex: "0 0 auto" },
  privacyRow: { display: "flex", alignItems: "center", gap: 8, color: PALETTE.inkSoft, fontFamily: font, fontSize: 14, marginBottom: 12 },
  profFooter: { textAlign: "center", padding: "16px 10px 6px", display: "flex", flexDirection: "column", gap: 6 },
  footerBrand: { fontFamily: font, fontStyle: "italic", fontSize: 18, color: "#8a6a4b" },
  footerQuote: { fontFamily: font, fontStyle: "italic", fontSize: 14, color: PALETTE.inkSoft, lineHeight: 1.5 },
  footerVersion: { fontSize: 11.5, color: PALETTE.inkSoft, letterSpacing: "0.5px" },

  profName: { fontFamily: font, fontSize: 18, color: PALETTE.ink, lineHeight: 1.2 },
  profEmail: { fontSize: 13.5, color: PALETTE.inkSoft, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis" },
  avatarImg: { width: "100%", height: "100%", objectFit: "cover", borderRadius: "50%" },
  signedName: { fontFamily: font, fontSize: 17, color: PALETTE.ink },
  signedEmail: { fontSize: 13.5, color: PALETTE.inkSoft, marginTop: 2 },
  providerTag: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: PALETTE.inkSoft, marginTop: 8 },
  authRow: { display: "flex", gap: 10, flexWrap: "wrap", marginTop: 14 },
  googleBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 10,
    border: "1px solid #d8c9a8",
    background: "#fdfaf2",
    color: PALETTE.ink,
    fontFamily: font,
    fontSize: 15,
    padding: "10px 18px",
    borderRadius: 999,
    marginTop: 4,
    boxShadow: "0 6px 16px -12px rgba(74,63,53,.5)",
  },
  modalScrim: {
    position: "fixed",
    inset: 0,
    background: "rgba(74,63,53,0.34)",
    display: "grid",
    placeItems: "center",
    padding: 20,
    zIndex: 60,
  },
  modalCard: {
    width: "100%",
    maxWidth: 400,
    background: PALETTE.cream,
    border: "1px solid #e6dcc5",
    borderRadius: 14,
    padding: "22px 22px 20px",
    boxShadow: "0 30px 60px -30px rgba(74,63,53,.7)",
  },
  modalTitle: { fontFamily: font, fontStyle: "italic", fontSize: 20, color: PALETTE.ink, margin: "0 0 8px" },
  modalText: { fontSize: 14.5, color: PALETTE.inkSoft, lineHeight: 1.55, margin: "0 0 18px", fontFamily: font },
  modalRow: { display: "flex", gap: 10, justifyContent: "flex-end", flexWrap: "wrap" },
  primaryBtn: {
    border: "1px solid #8f5f3d",
    background: "radial-gradient(circle at 38% 30%, #c9925f, #a96f49 72%)",
    color: "#fbf1dc",
    fontFamily: font,
    fontSize: 14,
    padding: "9px 18px",
    borderRadius: 999,
    boxShadow: "0 8px 18px -10px rgba(74,63,53,.6)",
  },
  header: {
    display: "flex",
    alignItems: "center",
    gap: 12,
    padding: "12px 16px",
    borderBottom: `1px solid ${PALETTE.line}`,
    background: "rgba(251,246,236,0.7)",
    backdropFilter: "blur(6px)",
    position: "sticky",
    top: 0,
    zIndex: 5,
    flexWrap: "wrap",
  },
  brandBadge: {
    marginRight: "auto",
    border: "1.5px solid #d8c9a8",
    background: "#fbf6ec",
    color: PALETTE.ink,
    fontFamily: font,
    fontStyle: "italic",
    fontSize: 15,
    lineHeight: 1.05,
    borderRadius: 999,
    width: 62,
    height: 62,
    display: "grid",
    placeItems: "center",
    textAlign: "center",
    padding: 4,
    boxShadow: "0 6px 16px -12px rgba(74,63,53,.5)",
  },
  nav: { display: "flex", gap: 6, flexWrap: "wrap" },
  navTab: {
    border: "none",
    background: "transparent",
    padding: "6px 12px",
    borderRadius: 999,
    color: PALETTE.inkSoft,
    fontSize: 14,
  },
  navTabActive: { background: "#efe3c9", color: PALETTE.ink },
  count: { fontSize: 12, opacity: 0.7 },
  soundBtn: {
    border: `1px solid ${PALETTE.line}`,
    background: "#fbf6ec",
    borderRadius: 999,
    width: 38,
    height: 38,
    display: "grid",
    placeItems: "center",
    color: PALETTE.inkSoft,
  },
  main: { flex: 1, width: "100%", maxWidth: 1040, margin: "0 auto", padding: "18px 16px 90px", position: "relative" },

  /* home - framed like a little room */
  room: {
    border: "1px solid #ddceb0",
    borderRadius: 16,
    padding: "22px 20px 20px",
    background:
      "linear-gradient(180deg, rgba(255,252,244,.5), rgba(247,238,220,.35))",
    boxShadow: "inset 0 1px 0 rgba(255,255,255,.6), 0 20px 50px -40px rgba(74,63,53,.6)",
    display: "flex",
    flexDirection: "column",
    gap: 18,
    minHeight: 460,
  },
  question: {
    fontFamily: font,
    fontStyle: "italic",
    fontSize: 24,
    fontWeight: 500,
    margin: 0,
    textAlign: "center",
    color: PALETTE.ink,
  },
  paperStage: { display: "flex", justifyContent: "center" },
  paperWrap: {
    width: "100%",
    maxWidth: 480,
    transform: "rotate(-.5deg)",
    filter:
      "drop-shadow(0 20px 26px rgba(74,63,53,.24)) drop-shadow(0 3px 5px rgba(74,63,53,.16))",
  },
  paper: {
    position: "relative",
    width: "100%",
    padding: "28px 26px 16px",
    borderRadius: 4,
    clipPath: PAPER_CLIP,
    overflow: "hidden",
    // aged, mottled paper: warm base + uneven stain tints
    backgroundColor: "#efe4cb",
    backgroundImage: [
      "radial-gradient(ellipse at 16% 12%, rgba(193,166,116,0.22), transparent 42%)",
      "radial-gradient(ellipse at 86% 24%, rgba(174,144,96,0.18), transparent 40%)",
      "radial-gradient(ellipse at 70% 84%, rgba(148,118,78,0.16), transparent 46%)",
      "radial-gradient(ellipse at 8% 88%, rgba(198,172,126,0.18), transparent 44%)",
      "radial-gradient(ellipse at 50% 46%, rgba(120,90,55,0.05), transparent 72%)",
    ].join(","),
    boxShadow: "inset 0 0 46px rgba(140,110,70,0.16)",
  },
  paperGrain: {
    position: "absolute",
    inset: 0,
    backgroundImage: PAPER_GRAIN,
    backgroundSize: "200px 200px",
    opacity: 0.09,
    mixBlendMode: "multiply",
    pointerEvents: "none",
    zIndex: 0,
  },
  paperInner: { position: "relative", zIndex: 1 },
  textarea: {
    width: "100%",
    minHeight: 128,
    resize: "vertical",
    border: "none",
    outline: "none",
    fontFamily: handFont,
    fontSize: 20,
    lineHeight: "32px",
    color: PALETTE.ink,
    paddingTop: 3,
    paddingBottom: 0,
    paddingLeft: 0,
    paddingRight: 0,
    // ruled lines bound to the text itself so glyph baselines sit on each rule
    backgroundColor: "transparent",
    backgroundImage:
      "repeating-linear-gradient(to bottom, transparent 0, transparent 31px, rgba(150,120,80,0.28) 31px, rgba(150,120,80,0.28) 32px)",
    backgroundAttachment: "local",
    backgroundPosition: "0 0",
  },
  paperFooter: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    marginTop: 8,
    borderTop: "1px solid #eee3cc",
    paddingTop: 10,
  },
  dateWrap: { display: "inline-flex", alignItems: "center", gap: 8 },
  dateLabel: { fontSize: 13, color: "#8a6a4b", fontFamily: font, fontStyle: "italic" },
  dateInput: {
    border: "none",
    borderBottom: "1px solid rgba(120,95,60,0.45)",
    background: "transparent",
    borderRadius: 0,
    padding: "2px 2px 3px",
    fontFamily: font,
    fontStyle: "italic",
    fontSize: 13.5,
    color: "#6b5942",
    colorScheme: "light",
  },
  submitRound: {
    border: "1px solid #8f5f3d",
    background: "radial-gradient(circle at 38% 30%, #c9925f, #a96f49 72%)",
    color: "#fbf1dc",
    width: 46,
    height: 46,
    borderRadius: 999,
    display: "grid",
    placeItems: "center",
    boxShadow:
      "inset 0 0 0 2px rgba(255,244,224,0.25), inset 0 2px 3px rgba(255,240,214,0.4), 0 6px 14px -6px rgba(74,63,53,.6)",
    flex: "0 0 auto",
  },
  shelf: {
    marginTop: "auto",
    display: "flex",
    alignItems: "flex-end",
    justifyContent: "space-between",
    gap: 16,
    flexWrap: "wrap",
  },
  plantBtn: {
    border: "none",
    background: "transparent",
    width: 132,
    height: 210,
    display: "flex",
    alignItems: "flex-end",
    justifyContent: "center",
    flex: "0 0 auto",
  },
  objPair: { display: "flex", gap: 18, alignItems: "flex-end", flex: "0 0 auto" },
  objBtn: {
    border: "none",
    background: "transparent",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 6,
  },
  objArtWrap: { position: "relative", display: "inline-block", lineHeight: 0 },
  badge: {
    position: "absolute",
    top: -4,
    right: -8,
    minWidth: 24,
    height: 24,
    padding: "0 7px",
    borderRadius: 999,
    background: "#bd7853",
    color: "#fff",
    fontFamily: sans,
    fontSize: 12.5,
    fontWeight: 600,
    display: "grid",
    placeItems: "center",
    boxShadow: "0 4px 10px -4px rgba(74,63,53,.6)",
    border: "2px solid #f2e8d2",
  },
  objName: { fontFamily: font, fontStyle: "italic", fontSize: 15, color: "#8a6a4b" },
  objLabel: { fontSize: 13, color: PALETTE.inkSoft },

  /* actions */
  actionsWrap: { display: "flex", gap: 10, marginTop: 8, flexWrap: "wrap" },
  actionBtn: {
    flex: "1 1 120px",
    minWidth: 110,
    border: "1px solid #e6dcc5",
    background: "#fdfaf2",
    borderRadius: 12,
    padding: "12px 10px",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 4,
    boxShadow: "0 6px 16px -12px rgba(74,63,53,.5)",
  },
  actionIcon: { height: 44, display: "grid", placeItems: "center" },
  actionLabel: { fontSize: 13, letterSpacing: "1px", fontWeight: 600, color: PALETTE.ink },
  actionHint: { fontSize: 11, color: PALETTE.inkSoft, textAlign: "center" },
  cancelBtn: {
    flexBasis: "100%",
    border: "none",
    background: "transparent",
    color: PALETTE.inkSoft,
    fontSize: 13,
    padding: "6px 0 0",
    textDecoration: "underline",
  },

  /* pages */
  pageWrap: { maxWidth: 860, margin: "0 auto" },
  backBar: { display: "flex", alignItems: "center", gap: 12, marginBottom: 16 },
  backBtn: {
    border: `1px solid ${PALETTE.line}`,
    background: "#fbf6ec",
    borderRadius: 999,
    width: 40,
    height: 40,
    display: "grid",
    placeItems: "center",
    color: PALETTE.ink,
  },
  pageTitle: { fontFamily: font, fontSize: 22, color: PALETTE.ink },
  pageSub: { fontSize: 13, color: PALETTE.inkSoft },
  grid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))",
    gap: 14,
  },
  crumpleCard: { position: "relative" },
  collToolbar: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 },
  toolBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    border: "1px solid #ddceb0",
    background: "#fbf6ec",
    color: PALETTE.inkSoft,
    fontFamily: font,
    fontSize: 13,
    padding: "6px 12px",
    borderRadius: 999,
  },
  toolBtnDanger: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    border: "1px solid #d9b3a3",
    background: "#f7ece4",
    color: "#a8624a",
    fontFamily: font,
    fontSize: 13,
    padding: "6px 12px",
    borderRadius: 999,
  },
  selBar: { display: "inline-flex", alignItems: "center", gap: 10, flexWrap: "wrap" },
  selCount: { fontFamily: font, fontSize: 13, color: PALETTE.ink },
  collOpenSel: { border: "1.5px solid #9bab6b", background: "#f2f0e2" },
  selDot: {
    position: "absolute",
    top: 8,
    right: 8,
    width: 22,
    height: 22,
    borderRadius: "50%",
    border: "1.5px solid #b9ab84",
    background: "rgba(255,255,255,.85)",
    display: "grid",
    placeItems: "center",
    color: "#5a6a3a",
  },
  selDotOn: { background: "#9bab6b", border: "1.5px solid #869457", color: "#fff" },
  crumpleOpen: {
    width: "100%",
    border: "1px solid #ece2cd",
    background: "#fbf6ec",
    borderRadius: 12,
    padding: "14px 10px",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 6,
    boxShadow: "0 8px 20px -16px rgba(74,63,53,.6)",
  },
  starCard: {
    border: "1px solid #ece2cd",
    background: "#fbf6ec",
    borderRadius: 12,
    padding: "14px 10px",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 6,
    boxShadow: "0 8px 20px -16px rgba(74,63,53,.6)",
  },
  cardDate: { fontSize: 12, color: PALETTE.inkSoft },
  cardPeek: { fontSize: 12.5, color: PALETTE.ink, textAlign: "center", lineHeight: 1.35 },
  cardDelete: {
    position: "absolute",
    top: 6,
    right: 6,
    border: "none",
    background: "rgba(255,255,255,.75)",
    borderRadius: 999,
    width: 26,
    height: 26,
    display: "grid",
    placeItems: "center",
    color: "#a86a55",
  },

  /* jar */
  jarTop: { display: "flex", gap: 24, flexWrap: "wrap", alignItems: "flex-start", marginBottom: 20 },
  jarBig: { display: "flex", flexDirection: "column", alignItems: "center", gap: 6 },
  jarProgressText: { fontSize: 13, color: PALETTE.inkSoft },
  jarStats: { flex: "1 1 260px", display: "flex", flexWrap: "wrap", gap: 14, alignItems: "flex-start" },
  stat: { minWidth: 90 },
  statValue: { fontFamily: font, fontSize: 28, color: PALETTE.ink, lineHeight: 1 },
  statLabel: { fontSize: 12, color: PALETTE.inkSoft, marginTop: 2 },
  progressBlock: { flexBasis: "100%" },
  progressLabel: { fontSize: 12.5, color: PALETTE.inkSoft, marginBottom: 4 },
  bar: { height: 8, borderRadius: 999, background: "#e9dfc8", overflow: "hidden" },
  barFill: { height: "100%", borderRadius: 999, transition: "width .6s ease" },
  miniPlant: { width: 120, height: 180, flex: "0 0 auto" },

  /* memory */
  memoryStage: { maxWidth: 520, margin: "0 auto", display: "flex", flexDirection: "column", alignItems: "center", gap: 14 },
  memoryVisual: { height: 100, display: "grid", placeItems: "center" },
  memoryPaper: {
    width: "100%",
    background: PALETTE.cream,
    borderRadius: 6,
    padding: "16px 22px",
    boxShadow: "0 18px 40px -24px rgba(74,63,53,.5)",
    border: "1px solid #efe6d1",
  },
  memoryText: {
    fontFamily: handFont,
    fontSize: 20,
    lineHeight: "32px",
    margin: 0,
    paddingTop: 3,
    whiteSpace: "pre-wrap",
    backgroundImage:
      "repeating-linear-gradient(to bottom, transparent 0, transparent 31px, #e7dcc3 31px, #e7dcc3 32px)",
  },
  memoryHint: { fontSize: 13, color: PALETTE.inkSoft, margin: 0 },
  deleteLink: {
    border: "none",
    background: "transparent",
    color: "#a86a55",
    fontSize: 13,
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },

  /* overlay */
  overlay: {
    position: "fixed",
    inset: 0,
    display: "grid",
    placeItems: "center",
    background: "rgba(243,233,213,0.45)",
    zIndex: 40,
    pointerEvents: "none",
  },
  overlayPiece: { filter: "drop-shadow(0 10px 24px rgba(74,63,53,.35))" },

  /* empty & misc */
  emptyNote: { color: PALETTE.inkSoft, fontStyle: "italic", textAlign: "center", padding: "30px 10px", fontFamily: font, fontSize: 16 },
  centerNote: { textAlign: "center", padding: 40 },
  linkBtn: { border: "none", background: "transparent", color: "#8a6a45", textDecoration: "underline" },

  /* dev */
  devWrap: { position: "fixed", left: 12, bottom: 12, zIndex: 30, fontSize: 12 },
  devToggle: { border: "1px solid #e0d4ba", background: "rgba(251,246,236,.9)", color: PALETTE.inkSoft, borderRadius: 999, padding: "5px 10px" },
  devBody: { marginTop: 6, background: "#fbf6ec", border: "1px solid #e6dcc5", borderRadius: 10, padding: 10, boxShadow: "0 10px 30px -18px rgba(0,0,0,.4)", maxWidth: 320 },
  devNote: { color: PALETTE.inkSoft, marginBottom: 6, lineHeight: 1.4 },
  devRow: { display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 6 },
  devBtn: { border: "1px solid #e0d4ba", background: "#fff", borderRadius: 8, padding: "5px 8px", fontSize: 12, color: PALETTE.ink },
};
