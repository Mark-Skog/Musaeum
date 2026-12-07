-- Non-destructive Smart Auto-Crop boxes per page, in canonical shown [0, 1] page UV coordinates,
-- keyed by the file's exact BLAKE3 bytes and detector version.
CREATE TABLE page_crop (
    blake3 BLOB NOT NULL CHECK (length(blake3) = 32),
    page INTEGER NOT NULL CHECK (page >= 0),
    crop_version INTEGER NOT NULL CHECK (crop_version >= 1),
    left REAL NOT NULL CHECK (left >= 0.0 AND left <= 1.0),
    top REAL NOT NULL CHECK (top >= 0.0 AND top <= 1.0),
    right REAL NOT NULL CHECK (right >= 0.0 AND right <= 1.0 AND right > left),
    bottom REAL NOT NULL CHECK (bottom >= 0.0 AND bottom <= 1.0 AND bottom > top),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (blake3, page)
) STRICT, WITHOUT ROWID;
