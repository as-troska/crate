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
const collectionCols = db.prepare("PRAGMA table_info(collections)").all().map(c => c.name);
if (collectionCols.length > 0 && !collectionCols.includes("folder_id")) {
    db.exec("ALTER TABLE collections ADD COLUMN folder_id INTEGER");
}

module.exports = db;
