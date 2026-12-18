const express = require("express");
const cors = require("cors");
const path = require("path");
const auth = require("./auth");
const discogs = require("./discogs");
const lastfm = require("./lastfm");
const cache = require("./cache");
const imgcache = require("./imgcache");

const app = express();
const port = 3000;

const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

app.use(cors({ origin: FRONTEND_URL }));
app.use(express.json({ limit: "100kb" }));
app.use((req, res, next) => {
    console.log(`${req.method} ${req.path}`);
    next();
});

// Serve built frontend if public/ exists (production)
const publicDir = path.join(__dirname, "public");
if (require("fs").existsSync(publicDir)) {
    // Hashed assets can be cached for good; index.html must always be revalidated
    // so an open tab never points at assets a newer deploy has replaced.
    app.use(express.static(publicDir, {
        setHeaders(res, file) {
            if (file.endsWith(".html")) res.set("Cache-Control", "no-cache");
            else if (file.includes(`${path.sep}assets${path.sep}`)) res.set("Cache-Control", "public, max-age=31536000, immutable");
        },
    }));
}

// ── Auth ──────────────────────────────────────────────────────────────────────
app.post("/auth/register", auth.register);
app.post("/auth/login", auth.login);
app.post("/auth/logout", auth.logout);
app.get("/auth/me", auth.authMiddleware, auth.me);
app.delete("/auth/account", auth.authMiddleware, auth.deleteAccount);

// ── Discogs ───────────────────────────────────────────────────────────────────
app.get("/discogs/fetchTokens", auth.authMiddleware, discogs.fetchTokens);
app.get("/discogs/hasTokens", auth.authMiddleware, discogs.hasTokens);
app.get("/discogs/authorize", discogs.captureVerifier);   // OAuth callback, no session needed
app.get("/discogs/collection", auth.authMiddleware, discogs.getCollection);
app.get("/discogs/folders", auth.authMiddleware, discogs.getFolders);
app.get("/discogs/tracklist/:releaseId", auth.authMiddleware, discogs.getTracklist);
app.post("/discogs/refreshRelease/:releaseId", auth.authMiddleware, discogs.refreshRelease);
app.get("/discogs/comments/:releaseId", auth.authMiddleware, discogs.getComments);
app.get("/discogs/commentReplies/:reviewId", auth.authMiddleware, discogs.getCommentReplies);

// ── Last.fm ───────────────────────────────────────────────────────────────────
app.get("/lastfm/startAuth", auth.authMiddleware, lastfm.startAuth);
app.get("/lastfm/auth", lastfm.authorize);                // OAuth callback with state token
app.get("/lastfm/checkAuthorized", auth.authMiddleware, lastfm.checkAuthorized);
app.post("/lastfm/scrobble", auth.authMiddleware, lastfm.scrobble);
app.post("/lastfm/nowPlaying", auth.authMiddleware, lastfm.updateNowPlaying);
app.post("/lastfm/scrobblePlan", auth.authMiddleware, lastfm.scrobblePlan);
app.delete("/lastfm/scrobblePlan/:session", auth.authMiddleware, lastfm.cancelPlan);

// ── Image cache ───────────────────────────────────────────────────────────────
app.get("/img", imgcache.serveImage);

// ── Sync ──────────────────────────────────────────────────────────────────────
app.get("/syncStatus", auth.authMiddleware, cache.getSyncStatus);
app.post("/syncCollection", auth.authMiddleware, (req, res) => {
    const force = req.body?.force === true;
    cache.syncCollection(req.userId, { force }).catch(e => console.error("Sync error:", e.message));
    res.json({ ok: true });
});

// SPA fallback — must be after all API routes
if (require("fs").existsSync(publicDir)) {
    app.get("*", (req, res) => {
        res.set("Cache-Control", "no-cache");
        res.sendFile(path.join(publicDir, "index.html"));
    });
}

app.listen(port, async () => {
    console.log("Backend running at: http://localhost:" + port);
    cache.startPriceRefresh();
    await cache.startupSync();
});
