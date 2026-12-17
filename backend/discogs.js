const db = require("./db");
require("dotenv").config();

// Lazy-loaded to avoid circular dependency (cache → discogs → cache)
function getCache() { return require("./cache"); }

const appId = process.env.DISCOGSAPPID;
const appSecret = process.env.DISCOGSAPPSECRET;
const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

function getNonce() {
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let result = "";
    for (let i = 0; i < 32; i++) result += chars[Math.floor(Math.random() * chars.length)];
    return result;
}

function getTimeStamp() {
    return Math.floor(Date.now() / 1000);
}

function makeAuthString(oauthToken, oauthSecret) {
    return `OAuth oauth_consumer_key="${appId}", oauth_nonce="${getNonce()}", oauth_token="${oauthToken}", oauth_signature="${appSecret}&${oauthSecret}", oauth_signature_method="PLAINTEXT", oauth_timestamp="${getTimeStamp()}"`;
}

// ── OAuth flow ────────────────────────────────────────────────────────────────

async function fetchTokens(req, res) {
    const response = await fetch("https://api.discogs.com/oauth/request_token", {
        method: "GET",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Authorization": `OAuth oauth_consumer_key="${appId}", oauth_nonce="${getNonce()}", oauth_signature="${appSecret}&", oauth_signature_method="PLAINTEXT", oauth_timestamp="${getTimeStamp()}", oauth_callback="${BASE_URL}/discogs/authorize"`,
            "User-Agent": "Crate/1.0",
        }
    });
    const text = await response.text();

    const parts = text.split("&");
    const token = parts[0].split("=")[1];
    const secret = parts[1].split("=")[1];

    if (!token || !secret) return res.status(500).json({ error: "Failed to get request token from Discogs" });

    db.prepare(
        "UPDATE user_credentials SET discogs_request_token = ?, discogs_request_token_secret = ?, discogs_request_token_expires = ? WHERE user_id = ?"
    ).run(token, secret, getTimeStamp() + 900, req.userId);

    res.json({ requestToken: token });
}

async function hasTokens(req, res) {
    const creds = db.prepare("SELECT * FROM user_credentials WHERE user_id = ?").get(req.userId);

    if (creds?.discogs_oauth_token) {
        res.json({ status: "authorized" });
    } else if (creds?.discogs_request_token && creds.discogs_request_token_expires > getTimeStamp()) {
        res.json({ status: "pending", requestToken: creds.discogs_request_token });
    } else {
        res.json({ status: "unauthorized" });
    }
}

// OAuth callback — Discogs redirects here after the user authorizes.
// No auth middleware; we identify the user by matching the request token.
async function captureVerifier(req, res) {
    const { oauth_token, oauth_verifier } = req.query;

    const creds = db.prepare(
        "SELECT * FROM user_credentials WHERE discogs_request_token = ?"
    ).get(oauth_token);

    if (!creds) return res.status(400).send("Unknown OAuth token");

    const authString = `OAuth oauth_consumer_key="${appId}", oauth_nonce="${getNonce()}", oauth_token="${oauth_token}", oauth_signature="${appSecret}&${creds.discogs_request_token_secret}", oauth_signature_method="PLAINTEXT", oauth_timestamp="${getTimeStamp()}", oauth_verifier="${oauth_verifier}"`;

    const response = await fetch("https://api.discogs.com/oauth/access_token", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Authorization": authString,
            "User-Agent": "Crate/1.0"
        }
    });
    const text = await response.text();

    const parts = text.split("&");
    const oauthToken = parts[0].split("=")[1];
    const oauthSecret = parts[1].split("=")[1];

    db.prepare(
        "UPDATE user_credentials SET discogs_oauth_token = ?, discogs_oauth_token_secret = ?, discogs_request_token = NULL, discogs_request_token_secret = NULL WHERE user_id = ?"
    ).run(oauthToken, oauthSecret, creds.user_id);

    // Kick off collection sync in the background immediately after OAuth completes
    getCache().syncCollection(creds.user_id).catch(e => console.error("Post-OAuth sync error:", e.message));

    res.redirect(FRONTEND_URL + "/");
}

// ── Internal helpers ──────────────────────────────────────────────────────────

