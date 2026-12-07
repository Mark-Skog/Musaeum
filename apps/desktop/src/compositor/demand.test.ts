import { describe, expect, it } from 'vitest';

import {
  buildDemand,
  collectTargetAndNeighbours,
  DemandEncoder,
  type DemandInputs,
  tileIntersectsCrop,
} from './demand';
import { FramePlanner, type QuadSink, TileList } from './frame-planner';
import { Reader } from './reader';
import { TileCache } from './tile-cache';
import { placeholderScale, quantizeScale } from './tiles';
import { PlacedPages } from './view';

function decode(bytes: Uint8Array): number[] {
  return Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
}

describe('DemandEncoder', () => {
  it('produces exactly the bytes Rust parses in musaeum-core/src/demand.rs', () => {
    const encoder = new DemandEncoder();
    encoder.reset();
    encoder.add(0, 5611, 1, 0);
    encoder.add(0, 8192, 2, 3);
    expect(decode(encoder.finish(7))).toEqual([0x444d444d, 7, 2, 0, 0, 5611, 1, 0, 0, 8192, 2, 3]);
  });

  it('keeps only the first request for a tile, which holds its best priority', () => {
    const encoder = new DemandEncoder();
    encoder.reset();
    encoder.add(1, 4096, 0, 0);
    encoder.add(2, 4096, 0, 0);
    encoder.add(1, 4096, 0, 0);
    encoder.add(1, 4097, 0, 0);
    expect(encoder.tileCount).toBe(3);
  });

  it('never exceeds what the host accepts', () => {
    const encoder = new DemandEncoder();
    encoder.reset();
    for (let page = 0; page < 5000; page++) {
      encoder.add(page, 4096, 0, 0);
    }
    expect(encoder.tileCount).toBe(4096);
  });

  it('gives a stable fingerprint that follows the contents and their order', () => {
    const encoder = new DemandEncoder();
    const fingerprintOf = (pages: number[]): number => {
      encoder.reset();
      pages.forEach((page) => encoder.add(page, 4096, 0, 0));
      return encoder.fingerprint();
    };
    expect(fingerprintOf([1, 2])).toBe(fingerprintOf([1, 2]));
    expect(fingerprintOf([1, 2])).not.toBe(fingerprintOf([2, 1]));
    expect(fingerprintOf([1])).not.toBe(fingerprintOf([1, 2]));
  });

  it('hands fetch a copy that later frames cannot change', () => {
    const encoder = new DemandEncoder();
    encoder.reset();
    encoder.add(1, 4096, 0, 0);
    const first = encoder.finish(1);
    encoder.reset();
    encoder.add(2, 4096, 0, 0);
    encoder.finish(2);
    expect(decode(first)[4]).toBe(1);
  });
});

