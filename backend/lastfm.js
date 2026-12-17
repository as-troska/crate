const db = require("./db");
const md5 = require("md5");
const crypto = require("crypto");
require("dotenv").config();

const apiKey = process.env.LASTFMAPIKEY;
const secret = process.env.LASTFMSECRET;
const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

// ── OAuth state tokens ────────────────────────────────────────────────────────
// Short-lived in-memory map: state → { userId, expires }
// Prevents CSRF on the Last.fm callback: instead of exposing the userId in the
// callback URL (which lets anyone overwrite anyone's session key), we issue a
// random one-time token that only the legitimate user's browser holds.
const pendingStates = new Map();
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

// Clean up expired states periodically
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of pendingStates) {
        if (now > v.expires) pendingStates.delete(k);
    }
}, 60_000);

// Authenticated: generate a state token and return the full Last.fm auth URL.
function startAuth(req, res) {
    const state = crypto.randomBytes(24).toString("hex");
    pendingStates.set(state, { userId: req.userId, expires: Date.now() + STATE_TTL_MS });
    const cb = encodeURIComponent(`${BASE_URL}/lastfm/auth?state=${state}`);
    res.json({ authUrl: `http://www.last.fm/api/auth/?api_key=${apiKey}&cb=${cb}` });
}

// OAuth callback — Last.fm redirects here with ?state=<token>&token=<lfm_token>
async function authorize(req, res) {
    const { state, token } = req.query;

    const pending = pendingStates.get(state);
    if (!pending || Date.now() > pending.expires) {
        return res.status(400).send("Invalid or expired state token. Please try connecting again.");
    }
    pendingStates.delete(state); // one-time use

    if (!token) return res.status(400).send("No Last.fm token provided");

    const sigParams = { api_key: apiKey, method: "auth.getSession", token };
    const sigStr = Object.keys(sigParams).sort().map(k => k + sigParams[k]).join("") + secret;
    console.log("[lastfm] token:", token);
    console.log("[lastfm] apiKey length:", apiKey?.length, "secret length:", secret?.length);
    const sigStringNoSecret = Object.keys(sigParams).sort().map(k => k + sigParams[k]).join("");
    console.log("[lastfm] sig string (no secret):", sigStringNoSecret);
    const sig = makeSignature(sigParams);
    console.log("[lastfm] computed api_sig:", sig);
    const url = `http://ws.audioscrobbler.com/2.0/?method=auth.getSession&token=${token}&api_key=${apiKey}&api_sig=${sig}`;

    const result = await fetch(url);
    const text = await result.text();
    console.log("[lastfm] auth.getSession response:", text);

    const key = text.split("<key>")[1]?.split("</key>")[0];
    if (!key) {
        console.error("Last.fm session key error:", text);
        return res.status(400).send("Failed to get Last.fm session key: " + text);
    }

    db.prepare("UPDATE user_credentials SET lastfm_session_key = ? WHERE user_id = ?")
        .run(key, pending.userId);

    res.redirect(FRONTEND_URL + "/");
}

function checkAuthorized(req, res) {
    const creds = db.prepare("SELECT lastfm_session_key FROM user_credentials WHERE user_id = ?").get(req.userId);
    res.json({ authorized: !!creds?.lastfm_session_key });
}

// ── Scrobbling ────────────────────────────────────────────────────────────────
function makeSignature(params) {
    const str = Object.keys(params).sort().map(k => k + params[k]).join("") + secret;
    return md5(str);
}

async function scrobble(req, res) {
    const { tracks } = req.body;
    if (!Array.isArray(tracks) || tracks.length === 0) {
        return res.status(400).json({ error: "tracks must be a non-empty array" });
    }

    const creds = db.prepare("SELECT lastfm_session_key FROM user_credentials WHERE user_id = ?").get(req.userId);
    if (!creds?.lastfm_session_key) return res.status(401).json({ error: "Not authorized with Last.fm" });

    const params = { api_key: apiKey, method: "track.scrobble", sk: creds.lastfm_session_key };
    tracks.forEach((t, i) => {
        params[`artist[${i}]`] = String(t.artist).slice(0, 500);
        params[`track[${i}]`] = String(t.track).slice(0, 500);
        params[`timestamp[${i}]`] = String(t.timestamp);
        if (t.album) params[`album[${i}]`] = String(t.album).slice(0, 500);
        if (t.duration) params[`duration[${i}]`] = String(t.duration);
    });
    params.api_sig = makeSignature(params);

    const body = new URLSearchParams(params);
    const result = await fetch("http://ws.audioscrobbler.com/2.0/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body
    });

    res.json({ ok: true, response: await result.text() });
}

// ── Planned scrobbles ────────────────────────────────────────────────────────
// The client sends a listening session: tracks with the time each started.
// Tracks already played far enough are scrobbled at once; the rest are queued
// and sent by the worker below when due. Last.fm rejects future timestamps,
// so "I'm starting the record now" has to be handled this way.

// Last.fm: a track counts once it has played for half its length or 4 minutes
const dueAt = (t) => t.timestamp + Math.min(Math.ceil((t.duration || 210) / 2), 240);

