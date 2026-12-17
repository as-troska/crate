const path = require("path");
const Database = require("better-sqlite3");

const dbPath = process.env.DB_PATH || path.join(__dirname, "user.db");
const db = new Database(dbPath);

// ── Lightweight migrations (idempotent) ──────────────────────────────────────
db.exec(`
    CREATE TABLE IF NOT EXISTS collection_folders (
        user_id   INTEGER NOT NULL REFERENCES users(id),
        folder_id INTEGER NOT NULL,
        name      TEXT    NOT NULL,
        count     INTEGER,
        PRIMARY KEY (user_id, folder_id)
    )
`);
// Short-lived cache for Discogs responses that change (e.g. release comments)
db.exec(`
    CREATE TABLE IF NOT EXISTS api_cache (
        url        TEXT    PRIMARY KEY,
        data       TEXT    NOT NULL,
        fetched_at INTEGER NOT NULL
    )
`);
// Scrobbles planned for tracks that are still playing / not yet played.
// Sent by a worker once each is due (half the track or 4 minutes, per Last.fm).
db.exec(`
    CREATE TABLE IF NOT EXISTS scrobble_queue (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL,
        session    TEXT    NOT NULL,
        artist     TEXT    NOT NULL,
        track      TEXT    NOT NULL,
        album      TEXT,
        duration   INTEGER,
        timestamp  INTEGER NOT NULL,
        due_at     INTEGER NOT NULL
    )
`);
db.exec("CREATE INDEX IF NOT EXISTS scrobble_queue_due ON scrobble_queue (due_at)");
const collectionCols = db.prepare("PRAGMA table_info(collections)").all().map(c => c.name);
if (collectionCols.length > 0 && !collectionCols.includes("folder_id")) {
    db.exec("ALTER TABLE collections ADD COLUMN folder_id INTEGER");
}

module.exports = db;
