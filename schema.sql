CREATE TABLE IF NOT EXISTS users (
    user_id TEXT PRIMARY KEY,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS medication_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    target_date TEXT NOT NULL,
    slot TEXT NOT NULL,
    status TEXT NOT NULL,
    is_drinking_party INTEGER NOT NULL DEFAULT 0,
    reminded_count INTEGER NOT NULL DEFAULT 0,
    taken_at TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(user_id, target_date, slot)
);

CREATE TABLE IF NOT EXISTS user_states (
    user_id TEXT PRIMARY KEY,
    target_date TEXT NOT NULL,
    action_stack TEXT NOT NULL DEFAULT '[]',
    last_undo_at INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);
