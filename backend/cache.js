const db = require("./db");
const discogs = require("./discogs");
const imgcache = require("./imgcache");

const SYNC_COOLDOWN_S = 5 * 60; // 5 minutes between automatic syncs

const state = {
    running: false,
    total: 0,
    done: 0,
    errors: 0,
    queue: []
};

// Returns true if the user was synced recently and we should skip.
function isOnCooldown(userId) {
    const creds = db.prepare("SELECT last_synced_at FROM user_credentials WHERE user_id = ?").get(userId);
    if (!creds?.last_synced_at) return false;
    return (Math.floor(Date.now() / 1000) - creds.last_synced_at) < SYNC_COOLDOWN_S;
}

async function syncCollection(userId, { force = false } = {}) {
    if (!force && isOnCooldown(userId)) {
        console.log(`Sync skipped for user ${userId} (last sync < 1h ago)`);
        return;
    }

    const releases = await discogs.getCollectionFromDiscogs(userId);

    // Folder names (e.g. "Vinyl", "CD"). Non-fatal if it fails.
    try {
        const folders = await discogs.getFoldersFromDiscogs(userId);
        const replaceFolders = db.transaction((list) => {
            db.prepare("DELETE FROM collection_folders WHERE user_id = ?").run(userId);
            const ins = db.prepare("INSERT INTO collection_folders (user_id, folder_id, name, count) VALUES (?, ?, ?, ?)");
            for (const f of list) ins.run(userId, f.id, f.name, f.count ?? null);
        });
        replaceFolders(folders);
    } catch (e) {
        console.error(`Folder sync failed for user ${userId}:`, e.message);
    }

    const existing = db.prepare("SELECT instance_id FROM collections WHERE user_id = ?").all(userId);
    const existingIds = new Set(existing.map(r => r.instance_id));
    const freshIds = new Set(releases.map(r => r.instance_id));

    const newCoverUrls = [];

    for (const release of releases) {
        if (!existingIds.has(release.instance_id)) {
            const dateAdded = release.date_added
                ? Math.floor(new Date(release.date_added).getTime() / 1000)
                : null;
            db.prepare(
                "INSERT OR REPLACE INTO collections (user_id, instance_id, release_id, date_added, folder_id, basic_information) VALUES (?, ?, ?, ?, ?, ?)"
            ).run(userId, release.instance_id, release.id, dateAdded, release.folder_id ?? null, JSON.stringify(release.basic_information));

            const cover = release.basic_information?.cover_image;
            if (cover) newCoverUrls.push(cover);

            const cached = db.prepare("SELECT release_id FROM releases WHERE release_id = ?").get(release.id);
            const alreadyQueued = state.queue.some(q => q.releaseId === release.id);
            if (!cached && !alreadyQueued) {
                state.queue.push({ releaseId: release.id, userId });
                state.total++;
            }
        }
    }

    // Records can be moved between folders on Discogs; keep folder_id current for existing rows too
    const updateFolder = db.prepare("UPDATE collections SET folder_id = ? WHERE user_id = ? AND instance_id = ?");
    db.transaction(() => {
        for (const release of releases) {
            if (existingIds.has(release.instance_id)) updateFolder.run(release.folder_id ?? null, userId, release.instance_id);
        }
    })();

    for (const { instance_id } of existing) {
        if (!freshIds.has(instance_id)) {
            db.prepare("DELETE FROM collections WHERE user_id = ? AND instance_id = ?").run(userId, instance_id);
        }
    }

    // Record sync time before potentially slow image preloading
    db.prepare("UPDATE user_credentials SET last_synced_at = ? WHERE user_id = ?")
        .run(Math.floor(Date.now() / 1000), userId);

    // Only preload covers for newly added records (not the whole collection every time)
    if (newCoverUrls.length > 0) {
        console.log(`Preloading ${newCoverUrls.length} new cover images...`);
        imgcache.preload(newCoverUrls).catch(() => {});
    }

    if (!state.running && state.queue.length > 0) {
        state.running = true;
        processQueue();
    }
}

async function processQueue() {
    if (state.queue.length === 0) {
        state.running = false;
        return;
    }

    const { releaseId, userId } = state.queue.shift();

    try {
        const creds = db.prepare(
            "SELECT discogs_oauth_token, discogs_oauth_token_secret FROM user_credentials WHERE user_id = ?"
        ).get(userId);

        if (creds?.discogs_oauth_token) {
            const auth = discogs.makeAuthString(creds.discogs_oauth_token, creds.discogs_oauth_token_secret);
            const response = await fetch(`https://api.discogs.com/releases/${releaseId}`, {
                headers: { "Authorization": auth, "User-Agent": "Crate/1.0" }
            });
            const data = await response.json();
            db.prepare("INSERT OR REPLACE INTO releases (release_id, data, fetched_at) VALUES (?, ?, ?)")
                .run(releaseId, JSON.stringify(data), discogs.getTimeStamp());
        }
        state.done++;
    } catch (e) {
        console.error(`Error fetching release ${releaseId}:`, e.message);
        state.errors++;
    }

    setTimeout(processQueue, 1100); // 1 req/sec — within Discogs' 60/min limit
}

