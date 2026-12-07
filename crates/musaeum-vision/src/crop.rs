//! Non-destructive Smart Auto-Crop detection on grayscale page rasters.
//!
//! Computes a normalized [`CropBox`] in canonical `[0.0, 1.0]` shown-page UV coordinates while
//! handling yellowed or toned scan paper, stripping flush dark outer scanner frames (`~2–3%`
//! perimeter), rejecting isolated `1–2 px` dust specks, preserving running headers, footers,
//! footnote rules, and page numbers, adding a comfortable `2.5%` breathing margin, and guarding
//! blank, nearly-full (`> 92%`), and sparse half-title (`< 15%`) pages against jarring over-zoom.

use std::collections::VecDeque;

use crate::components;
use crate::gray::Gray;
use crate::near;
use crate::sauvola::{self, SauvolaOptions};

/// Detector version persisted alongside cached [`CropBox`] entries in `cache.db`.
pub const CROP_VERSION: u32 = 1;

/// Comfortable reading margin added around detected page content (`2.5%` of page width/height).
pub const BREATHING_MARGIN: f32 = 0.025;

/// Above this coverage on both width and height, cropping yields negligible gain (`CropBox::FULL`).
const NEARLY_FULL_THRESHOLD: f32 = 0.92;

/// Below this raw content span or area fraction, expand to at least [`MIN_SPARSE_SPAN`] to avoid
/// extreme magnification on half-title, dedication, or divider pages.
const SPARSE_CONTENT_THRESHOLD: f32 = 0.15;
const MIN_SPARSE_SPAN: f32 = 0.50;

/// Smallest valid axis span accepted when sanitizing external/cached crop boxes.
const MIN_VALID_SPAN: f32 = 0.05;

/// Normalized `[0.0, 1.0]` sub-rectangle of a page in shown UV space.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CropBox {
    pub left: f32,
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
}

impl Default for CropBox {
    fn default() -> Self {
        Self::FULL
    }
}

impl CropBox {
    /// Full uncropped page `[0.0, 0.0, 1.0, 1.0]`.
    pub const FULL: Self = Self {
        left: 0.0,
        top: 0.0,
        right: 1.0,
        bottom: 1.0,
    };

    /// Horizontal span `right - left` in `[0.0, 1.0]`.
    #[inline]
    pub fn width(self) -> f32 {
        (self.right - self.left).max(0.0)
    }

    /// Vertical span `bottom - top` in `[0.0, 1.0]`.
    #[inline]
    pub fn height(self) -> f32 {
        (self.bottom - self.top).max(0.0)
    }

    /// Whether this box equals [`CropBox::FULL`] within floating-point tolerance.
    #[inline]
    pub fn is_full(self) -> bool {
        self.left.abs() <= 1e-5
            && self.top.abs() <= 1e-5
            && (self.right - 1.0).abs() <= 1e-5
            && (self.bottom - 1.0).abs() <= 1e-5
    }

    /// Whether all four bounds are finite, ordered, within `[0.0, 1.0]`, and at least
    /// [`MIN_VALID_SPAN`] wide and tall.
    #[inline]
    pub fn is_valid(self) -> bool {
        self.left.is_finite()
            && self.top.is_finite()
            && self.right.is_finite()
            && self.bottom.is_finite()
            && self.left >= 0.0
            && self.top >= 0.0
            && self.right <= 1.0
            && self.bottom <= 1.0
            && self.right - self.left >= MIN_VALID_SPAN
            && self.bottom - self.top >= MIN_VALID_SPAN
    }

    /// Clamps bounds into `[0.0, 1.0]`, falling back to [`CropBox::FULL`] if invalid or degenerate.
    pub fn sanitize(self) -> Self {
        if !(self.left.is_finite()
            && self.top.is_finite()
            && self.right.is_finite()
            && self.bottom.is_finite())
        {
            return Self::FULL;
        }
        let left = self.left.clamp(0.0, 1.0);
        let top = self.top.clamp(0.0, 1.0);
        let right = self.right.clamp(0.0, 1.0);
        let bottom = self.bottom.clamp(0.0, 1.0);
        if right - left < MIN_VALID_SPAN || bottom - top < MIN_VALID_SPAN {
            return Self::FULL;
        }
        if right - left > NEARLY_FULL_THRESHOLD && bottom - top > NEARLY_FULL_THRESHOLD {
            return Self::FULL;
        }
        Self {
            left,
            top,
            right,
            bottom,
        }
    }