async function getIdentityForUser(userId) {
    const creds = db.prepare("SELECT * FROM user_credentials WHERE user_id = ?").get(userId);
    const response = await fetch("https://api.discogs.com/oauth/identity", {
        headers: {
            "Authorization": makeAuthString(creds.discogs_oauth_token, creds.discogs_oauth_token_secret),
            "User-Agent": "Crate/1.0"
        }
    });
    return await response.json();
}

async function getFoldersFromDiscogs(userId) {
    const identity = await getIdentityForUser(userId);
    const creds = db.prepare("SELECT * FROM user_credentials WHERE user_id = ?").get(userId);
    const response = await fetch(`https://api.discogs.com/users/${identity.username}/collection/folders`, {
        headers: {
            "Authorization": makeAuthString(creds.discogs_oauth_token, creds.discogs_oauth_token_secret),
            "User-Agent": "Crate/1.0"
        }
    });
    const data = await response.json();
    return Array.isArray(data.folders) ? data.folders : [];
}

async function getCollectionFromDiscogs(userId) {
    const identity = await getIdentityForUser(userId);
    const creds = db.prepare("SELECT * FROM user_credentials WHERE user_id = ?").get(userId);
    const auth = makeAuthString(creds.discogs_oauth_token, creds.discogs_oauth_token_secret);

    const releases = [];
    let page = 1;
    let pages = 1;

    do {
        if (page > 1) await new Promise(r => setTimeout(r, 1100)); // respect rate limit between pages
        const url = `https://api.discogs.com/users/${identity.username}/collection/folders/0/releases?per_page=100&page=${page}`;
        const response = await fetch(url, { headers: { "Authorization": auth, "User-Agent": "Crate/1.0" } });
        const data = await response.json();
        pages = data.pagination.pages;
        for (const r of data.releases) releases.push(r);
        page++;
    } while (page <= pages);

    return releases;
}

// ── API handlers ──────────────────────────────────────────────────────────────

async function getCollection(req, res) {
    const rows = db.prepare(`
        SELECT c.instance_id, c.release_id, c.date_added, c.folder_id, c.basic_information, r.data
        FROM collections c
        LEFT JOIN releases r ON c.release_id = r.release_id
        WHERE c.user_id = ?
        ORDER BY c.date_added DESC
    `).all(req.userId);

    const collection = rows.map(row => ({
        instance_id: row.instance_id,
        release_id: row.release_id,
        date_added: row.date_added,
        folder_id: row.folder_id,
        basic_information: row.basic_information ? JSON.parse(row.basic_information) : null,
        release_data: row.data ? JSON.parse(row.data) : null
    }));

    res.json(collection);
}

// Folders other than "All" (id 0), with counts from the locally synced collection.
async function getFolders(req, res) {
    const rows = db.prepare(`
        SELECT f.folder_id, f.name,
               (SELECT COUNT(*) FROM collections c WHERE c.user_id = f.user_id AND c.folder_id = f.folder_id) AS count
        FROM collection_folders f
        WHERE f.user_id = ? AND f.folder_id != 0
        ORDER BY f.name COLLATE NOCASE
    `).all(req.userId);
    res.json(rows.map(r => ({ id: r.folder_id, name: r.name, count: r.count })));
}

async function getTracklist(req, res) {
    const { releaseId } = req.params;

    let row = db.prepare("SELECT data FROM releases WHERE release_id = ?").get(releaseId);

    if (!row) {
        const creds = db.prepare("SELECT * FROM user_credentials WHERE user_id = ?").get(req.userId);
        const response = await fetch(`https://api.discogs.com/releases/${releaseId}`, {
            headers: {
                "Authorization": makeAuthString(creds.discogs_oauth_token, creds.discogs_oauth_token_secret),
                "User-Agent": "Crate/1.0"
            }
        });
        const data = await response.json();
        db.prepare("INSERT OR REPLACE INTO releases (release_id, data, fetched_at) VALUES (?, ?, ?)")
            .run(releaseId, JSON.stringify(data), getTimeStamp());
        row = { data: JSON.stringify(data) };
    }

    const release = JSON.parse(row.data);
    res.json({
        albumTitle: release.title,
        albumArtist: release.artists?.[0]?.name || "",
        tracklist: (release.tracklist || []).filter(t => t.type_ === "track"),
        images: release.images || [],
        year: release.year,
        country: release.country,
        formats: release.formats || [],
        labels: release.labels || [],
        genres: release.genres || [],
        styles: release.styles || [],
        community: release.community,
        notes: release.notes,
        videos: release.videos || [],
        extraartists: release.extraartists || [],
        numForSale: release.num_for_sale ?? 0,
        lowestPrice: release.lowest_price ?? null,
        identifiers: release.identifiers || [],
        masterId: release.master_id || null,
    });
}