function getSyncStatus(req, res) {
    const creds = db.prepare("SELECT last_synced_at FROM user_credentials WHERE user_id = ?").get(req.userId);
    res.json({
        total: state.total,
        done: state.done,
        errors: state.errors,
        running: state.running,
        queued: state.queue.length,
        lastSyncedAt: creds?.last_synced_at || null
    });
}

async function startupSync() {
    const users = db.prepare(
        "SELECT user_id FROM user_credentials WHERE discogs_oauth_token IS NOT NULL"
    ).all();

    for (const { user_id } of users) {
        try {
            console.log(`Syncing collection for user ${user_id}...`);
            await syncCollection(user_id); // respects cooldown
        } catch (e) {
            console.error(`Startup sync failed for user ${user_id}:`, e.message);
        }
    }
}

// ── Weekly price refresh ─────────────────────────────────────────────────────
// Release data (and with it lowest_price, used for sorting by value) is fetched
// once when a record is synced. This re-fetches releases in anyone's collection
// that are more than a week old, slowly and one at a time, so prices stay
// current. It keeps clear of the sync queue, which has priority.

const PRICE_MAX_AGE_S = 7 * 24 * 60 * 60;
const PRICE_GAP_MS = 2500;          // ~24 req/min, well inside Discogs' 60/min
const PRICE_CHECK_MS = 60 * 60 * 1000;
let refreshing = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function refreshStalePrices() {
    if (refreshing) return;
    refreshing = true;
    let done = 0, failed = 0;
    try {
        const stale = db.prepare(`
            SELECT r.release_id,
                   (SELECT c.user_id FROM collections c
                      JOIN user_credentials u ON u.user_id = c.user_id
                     WHERE c.release_id = r.release_id AND u.discogs_oauth_token IS NOT NULL
                     LIMIT 1) AS user_id
            FROM releases r
            WHERE r.fetched_at < ?
              AND EXISTS (SELECT 1 FROM collections c WHERE c.release_id = r.release_id)
            ORDER BY r.fetched_at
        `).all(discogs.getTimeStamp() - PRICE_MAX_AGE_S).filter((r) => r.user_id != null);
        if (stale.length === 0) return;
        console.log(`Price refresh: ${stale.length} releases older than a week`);

        const save = db.prepare("UPDATE releases SET data = ?, fetched_at = ? WHERE release_id = ?");
        const touch = db.prepare("UPDATE releases SET fetched_at = ? WHERE release_id = ?");
        for (const { release_id, user_id } of stale) {
            while (state.running) await sleep(5000); // let a running sync finish first
            const creds = db.prepare(
                "SELECT discogs_oauth_token, discogs_oauth_token_secret FROM user_credentials WHERE user_id = ?"
            ).get(user_id);
            if (!creds?.discogs_oauth_token) continue;
            try {
                const response = await fetch(`https://api.discogs.com/releases/${release_id}`, {
                    headers: {
                        "Authorization": discogs.makeAuthString(creds.discogs_oauth_token, creds.discogs_oauth_token_secret),
                        "User-Agent": "Crate/1.0",
                    },
                });
                if (response.status === 429) {
                    await sleep(60000);
                    continue; // picked up again next round
                }
                if (response.ok) {
                    save.run(JSON.stringify(await response.json()), discogs.getTimeStamp(), release_id);
                    done++;
                } else {
                    // e.g. removed from Discogs: keep the old data, try again next week
                    touch.run(discogs.getTimeStamp(), release_id);
                    failed++;
                }
            } catch (e) {
                failed++;
            }
            await sleep(PRICE_GAP_MS);
        }
        console.log(`Price refresh done: ${done} updated, ${failed} failed`);
    } catch (e) {
        console.error("Price refresh error:", e.message);
    } finally {
        refreshing = false;
    }
}

function startPriceRefresh() {
    setTimeout(refreshStalePrices, 2 * 60 * 1000); // after the startup sync has had its go
    setInterval(refreshStalePrices, PRICE_CHECK_MS);
}

exports.syncCollection = syncCollection;
exports.startPriceRefresh = startPriceRefresh;
exports.getSyncStatus = getSyncStatus;
exports.startupSync = startupSync;