    /// Maps displayed cropped UV `(u_crop, v_crop)` back to canonical uncropped `[0, 1]` page UV.
    #[inline]
    pub fn cropped_uv_to_page_uv(self, u_crop: f32, v_crop: f32) -> [f32; 2] {
        let c = self.sanitize();
        [
            c.left + u_crop * (c.right - c.left),
            c.top + v_crop * (c.bottom - c.top),
        ]
    }

    /// Maps canonical uncropped `[0, 1]` page UV `(u_page, v_page)` into displayed cropped UV.
    #[inline]
    pub fn page_uv_to_cropped_uv(self, u_page: f32, v_page: f32) -> [f32; 2] {
        let c = self.sanitize();
        [
            (u_page - c.left) / (c.right - c.left),
            (v_page - c.top) / (c.bottom - c.top),
        ]
    }
}

/// Estimates interior paper luminance `(median_p50, high_p85)` while ignoring the outer `5%`
/// perimeter where dark scanner bed borders live.
fn estimate_paper_luminance(gray: &Gray) -> (u8, u8) {
    let w = gray.width as usize;
    let h = gray.height as usize;
    let inset_x = (w / 20).min(w.saturating_sub(1) / 2);
    let inset_y = (h / 20).min(h.saturating_sub(1) / 2);
    let x0 = inset_x;
    let x1 = (w - inset_x).max(x0 + 1);
    let y0 = inset_y;
    let y1 = (h - inset_y).max(y0 + 1);

    let mut hist = [0u64; 256];
    let mut total = 0u64;
    for y in y0..y1 {
        let row = &gray.pixels[y * w + x0..y * w + x1];
        for &px in row {
            hist[usize::from(px)] += 1;
            total += 1;
        }
    }
    if total == 0 {
        return (255, 255);
    }

    let percentile = |num: u64, den: u64| -> u8 {
        let target = (total * num).div_ceil(den).max(1);
        let mut acc = 0u64;
        for (val, &count) in hist.iter().enumerate() {
            acc += count;
            if acc >= target {
                return val as u8;
            }
        }
        255
    };

    (percentile(50, 100), percentile(85, 100))
}

