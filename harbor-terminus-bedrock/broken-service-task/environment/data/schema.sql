-- widget-api schema (presence of this file is what /health checks for)
CREATE TABLE IF NOT EXISTS widgets (
    id    INTEGER PRIMARY KEY,
    name  TEXT NOT NULL
);