async function sendScrobbles(userId, tracks) {
    const creds = db.prepare("SELECT lastfm_session_key FROM user_credentials WHERE user_id = ?").get(userId);
    if (!creds?.lastfm_session_key) throw new Error("Not authorized with Last.fm");
    // track.scrobble takes at most 50 per request
    for (let start = 0; start < tracks.length; start += 50) {
        const batch = tracks.slice(start, start + 50);
        const params = { api_key: apiKey, method: "track.scrobble", sk: creds.lastfm_session_key };
        batch.forEach((t, i) => {
            params[`artist[${i}]`] = String(t.artist).slice(0, 500);
            params[`track[${i}]`] = String(t.track).slice(0, 500);
            params[`timestamp[${i}]`] = String(t.timestamp);
            if (t.album) params[`album[${i}]`] = String(t.album).slice(0, 500);
            if (t.duration) params[`duration[${i}]`] = String(t.duration);
        });
        params.api_sig = makeSignature(params);
        const result = await fetch("http://ws.audioscrobbler.com/2.0/", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(params)
        });
        // Last.fm can answer 200 with <lfm status="failed">
        const text = await result.text();
        if (!result.ok || text.includes('status="failed"')) throw new Error(`Last.fm ${result.status}: ${text.slice(0, 300)}`);
    }
}

function cleanTrack(t) {
    return {
        artist: String(t.artist || "").slice(0, 500),
        track: String(t.track || "").slice(0, 500),
        album: t.album ? String(t.album).slice(0, 500) : null,
        duration: Number.isFinite(+t.duration) && +t.duration > 0 ? Math.round(+t.duration) : null,
        timestamp: Math.round(+t.timestamp),
    };
}

async function scrobblePlan(req, res) {
    const { session, tracks } = req.body;
    if (typeof session !== "string" || !session || session.length > 100) {
        return res.status(400).json({ error: "session required" });
    }
    if (!Array.isArray(tracks) || tracks.length === 0 || tracks.length > 200) {
        return res.status(400).json({ error: "tracks must be a non-empty array" });
    }
    const list = tracks.map(cleanTrack).filter(t => t.artist && t.track && Number.isFinite(t.timestamp));
    const now = Math.floor(Date.now() / 1000);
    const ready = list.filter(t => dueAt(t) <= now);
    const later = list.filter(t => dueAt(t) > now);

    try {
        if (ready.length) await sendScrobbles(req.userId, ready);
    } catch (e) {
        return res.status(502).json({ error: e.message });
    }
    const insert = db.prepare(`INSERT INTO scrobble_queue
        (user_id, session, artist, track, album, duration, timestamp, due_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    db.transaction(() => {
        later.forEach(t => insert.run(req.userId, session, t.artist, t.track, t.album, t.duration, t.timestamp, dueAt(t)));
    })();
    res.json({ ok: true, sent: ready.length, queued: later.length });
}

// Cancel what is still queued for a session (stopped, paused, or skipped)
function cancelPlan(req, res) {
    const r = db.prepare("DELETE FROM scrobble_queue WHERE user_id = ? AND session = ?").run(req.userId, String(req.params.session));
    res.json({ ok: true, cancelled: r.changes });
}

let workerBusy = false;
async function runQueue() {
    if (workerBusy) return;
    workerBusy = true;
    try {
        const now = Math.floor(Date.now() / 1000);
        const due = db.prepare("SELECT * FROM scrobble_queue WHERE due_at <= ? ORDER BY timestamp").all(now);
        const byUser = new Map();
        due.forEach(r => { if (!byUser.has(r.user_id)) byUser.set(r.user_id, []); byUser.get(r.user_id).push(r); });
        for (const [userId, rows] of byUser) {
            try {
                await sendScrobbles(userId, rows);
            } catch (e) {
                console.error(`Queued scrobble failed for user ${userId}:`, e.message);
                // Give up on entries older than a day; otherwise retry next round
                const stale = rows.filter(r => now - r.due_at > 86400);
                if (!stale.length) continue;
                rows.length = 0; rows.push(...stale);
            }
            const del = db.prepare("DELETE FROM scrobble_queue WHERE id = ?");
            db.transaction(() => rows.forEach(r => del.run(r.id)))();
        }
    } finally {
        workerBusy = false;
    }
}
setInterval(() => { runQueue().catch(e => console.error("Scrobble queue:", e.message)); }, 15_000);

async function updateNowPlaying(req, res) {
    const { artist, track, album, duration } = req.body;
    if (!artist || !track) return res.status(400).json({ error: "artist and track required" });

    const creds = db.prepare("SELECT lastfm_session_key FROM user_credentials WHERE user_id = ?").get(req.userId);
    if (!creds?.lastfm_session_key) return res.status(401).json({ error: "Not authorized with Last.fm" });

    const params = {
        api_key: apiKey,
        method: "track.updateNowPlaying",
        artist: String(artist).slice(0, 500),
        track: String(track).slice(0, 500),
        sk: creds.lastfm_session_key
    };
    if (album) params.album = String(album).slice(0, 500);
    if (duration) params.duration = String(duration);
    params.api_sig = makeSignature(params);

    const body = new URLSearchParams(params);
    const result = await fetch("http://ws.audioscrobbler.com/2.0/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body
    });

    res.json({ ok: true, response: await result.text() });
}

exports.startAuth = startAuth;
exports.authorize = authorize;
exports.checkAuthorized = checkAuthorized;
exports.scrobble = scrobble;
exports.updateNowPlaying = updateNowPlaying;
exports.scrobblePlan = scrobblePlan;
exports.cancelPlan = cancelPlan;