/// Strips flush dark scanner bed frames, shadow bands, and skewed border wedges hugging the outer
/// `~3%` perimeter by painting confirmed border pixels with `paper_lum` before Sauvola runs.
fn strip_scanner_borders(gray: &Gray, paper_lum: u8) -> Gray {
    let w = gray.width as usize;
    let h = gray.height as usize;
    let mut clean = gray.clone();
    if w < 16 || h < 16 {
        return clean;
    }

    let collar_x = ((w as f32 * 0.032).ceil() as usize).clamp(2, (w / 6).max(2));
    let collar_y = ((h as f32 * 0.032).ceil() as usize).clamp(2, (h / 6).max(2));
    let border_drop = ((u16::from(paper_lum) * 22) / 100).clamp(24, 65) as u8;
    let border_ceiling = paper_lum.saturating_sub(border_drop);

    // 1. Strip predominantly dark full perimeter rows and columns from the outside inward.
    let mut top_strip = 0usize;
    while top_strip < collar_y {
        let row = &clean.pixels[top_strip * w..(top_strip + 1) * w];
        let dark = row.iter().filter(|&&px| px <= border_ceiling).count();
        if dark * 2 >= w {
            top_strip += 1;
        } else {
            break;
        }
    }
    let mut bottom_strip = 0usize;
    while bottom_strip < collar_y && top_strip + bottom_strip < h {
        let y = h - 1 - bottom_strip;
        let row = &clean.pixels[y * w..(y + 1) * w];
        let dark = row.iter().filter(|&&px| px <= border_ceiling).count();
        if dark * 2 >= w {
            bottom_strip += 1;
        } else {
            break;
        }
    }

    let active_h = (h - top_strip - bottom_strip).max(1);
    let mut left_strip = 0usize;
    while left_strip < collar_x {
        let dark = (top_strip..h - bottom_strip)
            .filter(|&y| clean.pixels[y * w + left_strip] <= border_ceiling)
            .count();
        if dark * 2 >= active_h {
            left_strip += 1;
        } else {
            break;
        }
    }
    let mut right_strip = 0usize;
    while right_strip < collar_x && left_strip + right_strip < w {
        let x = w - 1 - right_strip;
        let dark = (top_strip..h - bottom_strip)
            .filter(|&y| clean.pixels[y * w + x] <= border_ceiling)
            .count();
        if dark * 2 >= active_h {
            right_strip += 1;
        } else {
            break;
        }
    }

    for y in 0..top_strip {
        clean.pixels[y * w..(y + 1) * w].fill(paper_lum);
    }
    for y in (h - bottom_strip)..h {
        clean.pixels[y * w..(y + 1) * w].fill(paper_lum);
    }
    for y in top_strip..(h - bottom_strip) {
        let row = &mut clean.pixels[y * w..(y + 1) * w];
        row[..left_strip].fill(paper_lum);
        row[(w - right_strip)..].fill(paper_lum);
    }

    // 2. Flood-fill any remaining dark connected wedges/frames touching the active boundary inside
    // the outer ~3.2% collar that do not continue substantially across the inner collar wall.
    let in_collar = |x: usize, y: usize| -> bool {
        x < collar_x || x + collar_x >= w || y < collar_y || y + collar_y >= h
    };
    let on_active_boundary = |x: usize, y: usize| -> bool {
        x == left_strip || x + 1 + right_strip == w || y == top_strip || y + 1 + bottom_strip == h
    };

    let mut visited = vec![false; w * h];
    let mut queue = VecDeque::new();
    let mut blob = Vec::new();

    for y in top_strip..(h - bottom_strip) {
        for x in left_strip..(w - right_strip) {
            if !on_active_boundary(x, y) || !in_collar(x, y) {
                continue;
            }
            let start = y * w + x;
            if visited[start] || clean.pixels[start] > border_ceiling {
                continue;
            }
            visited[start] = true;
            queue.clear();
            blob.clear();
            queue.push_back((x, y));

            let mut boundary_touches = 0usize;
            let mut inner_continuations = 0usize;

            while let Some((cx, cy)) = queue.pop_front() {
                blob.push(cy * w + cx);
                if on_active_boundary(cx, cy) {
                    boundary_touches += 1;
                }
                let y_lo = cy.saturating_sub(1).max(top_strip);
                let y_hi = (cy + 1).min(h - 1 - bottom_strip);
                let x_lo = cx.saturating_sub(1).max(left_strip);
                let x_hi = (cx + 1).min(w - 1 - right_strip);
                for ny in y_lo..=y_hi {
                    for nx in x_lo..=x_hi {
                        if nx == cx && ny == cy {
                            continue;
                        }
                        let idx = ny * w + nx;
                        if clean.pixels[idx] > border_ceiling {
                            continue;
                        }
                        if in_collar(nx, ny) {
                            if !visited[idx] {
                                visited[idx] = true;
                                queue.push_back((nx, ny));
                            }
                        } else {
                            inner_continuations += 1;
                        }
                    }
                }
            }

            if inner_continuations * 5 <= boundary_touches.max(1) {
                for &idx in &blob {
                    clean.pixels[idx] = paper_lum;
                }
            }
        }
    }

    clean
}

/// Expands `[low, high]` symmetrically around `center` to at least `min_span`, clamped to `[0, 1]`.
fn expand_to_min_span(low: f32, high: f32, center: f32, min_span: f32) -> (f32, f32) {
    if high - low >= min_span {
        return (low.clamp(0.0, 1.0), high.clamp(0.0, 1.0));
    }
    let half = min_span * 0.5;
    let mut new_low = (center - half).min(low);
    let mut new_high = (center + half).max(high);
    if new_low < 0.0 {
        new_high = (new_high - new_low).min(1.0);
        new_low = 0.0;
    }
    if new_high > 1.0 {
        new_low = (new_low - (new_high - 1.0)).max(0.0);
        new_high = 1.0;
    }
    (new_low, new_high)
}