describe('buildDemand', () => {
  const pages = 100;
  const widths = new Float32Array(pages).fill(612);
  const heights = new Float32Array(pages).fill(792);
  const placeholder = placeholderScale(612, 792);

  function inputs(overrides: Partial<DemandInputs> = {}): DemandInputs {
    const missingPlaceholders = new TileList(8);
    missingPlaceholders.add(50, placeholder, 0, 0, 0);
    const wanted = new TileList(8);
    wanted.add(50, 5612, 1, 1, 300);
    wanted.add(50, 5612, 0, 0, 100);
    const neighbours = new TileList(8);
    neighbours.add(51, 5612, 0, 0, 10);
    return {
      widths,
      heights,
      cache: new TileCache(64),
      missingPlaceholders,
      wanted,
      neighbours,
      firstVisiblePage: 50,
      lastVisiblePage: 50,
      pagesPerSecond: 0,
      ...overrides,
    };
  }

  function listed(encoder: DemandEncoder): number[][] {
    const words = decode(encoder.finish(1)).slice(4);
    const tiles: number[][] = [];
    for (let at = 0; at < words.length; at += 4) {
      tiles.push(words.slice(at, at + 4));
    }
    return tiles;
  }

  it('asks for placeholders, then sharp tiles from the centre out, then what is around', () => {
    const encoder = new DemandEncoder();
    buildDemand(encoder, inputs());
    const tiles = listed(encoder);
    expect(tiles[0]).toEqual([50, placeholder, 0, 0]);
    expect(tiles[1]).toEqual([50, 5612, 0, 0]);
    expect(tiles[2]).toEqual([50, 5612, 1, 1]);
    const placeholders = tiles.filter(([, scale]) => scale === placeholder).map(([page]) => page);
    expect(placeholders).toEqual([50, 51, 52, 49, 48]);
    expect(tiles[tiles.length - 1]).toEqual([51, 5612, 0, 0]);
  });

  it('asks only for placeholders while moving fast, further ahead the faster', () => {
    const encoder = new DemandEncoder();
    buildDemand(encoder, inputs({ pagesPerSecond: 10 }));
    const tiles = listed(encoder);
    expect(tiles.every(([, scale]) => scale === placeholder)).toBe(true);
    expect(tiles.map(([page]) => page)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 49, 48]);

    buildDemand(encoder, inputs({ pagesPerSecond: -10 }));
    expect(listed(encoder).map(([page]) => page)).toEqual([50, 49, 48, 47, 46, 45, 44, 43, 51, 52]);
  });

  it('leaves out placeholders it already has', () => {
    const cache = new TileCache(64);
    cache.allocate(51, placeholder, 0, 0, 0);
    const encoder = new DemandEncoder();
    buildDemand(encoder, inputs({ cache, pagesPerSecond: 10 }));
    expect(listed(encoder).some(([page]) => page === 51)).toBe(false);
  });

  it('pre-warms adjacent (+1 then -1) spreads strictly below the visible spread in paginated curl/slide mode and respects --tile-budget-mb', () => {
    const docPages = 6;
    const w = new Float32Array(docPages).fill(600);
    const h = new Float32Array(docPages).fill(800);
    const reader = new Reader(
      { widths: w, heights: h, pageLayout: null, direction: 'L2R' },
      {
        devicePixelRatio: 1,
        comfortableScale: 1.5,
        prefersReducedMotion: false,
        pageTurnStyle: 'curl',
      },
      null,
    );
    reader.resize(1000, 900);
    // Stand on page 2 (middle of document: adjacent +1 is page 3, adjacent -1 is page 1)
    reader.goToPage(2);
    expect(reader.effectivePageTurnStyle).toBe('curl');

    const cache = new TileCache(64);
    const planner = new FramePlanner(w, h, cache);
    const current = new PlacedPages(8);
    reader.placeCurrent(current);
    planner.plan(
      1,
      current,
      1000,
      900,
      {
        plate() {},
        tile() {},
      },
    );

    const targetScratch = new PlacedPages(8);
    const aroundScratch = new PlacedPages(8);
    const wanted = new TileList(64);
    const neighbours = new TileList(64);
    const counts = collectTargetAndNeighbours({
      reader,
      planner,
      viewWidth: 1000,
      viewHeight: 900,
      targetScratch,
      aroundScratch,
      wanted,
      neighbours,
    });

    const encoder = new DemandEncoder();
    buildDemand(encoder, {
      widths: w,
      heights: h,
      cache,
      missingPlaceholders: planner.missingPlaceholders,
      wanted,
      neighbours,
      visibleTileCount: counts.visibleTileCount,
      residentNeighbourCount: counts.residentNeighbourCount,
      firstVisiblePage: planner.firstVisiblePage,
      lastVisiblePage: planner.lastVisiblePage,
      pagesPerSecond: 0,
    });

    const tiles = listed(encoder);
    const phScale = placeholderScale(600, 800);
    const displayTiles = tiles.filter(([, scale]) => scale !== phScale);
    const pageOrder = displayTiles.map(([page]) => page);

    // Every visible page 2 display tile comes BEFORE any +1 (page 3) tile, which all come BEFORE any -1 (page 1) tile!
    const lastVisibleIdx = pageOrder.lastIndexOf(2);
    const firstNextIdx = pageOrder.indexOf(3);
    const lastNextIdx = pageOrder.lastIndexOf(3);
    const firstPrevIdx = pageOrder.indexOf(1);
    expect(lastVisibleIdx).toBeGreaterThanOrEqual(0);
    expect(firstNextIdx).toBeGreaterThan(lastVisibleIdx);
    expect(firstPrevIdx).toBeGreaterThan(lastNextIdx);

    // Tight `--tile-budget-mb` cap: if cache capacity barely fits visible + placeholders + 2 neighbour tiles,
    // `buildDemand` caps pre-warming to 2 tiles of +1 and 0 tiles of -1 so visible tiles are never evicted.
    const tightCapacity = counts.visibleTileCount + 1 + 4 + 2; // visible + 1 visible ph + 4 lookahead ph + 2 spare
    const tightCache = new TileCache(tightCapacity);
    const tightPlanner = new FramePlanner(w, h, tightCache);
    tightPlanner.plan(1, current, 1000, 900, { plate() {}, tile() {} });
    const tightWanted = new TileList(64);
    const tightNeighbours = new TileList(64);
    const tightCounts = collectTargetAndNeighbours({
      reader,
      planner: tightPlanner,
      viewWidth: 1000,
      viewHeight: 900,
      targetScratch,
      aroundScratch,
      wanted: tightWanted,
      neighbours: tightNeighbours,
    });
    const tightEncoder = new DemandEncoder();
    buildDemand(tightEncoder, {
      widths: w,
      heights: h,
      cache: tightCache,
      missingPlaceholders: tightPlanner.missingPlaceholders,
      wanted: tightWanted,
      neighbours: tightNeighbours,
      visibleTileCount: tightCounts.visibleTileCount,
      residentNeighbourCount: tightCounts.residentNeighbourCount,
      firstVisiblePage: tightPlanner.firstVisiblePage,
      lastVisiblePage: tightPlanner.lastVisiblePage,
      pagesPerSecond: 0,
    });
    const tightDisplay = listed(tightEncoder).filter(([, scale]) => scale !== phScale);
    const prewarmedAfterVisible = tightDisplay.filter(([page]) => page !== 2);
    expect(prewarmedAfterVisible).toHaveLength(2);
    expect(prewarmedAfterVisible.every(([page]) => page === 3)).toBe(true);
  });

  it('excludes tiles completely outside CropBox from demand while requesting cropped-scale interior & straddling tiles', () => {
    const docPages = 3;
    // 1024 x 1024 pt pages: at scale = 2.0 px/pt (8192), each tile covers 256 x 256 pt -> 4x4 grid (cols 0..3, rows 0..3).
    const rawW = new Float32Array(docPages).fill(1024);
    const rawH = new Float32Array(docPages).fill(1024);
    const crop = { left: 0.25, top: 0.25, right: 0.75, bottom: 0.75 };

    // Verify pure tileIntersectsCrop geometry on the 4x4 grid at 2.0 px/pt (scale = 8192)
    const scale2x = quantizeScale(2.0);
    expect(tileIntersectsCrop(1024, 1024, scale2x, 0, 1, crop)).toBe(false);
    expect(tileIntersectsCrop(1024, 1024, scale2x, 3, 1, crop)).toBe(false);
    expect(tileIntersectsCrop(1024, 1024, scale2x, 1, 0, crop)).toBe(false);
    expect(tileIntersectsCrop(1024, 1024, scale2x, 1, 3, crop)).toBe(false);
    expect(tileIntersectsCrop(1024, 1024, scale2x, 1, 1, crop)).toBe(true);
    expect(tileIntersectsCrop(1024, 1024, scale2x, 2, 2, crop)).toBe(true);

    const reader = new Reader(
      {
        widths: rawW,
        heights: rawH,
        pageLayout: null,
        direction: 'L2R',
        crops: [
          { page: 0, ...crop },
          { page: 1, ...crop },
          { page: 2, ...crop },
        ],
      },
      {
        devicePixelRatio: 1,
        comfortableScale: 2,
        prefersReducedMotion: true,
        autoCrop: true,
      },
      null,
    );
    // Viewport 1024 + 32 = 1056 px fits the 512 x 512 pt cropped page at exact scale = 2.0 px/pt!
    reader.resize(1056, 1056);
    reader.goToPage(1);

    const cache = new TileCache(64);
    const cropOf = (p: number) => reader.cropLayout.effectiveCrop(p);
    const planner = new FramePlanner(rawW, rawH, cache, cropOf);

    const current = new PlacedPages(8);
    reader.placeCurrent(current);
    const plates: number[][] = [];
    const tileQuads: number[][] = [];
    const sink: QuadSink = {
      plate(x, y, width, height) {
        plates.push([x, y, width, height]);
      },
      tile(...quad) {
        tileQuads.push(quad);
      },
    };
    planner.plan(1, current, 1056, 1056, sink);
    expect(plates).toEqual([[16, 16, 1024, 1024]]);
    // Only the 4 interior tiles (cols 1..2, rows 1..2) are visible; outer 12 margin tiles are excluded!
    expect(planner.counters.tilesVisible).toBe(4);

    const targetScratch = new PlacedPages(8);
    const aroundScratch = new PlacedPages(8);
    const wanted = new TileList(64);
    const neighbours = new TileList(64);
    const counts = collectTargetAndNeighbours({
      reader,
      planner,
      viewWidth: 1056,
      viewHeight: 1056,
      targetScratch,
      aroundScratch,
      wanted,
      neighbours,
    });
    expect(counts.visibleTileCount).toBe(4);

    const encoder = new DemandEncoder();
    buildDemand(encoder, {
      widths: rawW,
      heights: rawH,
      cache,
      missingPlaceholders: planner.missingPlaceholders,
      wanted,
      neighbours,
      visibleTileCount: counts.visibleTileCount,
      residentNeighbourCount: counts.residentNeighbourCount,
      firstVisiblePage: planner.firstVisiblePage,
      lastVisiblePage: planner.lastVisiblePage,
      pagesPerSecond: 0,
      cropOf,
    });

    const phScale = placeholderScale(1024, 1024);
    const demandedDisplay = listed(encoder).filter(([, s]) => s !== phScale);
    expect(demandedDisplay.length).toBeGreaterThan(0);
    // Every demanded display-scale tile is at the 2.0 px/pt cropped display scale, and ZERO outer-margin tiles (col/row 0 or 3) are requested!
    for (const [, s, col, row] of demandedDisplay) {
      expect(s).toBe(scale2x);
      expect(col).toBeGreaterThanOrEqual(1);
      expect(col).toBeLessThanOrEqual(2);
      expect(row).toBeGreaterThanOrEqual(1);
      expect(row).toBeLessThanOrEqual(2);
    }

    // Also verify sub-pixel UV clipping when a CropBox straddles tile boundaries (0.15..0.85 -> 153.6..870.4 pt)
    reader.updatePageCrops([{ page: 1, left: 0.15, top: 0.15, right: 0.85, bottom: 0.85 }]);
    const straddleScale = quantizeScale(1024 / (0.7 * 1024));
    for (let ry = 0; ry < 4; ry++) {
      for (let rx = 0; rx < 4; rx++) {
        cache.allocate(1, straddleScale, rx, ry, 2);
      }
    }
    const straddlePlaced = new PlacedPages(8);
    reader.placeCurrent(straddlePlaced);
    tileQuads.length = 0;
    plates.length = 0;
    planner.plan(2, straddlePlaced, 1056, 1056, sink);
    expect(tileQuads.length).toBeGreaterThan(0);
    // Top-left straddling tile starts with positive sub-pixel u0, v0 > 0 and lands flush at plate origin (16, 16)
    expect(tileQuads[0][0]).toBeCloseTo(plates[0][0], 4);
    expect(tileQuads[0][1]).toBeCloseTo(plates[0][1], 4);
    expect(tileQuads[0][4]).toBeGreaterThan(0);
    expect(tileQuads[0][5]).toBeGreaterThan(0);
  });
});
