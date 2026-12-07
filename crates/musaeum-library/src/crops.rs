//! Non-destructive per-page Smart Auto-Crop boxes kept in `cache.db` by the file's exact bytes.

use std::collections::HashSet;

use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::fingerprint::Hash;
use crate::library::Library;
use crate::sql::now_ms;

const MIN_CROP_SPAN: f32 = 0.05;

/// One page's normalized `[0.0, 1.0]` crop box as stored in `cache.db`.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageCropRecord {
    /// Zero-based page index.
    pub page: u32,
    /// Detector version (`musaeum_vision::CROP_VERSION`) that computed this crop box.
    pub version: u32,
    pub left: f32,
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
}

impl PageCropRecord {
    pub fn is_valid(&self) -> bool {
        self.version >= 1
            && self.left.is_finite()
            && self.top.is_finite()
            && self.right.is_finite()
            && self.bottom.is_finite()
            && self.left >= 0.0
            && self.top >= 0.0
            && self.right <= 1.0
            && self.bottom <= 1.0
            && self.right - self.left >= MIN_CROP_SPAN
            && self.bottom - self.top >= MIN_CROP_SPAN
    }
}

impl Library {
    /// Returns all cached [`PageCropRecord`]s matching `version` for `blake3`, ordered by page.
    pub fn page_crops(&self, blake3: &Hash, version: u32) -> Result<Vec<PageCropRecord>> {
        let Some(cache) = self.cache() else {
            return Ok(Vec::new());
        };
        cache.read(|connection| {
            let mut statement = connection.prepare_cached(
                "SELECT page, left, top, right, bottom FROM page_crop
                 WHERE blake3 = ?1 AND crop_version = ?2
                 ORDER BY page",
            )?;
            let records = statement
                .query_map(params![blake3.as_slice(), i64::from(version)], |row| {
                    Ok(PageCropRecord {
                        page: row.get::<_, u32>(0)?,
                        version,
                        left: row.get::<_, f64>(1)? as f32,
                        top: row.get::<_, f64>(2)? as f32,
                        right: row.get::<_, f64>(3)? as f32,
                        bottom: row.get::<_, f64>(4)? as f32,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(records
                .into_iter()
                .filter(PageCropRecord::is_valid)
                .collect())
        })
    }

    /// Returns zero-based pages below `page_count` that do not yet have a cached crop of `version`.
    pub fn pages_without_crop(
        &self,
        blake3: &Hash,
        page_count: u32,
        version: u32,
    ) -> Result<Vec<u32>> {
        let Some(cache) = self.cache() else {
            return Ok((0..page_count).collect());
        };
        cache.read(|connection| {
            let mut statement = connection.prepare_cached(
                "SELECT page FROM page_crop WHERE blake3 = ?1 AND crop_version = ?2",
            )?;
            let known: HashSet<u32> = statement
                .query_map(params![blake3.as_slice(), i64::from(version)], |row| {
                    row.get::<_, u32>(0)
                })?
                .collect::<rusqlite::Result<_>>()?;
            Ok((0..page_count)
                .filter(|page| !known.contains(page))
                .collect())
        })
    }

    /// Upserts computed [`PageCropRecord`]s for `blake3` in a single `cache.db` write transaction.
    pub fn store_page_crops(&self, blake3: &Hash, crops: &[PageCropRecord]) -> Result<()> {
        if crops.is_empty() {
            return Ok(());
        }
        for record in crops {
            if !record.is_valid() {
                return Err(Error::Refused(format!(
                    "invalid crop box on page {} (v{}): [{}, {}, {}, {}]",
                    record.page,
                    record.version,
                    record.left,
                    record.top,
                    record.right,
                    record.bottom
                )));
            }
        }
        let Some(cache) = self.cache() else {
            return Ok(());
        };
        let blake3 = *blake3;
        let crops = crops.to_vec();
        cache.write(move |transaction| {
            let created_at = now_ms();
            let mut statement = transaction.prepare_cached(
                "INSERT OR REPLACE INTO page_crop
                     (blake3, page, crop_version, left, top, right, bottom, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            for record in &crops {
                statement.execute(params![
                    blake3.as_slice(),
                    i64::from(record.page),
                    i64::from(record.version),
                    f64::from(record.left),
                    f64::from(record.top),
                    f64::from(record.right),
                    f64::from(record.bottom),
                    created_at,
                ])?;
            }
            Ok(())
        })
    }
}