/// Detects the non-destructive [`CropBox`] of a grayscale page raster (in shown orientation).
pub fn detect_crop_box(gray: &Gray) -> CropBox {
    let w = gray.width as usize;
    let h = gray.height as usize;
    if w < 16 || h < 16 || gray.pixels.len() < w * h {
        return CropBox::FULL;
    }

    let (_p50, paper_lum) = estimate_paper_luminance(gray);
    // Dark-background pages (e.g. dark artwork covers or inverted slides) keep their full frame.
    if paper_lum < 105 {
        return CropBox::FULL;
    }

    let clean = strip_scanner_borders(gray, paper_lum);

    let min_dim = w.min(h) as u32;
    let window = ((min_dim / 16) | 1).clamp(15, 41);
    let mut bitmap = sauvola::binarize(
        &clean,
        &SauvolaOptions {
            window,
            k: 0.24,
            r: 128.0,
            block: 4,
        },
    );

    // Reject subtle paper grain while ensuring interior pixels of large solid dark plates stay ink.
    let min_contrast = ((u16::from(paper_lum) * 12) / 100).clamp(18, 32) as u8;
    let grain_ceiling = paper_lum.saturating_sub(min_contrast);
    let solid_drop = ((u16::from(paper_lum) * 28) / 100).clamp(40, 75) as u8;
    let solid_ink_ceiling = paper_lum.saturating_sub(solid_drop);

    for (bit, &px) in bitmap.bits.iter_mut().zip(&clean.pixels[..w * h]) {
        if px > grain_ceiling {
            *bit = 0;
        } else if px <= solid_ink_ceiling {
            *bit = 1;
        }
    }

    let labeled = components::label(&bitmap);
    let comps = &labeled.components;
    if comps.is_empty() {
        return CropBox::FULL;
    }

    let speck_side = ((min_dim as f32 * 0.0035).ceil() as u32).max(2);
    let speck_area = speck_side * speck_side;
    let cluster_gap = (min_dim as f32 * 0.018).max(4.0);
    let search_radius = cluster_gap + (min_dim as f32 * 0.04).max(16.0);

    let grid = near::Grid::new(
        comps,
        0..comps.len(),
        (min_dim as f32 * 0.04).max(12.0),
        gray.width,
        gray.height,
    );

    let mut min_x = gray.width;
    let mut min_y = gray.height;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut kept_area = 0u64;

    for (idx, c) in comps.iter().enumerate() {
        let is_tiny = c.width() <= speck_side && c.height() <= speck_side && c.area <= speck_area;
        if is_tiny {
            let [cx, cy] = near::center(c);
            let mut supported = false;
            let mut close_peers = 0u32;
            grid.around(cx, cy, search_radius, |other_idx| {
                if other_idx == idx || supported {
                    return;
                }
                let o = &comps[other_idx];
                let (gx, gy) = near::gaps(c, o);
                if gx.hypot(gy) <= cluster_gap {
                    if o.width() > speck_side || o.height() > speck_side || o.area > speck_area {
                        supported = true;
                    } else {
                        close_peers += 1;
                        if close_peers >= 2 {
                            supported = true;
                        }
                    }
                }
            });
            if !supported {
                continue;
            }
        }

        min_x = min_x.min(c.left);
        min_y = min_y.min(c.top);
        max_x = max_x.max(c.right);
        max_y = max_y.max(c.bottom);
        kept_area += u64::from(c.area);
    }

    if max_x <= min_x || max_y <= min_y || kept_area < 4 {
        return CropBox::FULL;
    }

    let raw_left = min_x as f32 / gray.width as f32;
    let raw_right = max_x as f32 / gray.width as f32;
    let raw_top = min_y as f32 / gray.height as f32;
    let raw_bottom = max_y as f32 / gray.height as f32;
    let raw_w = raw_right - raw_left;
    let raw_h = raw_bottom - raw_top;

    // Tiny single ornament/artifact with ambiguous page intent falls back to uncropped.
    if raw_w < 0.025 && raw_h < 0.025 {
        return CropBox::FULL;
    }

    let mut left = (raw_left - BREATHING_MARGIN).max(0.0);
    let mut right = (raw_right + BREATHING_MARGIN).min(1.0);
    let mut top = (raw_top - BREATHING_MARGIN).max(0.0);
    let mut bottom = (raw_bottom + BREATHING_MARGIN).min(1.0);

    // Sparse / Title-Page Over-Zoom Guard: prevent extreme zoom on half-title or divider pages.
    if raw_w < SPARSE_CONTENT_THRESHOLD
        || raw_h < SPARSE_CONTENT_THRESHOLD
        || raw_w * raw_h < SPARSE_CONTENT_THRESHOLD
    {
        let center_x = (raw_left + raw_right) * 0.5;
        let center_y = (raw_top + raw_bottom) * 0.5;
        (left, right) = expand_to_min_span(left, right, center_x, MIN_SPARSE_SPAN);
        (top, bottom) = expand_to_min_span(top, bottom, center_y, MIN_SPARSE_SPAN);
    }

    if right - left > NEARLY_FULL_THRESHOLD && bottom - top > NEARLY_FULL_THRESHOLD {
        return CropBox::FULL;
    }

    CropBox {
        left,
        top,
        right,
        bottom,
    }
    .sanitize()
}

