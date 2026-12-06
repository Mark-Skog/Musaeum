-- v1.4.0 Block 4A: persistent per-document bookmarks for fixed-layout pages and flowing locators.
--
-- A bookmark points either at a zero-based fixed page (`location_kind = 'page'`) or at a canonical
-- Readium Locator JSON (`location_kind = 'locator'`). `location_key` is `'p:' || page_index` or
-- `'c:' || canonical_cfi` so toggling a bookmark on the same page or canonical CFI is idempotent,
-- and merging revisions or documents (`UPDATE OR IGNORE`) never loses bookmarks or trips foreign keys.

CREATE TABLE bookmark (
    id INTEGER PRIMARY KEY,
    -- A UUIDv7: its first 48 bits are when it was made, in Unix milliseconds.
    uuid BLOB NOT NULL UNIQUE CHECK (length(uuid) = 16 AND substr(hex(uuid), 13, 1) = '7'),
    document_id INTEGER NOT NULL REFERENCES document (id),
    revision_id INTEGER REFERENCES revision (id),
    location_kind TEXT NOT NULL CHECK (location_kind IN ('page', 'locator')),
    page_index INTEGER CHECK (page_index IS NULL OR page_index >= 0),
    locator_json TEXT CHECK (locator_json IS NULL OR json_valid(locator_json)),
    location_key TEXT NOT NULL CHECK (length(location_key) > 2),
    progression REAL CHECK (progression IS NULL OR progression BETWEEN 0 AND 1),
    label TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (
        (location_kind = 'page' AND page_index IS NOT NULL AND locator_json IS NULL)
        OR (location_kind = 'locator' AND page_index IS NULL AND locator_json IS NOT NULL)
    ),
    UNIQUE (document_id, location_key)
) STRICT;

CREATE INDEX idx_bookmark_document_order
    ON bookmark (document_id, page_index, progression, created_at, id);