// ── Release comments ("reviews") ─────────────────────────────────────────────
// Discogs exposes these at /releases/{id}/reviews (undocumented). Cached for a
// few hours since new comments can appear.

const COMMENT_TTL = 6 * 60 * 60;

function slimComment(r) {
    return {
        id: r.id,
        text: r.review_plaintext || "",
        date: r.date_added,
        user: r.user?.username || "",
        avatar: r.user?.avatar_url || "",
        numReplies: r.num_replies || 0,
    };
}

async function fetchDiscogsCached(path, userId) {
    const cached = db.prepare("SELECT data, fetched_at FROM api_cache WHERE url = ?").get(path);
    if (cached && getTimeStamp() - cached.fetched_at < COMMENT_TTL) return JSON.parse(cached.data);

    const creds = db.prepare("SELECT * FROM user_credentials WHERE user_id = ?").get(userId);
    const headers = { "User-Agent": "Crate/1.0" };
    if (creds?.discogs_oauth_token) {
        headers.Authorization = makeAuthString(creds.discogs_oauth_token, creds.discogs_oauth_token_secret);
    }
    const response = await fetch(`https://api.discogs.com/${path}`, { headers });
    if (!response.ok) {
        if (cached) return JSON.parse(cached.data); // stale is better than nothing
        throw new Error(`Discogs ${response.status}`);
    }
    const data = await response.json();
    db.prepare("INSERT OR REPLACE INTO api_cache (url, data, fetched_at) VALUES (?, ?, ?)")
        .run(path, JSON.stringify(data), getTimeStamp());
    return data;
}

function sendComments(res, data) {
    res.json({
        page: data.pagination?.page || 1,
        pages: data.pagination?.pages || 1,
        total: data.pagination?.items ?? (data.results || []).length,
        comments: (data.results || [])
            .filter(r => r.status === "Accepted" || !r.status)
            .map(slimComment),
    });
}

async function getComments(req, res) {
    const releaseId = parseInt(req.params.releaseId, 10);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    if (!releaseId) return res.status(400).json({ error: "bad release id" });
    try {
        const data = await fetchDiscogsCached(`releases/${releaseId}/reviews?page=${page}&per_page=25`, req.userId);
        sendComments(res, data);
    } catch (e) {
        res.status(502).json({ error: e.message });
    }
}

async function getCommentReplies(req, res) {
    const reviewId = parseInt(req.params.reviewId, 10);
    if (!reviewId) return res.status(400).json({ error: "bad review id" });
    try {
        const data = await fetchDiscogsCached(`reviews/${reviewId}/replies?per_page=50`, req.userId);
        sendComments(res, data);
    } catch (e) {
        res.status(502).json({ error: e.message });
    }
}

async function refreshRelease(req, res) {
    const { releaseId } = req.params;
    const creds = db.prepare("SELECT * FROM user_credentials WHERE user_id = ?").get(req.userId);

    const response = await fetch(`https://api.discogs.com/releases/${releaseId}`, {
        headers: {
            "Authorization": makeAuthString(creds.discogs_oauth_token, creds.discogs_oauth_token_secret),
            "User-Agent": "Crate/1.0"
        }
    });
    const data = await response.json();

    db.prepare("INSERT OR REPLACE INTO releases (release_id, data, fetched_at) VALUES (?, ?, ?)")
        .run(releaseId, JSON.stringify(data), getTimeStamp());
    db.prepare("DELETE FROM api_cache WHERE url LIKE ?").run(`releases/${parseInt(releaseId, 10)}/reviews%`);

    res.json({ ok: true });
}

exports.fetchTokens = fetchTokens;
exports.hasTokens = hasTokens;
exports.captureVerifier = captureVerifier;
exports.getCollection = getCollection;
exports.getTracklist = getTracklist;
exports.getFolders = getFolders;
exports.getFoldersFromDiscogs = getFoldersFromDiscogs;
exports.refreshRelease = refreshRelease;
exports.getComments = getComments;
exports.getCommentReplies = getCommentReplies;
exports.getCollectionFromDiscogs = getCollectionFromDiscogs;
exports.makeAuthString = makeAuthString;
exports.getTimeStamp = getTimeStamp;