/// Balances facing `(left, right)` page crops in a double spread so both sheets share harmonized
/// vertical bounds (`top`/`bottom`), symmetric inner-spine framing (`1 - left.right == right.left`),
/// and balanced outer margins without ever clipping content on either page.
pub fn balance_spread_crops(left: CropBox, right: CropBox) -> (CropBox, CropBox) {
    let l = left.sanitize();
    let r = right.sanitize();
    if l.is_full() || r.is_full() {
        return (l, r);
    }

    let shared_top = l.top.min(r.top);
    let shared_bottom = l.bottom.max(r.bottom);
    let shared_spine_trim = (1.0 - l.right).min(r.left).max(0.0);
    let shared_outer_trim = l.left.min(1.0 - r.right).max(0.0);

    let balanced_left = CropBox {
        left: shared_outer_trim,
        top: shared_top,
        right: (1.0 - shared_spine_trim).max(l.right),
        bottom: shared_bottom,
    }
    .sanitize();

    let balanced_right = CropBox {
        left: shared_spine_trim.min(r.left),
        top: shared_top,
        right: (1.0 - shared_outer_trim).max(r.right),
        bottom: shared_bottom,
    }
    .sanitize();

    if balanced_left.is_full() || balanced_right.is_full() {
        return (CropBox::FULL, CropBox::FULL);
    }

    (balanced_left, balanced_right)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paint_rect(gray: &mut Gray, x0: u32, y0: u32, x1: u32, y1: u32, value: u8) {
        let w = gray.width as usize;
        for y in y0.min(gray.height)..y1.min(gray.height) {
            let row = &mut gray.pixels[y as usize * w..];
            for x in x0.min(gray.width)..x1.min(gray.width) {
                row[x as usize] = value;
            }
        }
    }

    fn paint_text_block(gray: &mut Gray, x0: u32, y0: u32, x1: u32, y1: u32, ink: u8) {
        let line_step = 18u32;
        let glyph_h = 10u32;
        let mut y = y0;
        while y + glyph_h <= y1 {
            let mut x = x0;
            while x + 6 <= x1 {
                paint_rect(gray, x, y, x + 5, y + glyph_h, ink);
                x += 8;
            }
            y += line_step;
        }
        // Ensure bottom-most line lands cleanly at y1 for deterministic test bounds.
        if y1 >= y0 + glyph_h {
            let mut x = x0;
            while x + 6 <= x1 {
                paint_rect(gray, x, y1 - glyph_h, x + 5, y1, ink);
                x += 8;
            }
        }
        // Ensure rightmost glyph reaches x1.
        if x1 >= x0 + 5 {
            paint_rect(gray, x1 - 5, y0, x1, (y0 + glyph_h).min(y1), ink);
        }
    }

    #[test]
    fn clean_page_with_wide_margins_crops_with_breathing_margin() {
        let mut page = Gray::filled(800, 1000, 252);
        // Content spans x: 160..640 (0.20..0.80), y: 150..850 (0.15..0.85).
        paint_text_block(&mut page, 160, 150, 640, 850, 20);

        let crop = detect_crop_box(&page);
        assert!(
            (crop.left - (0.20 - BREATHING_MARGIN)).abs() < 0.006,
            "left = {}",
            crop.left
        );
        assert!(
            (crop.right - (0.80 + BREATHING_MARGIN)).abs() < 0.006,
            "right = {}",
            crop.right
        );
        assert!(
            (crop.top - (0.15 - BREATHING_MARGIN)).abs() < 0.006,
            "top = {}",
            crop.top
        );
        assert!(
            (crop.bottom - (0.85 + BREATHING_MARGIN)).abs() < 0.006,
            "bottom = {}",
            crop.bottom
        );
    }

    #[test]
    fn scanned_page_with_dark_outer_frame_and_dust_specks_strips_both_cleanly() {
        // Yellowed scan paper (218) with subtle grain, a 2% black outer scanner frame, and 1-2px specks.
        let (w, h) = (800u32, 1000u32);
        let mut page = Gray::filled(w, h, 218);
        let mut seed = 42u32;
        for px in &mut page.pixels {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            *px = 214 + (seed >> 29) as u8;
        }

        // Flush 4-sided black scanner bed border (16px left/right = 2%, 22px top/bottom = 2.2%).
        paint_rect(&mut page, 0, 0, w, 22, 12);
        paint_rect(&mut page, 0, h - 22, w, h, 12);
        paint_rect(&mut page, 0, 0, 16, h, 12);
        paint_rect(&mut page, w - 16, 0, w, h, 12);
        // Plus a skewed corner shadow wedge inside the 3% collar.
        paint_rect(&mut page, 16, 22, 22, 120, 25);

        // Isolated 1x1 and 2x2 dust specks in the wide margins.
        paint_rect(&mut page, 60, 80, 62, 82, 15);
        paint_rect(&mut page, 730, 110, 731, 112, 10);
        paint_rect(&mut page, 90, 920, 92, 922, 20);
        paint_rect(&mut page, 745, 910, 747, 912, 18);

        // Actual text block at x: 160..640 (0.20..0.80), y: 160..840 (0.16..0.84).
        paint_text_block(&mut page, 160, 160, 640, 840, 30);

        let crop = detect_crop_box(&page);
        assert!(
            (crop.left - (0.20 - BREATHING_MARGIN)).abs() < 0.008,
            "scanner frame or specks leaked into left: {crop:?}"
        );
        assert!(
            (crop.right - (0.80 + BREATHING_MARGIN)).abs() < 0.008,
            "scanner frame or specks leaked into right: {crop:?}"
        );
        assert!(
            (crop.top - (0.16 - BREATHING_MARGIN)).abs() < 0.008,
            "scanner frame or specks leaked into top: {crop:?}"
        );
        assert!(
            (crop.bottom - (0.84 + BREATHING_MARGIN)).abs() < 0.008,
            "scanner frame or specks leaked into bottom: {crop:?}"
        );
    }

    #[test]
    fn preserves_top_running_header_footnote_rule_and_bottom_page_number() {
        let (w, h) = (600u32, 900u32);
        let mut page = Gray::filled(w, h, 250);

        // Top running header at y = 72..81 (0.08..0.09).
        paint_rect(&mut page, 240, 72, 245, 81, 25);
        paint_rect(&mut page, 248, 72, 253, 81, 25);
        paint_rect(&mut page, 256, 72, 261, 81, 25);

        // Body text at x: 108..492 (0.18..0.82), y: 120..720.
        paint_text_block(&mut page, 108, 120, 492, 720, 25);

        // Thin 1px footnote rule at y = 745.
        paint_rect(&mut page, 108, 745, 220, 746, 40);

        // Small single-digit page number at bottom-center: x = 298..302, y = 810..819 (0.90..0.91).
        paint_rect(&mut page, 298, 810, 302, 819, 25);

        let crop = detect_crop_box(&page);
        // Header top is 72/900 = 0.08 -> padded top ~ 0.055 (must not clip 0.08!).
        assert!(crop.top <= 0.08 - 0.02, "running header clipped: {crop:?}");
        assert!(crop.top >= 0.04, "unexpectedly uncropped top: {crop:?}");
        // Page number bottom is 819/900 = 0.91 -> padded bottom ~ 0.935 (must not clip 0.91!).
        assert!(
            crop.bottom >= 0.91 + 0.02,
            "bottom page number clipped: {crop:?}"
        );
        assert!(
            crop.bottom <= 0.95,
            "unexpectedly uncropped bottom: {crop:?}"
        );
    }

    #[test]
    fn blank_and_nearly_full_pages_fall_back_to_full() {
        let blank = Gray::filled(600, 800, 248);
        assert_eq!(detect_crop_box(&blank), CropBox::FULL);

        // Isolated dust speck alone on an otherwise blank page still returns FULL.
        let mut dusty_blank = Gray::filled(600, 800, 248);
        paint_rect(&mut dusty_blank, 300, 400, 302, 402, 10);
        assert_eq!(detect_crop_box(&dusty_blank), CropBox::FULL);

        // Nearly-full page (content covers 90% x 90%, padded > 92% x 92%) returns FULL.
        let mut dense = Gray::filled(600, 800, 250);
        paint_text_block(&mut dense, 30, 40, 570, 760, 20);
        assert_eq!(detect_crop_box(&dense), CropBox::FULL);
    }

    #[test]
    fn sparse_half_title_page_guards_against_extreme_over_zoom() {
        let (w, h) = (600u32, 900u32);
        let mut half_title = Gray::filled(w, h, 252);
        // Short centered half-title: width 22% (x: 234..366), height 3% (y: 360..387), area < 1%.
        for i in 0..12u32 {
            paint_rect(&mut half_title, 234 + i * 11, 360, 241 + i * 11, 374, 20);
        }

        let crop = detect_crop_box(&half_title);
        assert!(
            !crop.is_full(),
            "should gently frame sparse title: {crop:?}"
        );
        assert!(
            crop.width() >= MIN_SPARSE_SPAN - 1e-4,
            "width too narrow ({}) on sparse page",
            crop.width()
        );
        assert!(
            crop.height() >= MIN_SPARSE_SPAN - 1e-4,
            "height too short ({}) on sparse page",
            crop.height()
        );
        // Content (0.39..0.61 x 0.40..0.415) stays comfortably centered inside the guarded box.
        assert!(crop.left <= 0.36 && crop.right >= 0.64, "{crop:?}");
        assert!(crop.top <= 0.20 && crop.bottom >= 0.60, "{crop:?}");
    }

    #[test]
    fn spread_balancing_preserves_symmetric_inner_spine_and_vertical_bounds() {
        // Verso (left page): wide outer left margin (0.16), tight inner right spine (0.94 -> 0.06 trim),
        // full height 0.10..0.90.
        let left = CropBox {
            left: 0.16,
            top: 0.10,
            right: 0.94,
            bottom: 0.90,
        };
        // Recto (right page): wider inner left spine (0.11 trim), outer right margin (0.82 -> 0.18 trim),
        // shorter chapter-end height 0.12..0.62.
        let right = CropBox {
            left: 0.11,
            top: 0.12,
            right: 0.82,
            bottom: 0.62,
        };

        let (bl, br) = balance_spread_crops(left, right);
        // Vertical bounds harmonized to [0.10, 0.90] so facing pages share identical height.
        assert!((bl.top - 0.10).abs() < 1e-6 && (br.top - 0.10).abs() < 1e-6);
        assert!((bl.bottom - 0.90).abs() < 1e-6 && (br.bottom - 0.90).abs() < 1e-6);

        // Inner spine trim is symmetric and never clips the tighter spine (0.06 on both sides).
        let left_spine_trim = 1.0 - bl.right;
        let right_spine_trim = br.left;
        assert!(
            (left_spine_trim - right_spine_trim).abs() < 1e-6,
            "asymmetric spine trim: {left_spine_trim} vs {right_spine_trim}"
        );
        assert!((left_spine_trim - 0.06).abs() < 1e-6);

        // Outer margins also balanced without clipping (min(0.16, 0.18) = 0.16).
        assert!((bl.left - 0.16).abs() < 1e-6);
        assert!((br.right - 0.84).abs() < 1e-6);

        // UV round-trip error < 1e-5.
        for &(u, v) in &[(0.2, 0.15), (0.5, 0.5), (0.9, 0.85)] {
            let [uc, vc] = bl.page_uv_to_cropped_uv(u, v);
            let [u2, v2] = bl.cropped_uv_to_page_uv(uc, vc);
            assert!((u2 - u).abs() < 1e-5 && (v2 - v).abs() < 1e-5);
        }
    }
}
