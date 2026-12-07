/**
 * The compositor worker. It owns the canvas and runs the frame loop on its own thread: upload
 * arriving tiles, move the reader, plan the frame, ask for what is missing, draw. Nothing in the
 * loop waits for anything, and the main thread is not involved.
 */

import { SegmentRecorder } from '../bench/metrics';
import {
  buildScenario,
  type ScenarioName,
  ScenarioPlayer,
  type SegmentContext,
} from '../bench/scenarios';
import {
  type BenchOptions,
  PROBE_HOST_WORD,
  PROBE_SCRIPT_WORD,
  SCALE_ONE,
  type SessionInfo,
  tileBaseUrl,
} from '../protocol';
import { SabRingConsumer } from '../sab-ring';
import {
  buildDemand,
  collectTargetAndNeighbours,
  DemandEncoder,
  DemandSender,
} from './demand';
import {
  type Delivery,
  DirectDelivery,
  PullDelivery,
  RingDelivery,
  type TileConsumer,
} from './delivery';
import {
  FramePlanner,
  type QuadSink,
  TileList,
  wantedScale,
} from './frame-planner';
import { Annotator } from './annotator';
import { PageCropLayout, parseGeometry } from './layout';
import type {
  FromWorker,
  InitMessage,
  Inspection,
  ProbeRequest,
  ShownPage,
  ToWorker,
} from './messages';
import { Reader, type ReadingSnapshot } from './reader';
import { type CapturedSpreadFbos, DEFAULT_PAGE_FBO_IDLE_MS } from './page-fbo';
import { TileRenderer } from './renderer';
import { type PageLayoutHint, planSpreads } from './spreads';
import { defaultBudgetBytes, TileCache } from './tile-cache';
import { PlacedPages } from './view';

const scope = self as unknown as DedicatedWorkerGlobalScope;

/** Time allowed per frame for tile uploads, out of 8.3 ms at 120 Hz. */
const UPLOAD_BUDGET_MS = 2;
/** Most often the wish list is rebuilt. */
const DEMAND_INTERVAL_MS = 16;
/**
 * An unchanged list that still has tiles on it is sent again at this interval. The host
 * ignores repeats of what it is working on, so this only matters if something got lost.
 */
const DEMAND_REFRESH_MS = 250;
/** How long the loop keeps running after the last sign of activity, in interactive use. */
const IDLE_AFTER_MS = 400;
/** How long the position has to stay put before it is saved. */
const SAVE_AFTER_MS = 400;
const HUD_INTERVAL_MS = 500;
const CLOCK_SAMPLES = 16;

const NOOP_QUAD_SINK: QuadSink = {
  plate(): void {},
  tile(): void {},
};

function post(message: FromWorker): void {
  scope.postMessage(message);
}

interface HostClock {
  /** Add to `performance.now() × 1000` to get the host's clock, in microseconds. */
  offsetUs: number;
  /** The fastest round trip seen, which bounds the clock's error. */
  rttMs: number;
}

/** Estimates the host clock's offset from the fastest of several round trips. */
async function calibrateClock(baseUrl: string): Promise<HostClock> {
  let best: HostClock = { offsetUs: 0, rttMs: Number.POSITIVE_INFINITY };
  for (let sample = 0; sample < CLOCK_SAMPLES; sample++) {
    const sent = performance.now();
    const response = await fetch(`${baseUrl}/clock`, { cache: 'no-store', credentials: 'omit' });
    const bytes = await response.arrayBuffer();
    const received = performance.now();
    const rttMs = received - sent;
    if (rttMs < best.rttMs) {
      const hostUs = Number(new DataView(bytes).getBigUint64(0, true));
      best = { offsetUs: hostUs - ((sent + received) / 2) * 1000, rttMs };
    }
  }
  return best;
}

function snapshotsDiffer(a: ReadingSnapshot | null, b: ReadingSnapshot): boolean {
  return (
    a === null ||
    a.page !== b.page ||
    a.u !== b.u ||
    a.v !== b.v ||
    a.mode !== b.mode ||
    a.pageTurnAnimation !== b.pageTurnAnimation ||
    a.zoom !== b.zoom ||
    a.spreads !== b.spreads
  );
}

class Compositor {
  private readonly cache: TileCache;
  private readonly encoder = new DemandEncoder();
  private readonly planner: FramePlanner;
  private readonly sender: DemandSender;
  private readonly renderer: TileRenderer;
  private readonly delivery: Delivery;
  private readonly current = new PlacedPages(64);
  private readonly target = new PlacedPages(64);
  private readonly around = new PlacedPages(64);
  private readonly wanted = new TileList(2048);
  private readonly neighbours = new TileList(2048);
  private readonly overlayPreservePages = new Set<number>();
  private readonly annotator: Annotator;

  private viewWidth: number;
  private viewHeight: number;

  private frameNumber = 0;
  private frameScheduled = false;
  private rafId = 0;
  private fboIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFrameTime = 0;
  private lastActivityTime = 0;
  private contextLost = false;
  private destroyed = false;

  private epoch = 0;
  private lastDemandTime = 0;
  private lastDemandSentTime = 0;
  private lastFingerprint = -1;

  private saved: ReadingSnapshot | null;
  private pendingSnapshot: ReadingSnapshot | null = null;
  private snapshotChangedAt = 0;
  private lastStatus = '';

  private lastHudTime = 0;
  private hudFrames = 0;
  private hudTiles = 0;

  private player: ScenarioPlayer | null = null;
  private recorders: SegmentRecorder[] = [];
  private overall: SegmentRecorder | null = null;
  private segmentNames: string[] = [];
  private segmentIndex = -1;
  private lastMoveTime = 0;
  private awaitingSharp = false;
  private wasResting = true;
  private reportedFirstSharp = false;

  constructor(
    private readonly reader: Reader,
    private readonly cropLayout: PageCropLayout,
    canvas: OffscreenCanvas,
    width: number,
    height: number,
    private readonly session: SessionInfo,
    private readonly clock: HostClock,
    delivery: Delivery | null,
    bench: BenchOptions | null,
    budgetBytes: number,
    initialColorSettings?: Partial<import('../protocol').PageColorSettings> | null,
  ) {
    const base = tileBaseUrl(session.id);
    const cropOf = (page: number) => this.cropLayout.effectiveCrop(page);
    this.annotator = new Annotator(
      cropLayout.rawWidths,
      cropLayout.rawHeights,
      (message) => post(message),
      (x, y, width, height) => this.renderer.readRegion(x, y, width, height),
      cropOf,
    );
    this.viewWidth = width;
    this.viewHeight = height;
    this.renderer = new TileRenderer(
      canvas,
      budgetBytes,
      () => {
        this.contextLost = true;
      },
      () => {
        this.contextLost = false;
        // The GPU's copies are gone. Asking again is all it takes to get them back.
        this.cache.clear();
        this.lastFingerprint = -1;
        this.wake();
      },
    );
    if (initialColorSettings !== undefined && initialColorSettings !== null) {
      this.renderer.setColorSettings(initialColorSettings);
      this.annotator.setDarkInverted(
        this.renderer.currentColorSettings.pageColorFilter === 'dark',
      );
    }
    this.cache = new TileCache(this.renderer.layers);
    this.planner = new FramePlanner(
      cropLayout.rawWidths,
      cropLayout.rawHeights,
      this.cache,
      cropOf,
    );
    this.sender = new DemandSender(`${base}/demand`);
    this.delivery = delivery ?? new PullDelivery(`${base}/next`);
    this.saved = session.readingState;
    this.applySize(width, height);

    if (bench !== null) {
      const segments = buildScenario(bench.scenario as ScenarioName);
      this.player = new ScenarioPlayer(segments);
      this.segmentNames = segments.map((segment) => segment.name);
      this.recorders = segments.map((segment) => new SegmentRecorder(segment.name));
      this.overall = new SegmentRecorder('overall');
      // The scenarios script a scroll, which only continuous reading has.
      this.reader.setMode('continuous');
    }
  }

  get gpuName(): string {
    return this.renderer.gpuName;
  }

  private applySize(width: number, height: number): void {
    this.viewWidth = width;
    this.viewHeight = height;
    this.reader.resize(width, height);
    this.renderer.resize(width, height);
  }

  resize(width: number, height: number): void {
    if (this.destroyed) {
      return;
    }
    this.applySize(width, height);
    this.wake();
  }

  /** Applies something the reader did, then makes sure a frame follows. */
  input(message: ToWorker): void {
    if (this.destroyed && message.type !== 'flush' && message.type !== 'destroy') {
      return;
    }
    const now = performance.now();
    const { reader } = this;
    switch (message.type) {
      case 'wheel':
        reader.wheel({ ...message, timeMs: now });
        break;
      case 'key':
        reader.key(message.key, message.ctrl, message.shift, now);
        break;
      case 'pointer': {
        // A press on text selects; anywhere else it pans (or slides in `'slide'` mode).
        const placed = this.current;
        if (message.phase === 'down') {
          if (!this.annotator.pointerDown(message.x, message.y, now, placed)) {
            if (reader.effectivePageTurnStyle !== 'curl' || reader.canPanCurrentScreen()) {
              reader.pointerDown(message.x, message.y, now);
            }
          }
        } else if (message.phase === 'move') {
          if (!this.annotator.pointerMove(message.x, message.y, placed)) {
            reader.pointerMove(message.x, message.y, now);
          }
        } else if (!this.annotator.pointerUp(placed)) {
          reader.pointerUp(now);
        }
        break;
      }
      case 'pointer-curl-start':
        reader.pointerCurlStart(message.x, message.y, now);
        break;
      case 'pointer-curl-move':
        reader.pointerCurlMove(message.x, message.y, now);
        break;
      case 'pointer-curl-end':
        reader.pointerCurlEnd(message.x, message.y, now);
        break;
      case 'pointer-curl-cancel':
        reader.pointerCurlCancel(now);
        break;
      case 'chars':
        this.annotator.setChars(message.page, message.buffer);
        break;
      case 'marks':
        this.annotator.setMarks(message.marks);
        break;
      case 'clear-selection':
        this.annotator.clear(false);
        break;
      case 'hover':
        this.annotator.hover(message.x, message.y, this.current);
        return;
      case 'set-tool':
        this.annotator.setTool(message.tool);
        break;
      case 'set-snap':
        this.annotator.setSnap(message.on);
        break;
      case 'lines':
        if (message.buffer === null && message.retry) {
          this.annotator.forgetAskedLines(message.page);
        }
        this.annotator.setLines(message.page, message.buffer);
        break;
      case 'set-mode':
        reader.setMode(message.mode);
        break;
      case 'set-animation':
        reader.setAnimation(message.on);
        break;
      case 'set-page-turn-style':
        reader.setPageTurnStyle(message.pageTurnStyle, message.animationPreference);
        break;
      case 'set-color-filter':
        if (!this.renderer.setColorSettings(message.settings)) {
          return;
        }
        this.annotator.setDarkInverted(
          this.renderer.currentColorSettings.pageColorFilter === 'dark',
        );
        break;
      case 'set-auto-crop': {
        const changed = reader.setAutoCrop(message.autoCrop);
        if (changed.length > 0) {
          this.renderer.invalidatePageFbos();
          this.lastFingerprint = -1;
        }
        break;
      }
      case 'session-crops': {
        const changed = reader.updatePageCrops(message.crops);
        if (changed.length > 0) {
          this.renderer.invalidatePageFbos(changed);
          this.lastFingerprint = -1;
        }
        break;
      }
      case 'set-reduced-motion':
        reader.setReducedMotion(message.on);
        break;
      case 'set-spreads': {
        const revBefore = this.cropLayout.revision;
        reader.setSpreads(message.spreads);
        if (this.cropLayout.revision !== revBefore) {
          this.renderer.invalidatePageFbos();
          this.lastFingerprint = -1;
        }
        break;
      }
      case 'turn':
        reader.turn(message.step, now);
        break;
      case 'turn-hold-start':
        reader.turnHoldStart(message.step, now);
        break;
      case 'turn-hold-stop':
        reader.turnHoldStop(now);
        break;
      case 'go-to-page':
        if (Number.isSafeInteger(message.page) && message.page >= 0 && message.page < reader.pageCount) {
          reader.goToPage(message.page);
        }
        break;
      case 'go-to-point':
        if (Number.isSafeInteger(message.page) && message.page >= 0 && message.page < reader.pageCount) {
          const [u, v] = this.annotator.shownPoint(message.page, message.u, message.v);
          reader.goToPoint(message.page, u, v);
        }
        break;
      case 'zoom':
        reader.setZoom(reader.zoomFactor * message.factor, now);
        break;
      case 'fit':
        reader.fit(message.target, now);
        break;
      case 'inspect':
        post(this.inspect());
        return;
      case 'flush': {
        // The document is about to close: any move not yet persisted (including sub-frame input)
        // is sent now, before tearing down WebGL2 resources.
        if (this.player === null && !this.destroyed) {
          const latest = this.pendingSnapshot ?? this.reader.snapshot();
          if (snapshotsDiffer(this.saved, latest)) {
            this.saved = latest;
            this.pendingSnapshot = null;
            post({ type: 'reading-state', state: this.saved });
          }
        }
        if (message.destroy) {
          this.destroy();
        }
        post({ type: 'flushed' });
        return;
      }
      case 'destroy':
        this.destroy();
        return;
      default:
        return;
    }
    this.wake();
  }

  /** Deterministically tears down frame scheduling, delivery polling, tile caches and WebGL2 GPU objects. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.frameScheduled = false;
    if (this.rafId !== 0) {
      scope.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.fboIdleTimer !== null) {
      clearTimeout(this.fboIdleTimer);
      this.fboIdleTimer = null;
    }
    this.delivery.stop();
    this.cache.clear();
    this.annotator.dispose();
    this.renderer.destroy();
  }

  /** The reader as the last frame drew it, for a test driving the real window. */
  private inspect(): Inspection {
    const { reader, current, planner, cropLayout } = this;
    const pages: ShownPage[] = [];
    for (let at = 0; at < current.count; at++) {
      const page = current.pages[at];
      const rawWidthPt = cropLayout.rawWidths[page];
      const rawHeightPt = cropLayout.rawHeights[page];
      const widthPt = cropLayout.widths[page];
      const heightPt = cropLayout.heights[page];
      const x = Math.round(current.x[at]);
      const y = Math.round(current.y[at]);
      const scale = wantedScale(current.scales[at], rawWidthPt, rawHeightPt);
      const right = x + widthPt * (scale / SCALE_ONE);
      const bottom = y + heightPt * (scale / SCALE_ONE);
      if (x < this.viewWidth && y < this.viewHeight && right > 0 && bottom > 0) {
        pages.push({ page, x, y, scale, widthPt, heightPt });
      }
    }
    const { counters } = planner;
    return {
      type: 'inspection',
      snapshot: reader.snapshot(),
      animating: reader.mode.kind === 'paginated' && reader.mode.animate,
      moving: reader.isMoving(),
      sharp: counters.tilesVisible > 0 && counters.uncovered === 0 && counters.fallback === 0,
      framePending: this.frameScheduled,
      viewWidth: this.viewWidth,
      viewHeight: this.viewHeight,
      pages,
      selection: this.annotator.spans(),
      marks: this.annotator.markCount,
      charPages: this.annotator.charPages,
      tool: this.annotator.currentTool,
      snap: this.annotator.snapping,
      linePages: this.annotator.linePageList.map((page) => ({ page, lines: this.annotator.lineCount(page) })),
      region: this.annotator.regionSelection,
      colorSettings: this.renderer.currentColorSettings,
      autoCrop: reader.autoCrop,
      croppedPages: cropLayout.croppedPageCount,
    };
  }

  wake(): void {
    if (this.destroyed) {
      return;
    }
    this.lastActivityTime = performance.now();
    if (!this.frameScheduled) {
      this.frameScheduled = true;
      this.rafId = scope.requestAnimationFrame(this.onFrame);
    }
  }

  private readonly acceptTile: TileConsumer = (page, scale, x, y, pixels, doneUs) => {
    if (this.cache.find(page, scale, x, y) >= 0) {
      this.record((recorder) => recorder.duplicateTiles++);
      return;
    }
    const layer = this.cache.allocate(page, scale, x, y, this.frameNumber);
    if (layer < 0) {
      this.record((recorder) => recorder.droppedTiles++);
      return;
    }
    const started = performance.now();
    this.renderer.upload(layer, pixels);
    const finished = performance.now();
    this.hudTiles++;

    // Both clocks wrap together at 2^32 microseconds, which is about 71 minutes.
    const hostNowUs = (finished * 1000 + this.clock.offsetUs) % 4_294_967_296;
    const elapsedUs = (hostNowUs - doneUs + 4_294_967_296) % 4_294_967_296;
    // A small negative value caused by the clock's error shows up as a huge one here.
    const deliveryMs = elapsedUs > 2_147_483_648 ? 0 : (elapsedUs - (finished - started) * 1000) / 1000;
    const uploadMs = finished - started;
    this.record((recorder) => {
      recorder.tileUpload.add(uploadMs);
      recorder.tileDelivery.add(Math.max(0, deliveryMs));
      recorder.tilesUploaded++;
    });
  };

  /** Applies `update` to the current segment's recorder and to the overall one. */
  private record(update: (recorder: SegmentRecorder) => void): void {
    if (this.overall === null || this.player === null) {
      return;
    }
    const recorder = this.recorders[this.player.currentIndex];
    if (recorder !== undefined) {
      update(recorder);
      update(this.overall);
    }
  }

  private readonly onFrame = (now: number): void => {
    this.rafId = 0;
    this.frameScheduled = false;
    if (this.destroyed || this.contextLost) {
      // The loop stops here until something wakes it: the wait is not animation time.
      this.parkClock();
      return;
    }
    const workStarted = performance.now();
    this.frameNumber++;
    // The first frame after the loop parked has no interval: the pause was not a frame.
    const frameInterval = this.lastFrameTime > 0 ? now - this.lastFrameTime : 0;
    this.lastFrameTime = now;

    const uploadStarted = performance.now();
    this.delivery.drain(this.acceptTile, UPLOAD_BUDGET_MS);
    const uploadMs = performance.now() - uploadStarted;

    const before = this.reader.snapshot();
    const scaleBefore = this.reader.currentScale;
    const cropRevBefore = this.cropLayout.revision;
    if (!this.playScenario(now)) {
      this.finishBench();
      return;
    }
    const moving = this.reader.advance(now);
    const cropLayoutChanged = this.cropLayout.revision !== cropRevBefore;
    if (cropLayoutChanged) {
      this.renderer.invalidatePageFbos();
      this.lastFingerprint = -1;
    }
    const after = this.reader.snapshot();
    const moved =
      moving ||
      cropLayoutChanged ||
      this.reader.currentScale !== scaleBefore ||
      after.page !== before.page ||
      after.v !== before.v ||
      after.u !== before.u;

    const activeCurls = this.reader.activeCurls;
    const { viewWidth, viewHeight } = this;
    if (activeCurls.length > 0) {
      const baseCurl = activeCurls[activeCurls.length - 1];
      const overlayCurl = activeCurls.length > 1 ? activeCurls[0] : null;

      this.current.clear();
      this.reader.placeScreenAt(baseCurl.toScreen, this.current);
      if (baseCurl.fromScreen !== baseCurl.toScreen) {
        this.reader.placeScreenAt(baseCurl.fromScreen, this.current);
      }
      if (overlayCurl !== null) {
        if (
          overlayCurl.toScreen !== baseCurl.toScreen &&
          overlayCurl.toScreen !== baseCurl.fromScreen
        ) {
          this.reader.placeScreenAt(overlayCurl.toScreen, this.current);
        }
        if (
          overlayCurl.fromScreen !== baseCurl.toScreen &&
          overlayCurl.fromScreen !== baseCurl.fromScreen &&
          overlayCurl.fromScreen !== overlayCurl.toScreen
        ) {
          this.reader.placeScreenAt(overlayCurl.fromScreen, this.current);
        }
      }
      // Keep LRU touches, missing-placeholder tracking and counters fresh without emitting quads.
      this.planner.plan(this.frameNumber, this.current, viewWidth, viewHeight, NOOP_QUAD_SINK);
      this.annotator.want(this.current, now);

      let preservePages: ReadonlySet<number> | undefined;
      if (overlayCurl !== null) {
        this.overlayPreservePages.clear();
        const rows = this.reader.spreadRows;
        for (const scr of [overlayCurl.fromScreen, overlayCurl.toScreen]) {
          const row = rows[scr];
          if (row !== undefined) {
            for (const p of row.pages) {
              this.overlayPreservePages.add(p);
            }
          }
        }
        preservePages = this.overlayPreservePages;
      }

      const baseFbos = this.captureSpreadFbos(
        baseCurl.fromScreen,
        baseCurl.toScreen,
        now,
        false,
        preservePages,
      );
      const overlayFbos =
        overlayCurl !== null
          ? this.captureSpreadFbos(overlayCurl.fromScreen, overlayCurl.toScreen, now, true)
          : null;

      this.updateDemand(now);
      this.renderer.renderCurlFrame(baseFbos, baseCurl.geometry, false);
      if (overlayCurl !== null && overlayFbos !== null) {
        this.renderer.renderCurlFrame(overlayFbos, overlayCurl.geometry, true);
      }
    } else {
      this.current.clear();
      this.reader.placeCurrent(this.current);
      this.planner.plan(this.frameNumber, this.current, viewWidth, viewHeight, this.renderer);
      // Marks and the selection go over the very pages this frame drew.
      this.annotator.want(this.current, now);
      this.annotator.draw(this.renderer, this.current);
      this.updateDemand(now);
      this.renderer.flush();
    }

    const workMs = performance.now() - workStarted;
    this.measureFrame(now, frameInterval, workMs, uploadMs, moved);
    this.updateHud(now);
    this.reportState(now, after);

    if (moved || uploadMs > 0.05) {
      this.lastActivityTime = now;
    }
    if (!moving && this.renderer.pageFboPool.activeSlotCount > 0) {
      this.renderer.releaseIdlePageFbos(now);
      if (this.renderer.pageFboPool.activeSlotCount > 0) {
        this.schedulePageFboIdleRelease();
      }
    }
    const savePending = this.pendingSnapshot !== null;
    if (
      this.player !== null ||
      savePending ||
      this.reader.hasPendingRiffle() ||
      now - this.lastActivityTime < IDLE_AFTER_MS
    ) {
      this.frameScheduled = true;
      this.rafId = scope.requestAnimationFrame(this.onFrame);
    } else {
      this.parkClock();
      this.delivery.notifyOnArrival(() => this.wake());
    }
  };

  /**
   * The frame loop is parking: neither the reader's animations nor the frame statistics may take
   * the coming pause for a step. Whatever wakes the loop (a key, the wheel, a tile) then starts
   * from a clean clock, and a page turn begun after a long look at a page animates from its start.
   */
  private parkClock(): void {
    this.lastFrameTime = 0;
    this.reader.parkClock();
  }

  /** Drives the reader from a benchmark scenario. Returns false when the scenario has finished. */
  private playScenario(now: number): boolean {
    if (this.player === null) {
      return true;
    }
    const range = this.reader.scrollRange();
    const context: SegmentContext = {
      minScrollPt: range.min,
      maxScrollPt: range.max,
      viewHeightPt: range.viewHeightPt,
    };
    const position = this.player.sample(now, this.reader.scrollPt, context);
    if (position === null) {
      return false;
    }
    const segment = this.player.current;
    if (this.player.currentIndex !== this.segmentIndex) {
      this.segmentIndex = this.player.currentIndex;
      if (segment?.zoom !== undefined) {
        this.reader.setZoom(segment.zoom, now);
      }
    }
    // A zoom keeps the point under it in place, which the scenario must not undo.
    if (segment?.zoom === undefined) {
      this.reader.scrollTo(position);
    }
    return true;
  }

  private updateDemand(now: number): void {
    if (this.lastFingerprint !== -1 && now - this.lastDemandTime < DEMAND_INTERVAL_MS) {
      return;
    }
    this.lastDemandTime = now;
    // Sharp tiles for where the reader is heading, as soon as that is known.
    this.wanted.clear();
    this.neighbours.clear();
    let visibleTileCount = 0;
    let residentNeighbourCount = 0;
    if (this.reader.zoomSettled(now)) {
      const collected = collectTargetAndNeighbours({
        reader: this.reader,
        planner: this.planner,
        viewWidth: this.viewWidth,
        viewHeight: this.viewHeight,
        targetScratch: this.target,
        aroundScratch: this.around,
        wanted: this.wanted,
        neighbours: this.neighbours,
      });
      visibleTileCount = collected.visibleTileCount;
      residentNeighbourCount = collected.residentNeighbourCount;
    }
    buildDemand(this.encoder, {
      widths: this.cropLayout.rawWidths,
      heights: this.cropLayout.rawHeights,
      cache: this.cache,
      missingPlaceholders: this.planner.missingPlaceholders,
      wanted: this.wanted,
      neighbours: this.neighbours,
      visibleTileCount,
      residentNeighbourCount,
      firstVisiblePage: this.planner.firstVisiblePage,
      lastVisiblePage: this.planner.lastVisiblePage,
      pagesPerSecond: this.reader.pagesPerSecond,
      cropOf: (page) => this.cropLayout.effectiveCrop(page),
    });
    const fingerprint = this.encoder.fingerprint();
    const refreshDue =
      this.encoder.tileCount > 0 && now - this.lastDemandSentTime >= DEMAND_REFRESH_MS;
    if (fingerprint !== this.lastFingerprint || refreshDue) {
      this.lastFingerprint = fingerprint;
      this.lastDemandSentTime = now;
      this.epoch = (this.epoch + 1) >>> 0;
      this.sender.submit(this.encoder.finish(this.epoch));
    }
  }

  /** Tells the main thread where the reader is, once it has stopped there for a moment. */
  private reportState(now: number, snapshot: ReadingSnapshot): void {
    const { reader } = this;
    const status = {
      type: 'status' as const,
      mode: reader.mode.kind,
      animating: reader.mode.kind === 'paginated' && reader.mode.animate,
      animationPreference: reader.animationPreference,
      pageTurnStyle: reader.effectivePageTurnStyle,
      direction: reader.readingDirection,
      curlZones: reader.curlZones(),
      autoCrop: reader.autoCrop,
      spreads: reader.spreads,
      zoom: reader.zoomFactor,
      page: snapshot.page,
      pageCount: reader.pageCount,
      u: snapshot.u,
      v: snapshot.v,
      progress: snapshot.progress,
    };
    const statusText = JSON.stringify(status);
    if (statusText !== this.lastStatus) {
      this.lastStatus = statusText;
      post(status);
    }
    if (this.player !== null) {
      return; // A benchmark's position is not the reader's.
    }
    if (snapshotsDiffer(this.pendingSnapshot ?? this.saved, snapshot)) {
      this.pendingSnapshot = snapshot;
      this.snapshotChangedAt = now;
    } else if (this.pendingSnapshot !== null && now - this.snapshotChangedAt >= SAVE_AFTER_MS) {
      this.saved = this.pendingSnapshot;
      this.pendingSnapshot = null;
      post({ type: 'reading-state', state: this.saved });
    }
  }

  private measureFrame(
    now: number,
    frameInterval: number,
    workMs: number,
    uploadMs: number,
    moved: boolean,
  ): void {
    this.hudFrames++;
    const { counters } = this.planner;
    if (
      !this.reportedFirstSharp &&
      counters.tilesVisible > 0 &&
      counters.uncovered === 0 &&
      counters.fallback === 0
    ) {
      this.reportedFirstSharp = true;
      post({ type: 'first-sharp', atEpochMs: performance.timeOrigin + performance.now() });
    }
    if (this.player === null) {
      return;
    }
    const resting = this.player.isResting(now);
    if (moved) {
      if (this.awaitingSharp && this.wasResting) {
        this.record((recorder) => recorder.sharpAbandoned++);
      }
      this.lastMoveTime = now;
      this.awaitingSharp = true;
    } else if (
      this.awaitingSharp &&
      resting &&
      counters.uncovered === 0 &&
      counters.fallback === 0
    ) {
      const waited = now - this.lastMoveTime;
      this.record((recorder) => recorder.timeToSharp.add(waited));
      this.awaitingSharp = false;
    }
    this.wasResting = resting && !moved;

    this.record((recorder) => {
      recorder.frames++;
      if (frameInterval > 0) {
        recorder.frameInterval.add(frameInterval);
      }
      recorder.frameWork.add(workMs);
      recorder.uploadWork.add(uploadMs);
      recorder.visibleTiles += counters.tilesVisible;
      recorder.exactTiles += counters.exact;
      if (counters.plates !== counters.visiblePages) {
        recorder.blankFrames++;
      }
      if (counters.uncovered > 0) {
        recorder.plateFrames++;
      } else if (counters.fallback > 0) {
        recorder.softFrames++;
      } else {
        recorder.sharpFrames++;
      }
    });
  }

  private updateHud(now: number): void {
    if (now - this.lastHudTime < HUD_INTERVAL_MS) {
      return;
    }
    const seconds = (now - this.lastHudTime) / 1000;
    const { counters } = this.planner;
    const segment = this.player?.current?.name;
    const mode = this.reader.mode;
    const modeText =
      mode.kind === 'continuous'
        ? 'contínuo'
        : `paginado (${mode.animate ? 'animação' : 'sem animação'})`;
    post({
      type: 'hud',
      text:
        `caminho ${this.session.delivery.toUpperCase()}  ` +
        `${(this.hudFrames / seconds).toFixed(0)} fps  ` +
        `${(this.hudTiles / seconds).toFixed(0)} tiles/s  ` +
        `página ${this.reader.locator.page + 1}/${this.reader.pageCount}  ${modeText}  ` +
        `zoom ${(this.reader.zoomFactor * 100).toFixed(0)}%\n` +
        `nítidos ${counters.exact}/${counters.tilesVisible}  ` +
        `suaves ${counters.fallback}  placa ${counters.uncovered}  ` +
        `cache ${this.cache.resident}/${this.cache.capacity} MiB` +
        (segment === undefined ? '' : `  [${segment}]`),
    });
    this.lastHudTime = now;
    this.hudFrames = 0;
    this.hudTiles = 0;
  }

  /**
   * Captures (or incrementally updates if sharper tiles arrived mid-drag) offscreen page FBOs for
   * `currSpreadIndex` and `nextSpreadIndex` (base slots `0..3`, or `overlay0..overlay1` with page
   * reuse when `overlay === true`), and arms the 2-second idle VRAM release timer.
   */
  captureSpreadFbos(
    currSpreadIndex: number,
    nextSpreadIndex?: number | null,
    nowMs = performance.now(),
    overlay = false,
    preservePages?: ReadonlySet<number>,
  ): CapturedSpreadFbos {
    const captured = this.renderer.captureSpreadFbos(
      {
        reader: this.reader,
        widths: this.cropLayout.widths,
        heights: this.cropLayout.heights,
        cache: this.cache,
        planner: this.planner,
        annotator: this.annotator,
        frameNumber: this.frameNumber,
        nowMs,
      },
      currSpreadIndex,
      nextSpreadIndex,
      { overlay, preservePages },
    );
    this.schedulePageFboIdleRelease();
    return captured;
  }

  private schedulePageFboIdleRelease(): void {
    if (this.fboIdleTimer !== null) {
      clearTimeout(this.fboIdleTimer);
    }
    this.fboIdleTimer = setTimeout(() => {
      this.fboIdleTimer = null;
      if (this.destroyed || this.contextLost) {
        return;
      }
      if (!this.reader.isMoving() && this.reader.activeCurls.length === 0) {
        this.renderer.releaseIdlePageFbos(performance.now());
      }
      if (this.renderer.pageFboPool.activeSlotCount > 0) {
        this.schedulePageFboIdleRelease();
      }
    }, DEFAULT_PAGE_FBO_IDLE_MS + 16);
  }

  private finishBench(): void {
    this.delivery.stop();
    const open = this.recorders[0]?.frameInterval.summary();
    // While nothing moves, the median interval is simply the display's refresh interval.
    const refreshIntervalMs = open !== undefined && open.p50 > 0 ? open.p50 : 1000 / 60;
    post({
      type: 'bench-done',
      report: {
        gpu: this.renderer.gpuName,
        viewport: { width: this.viewWidth, height: this.viewHeight },
        scale: this.reader.currentScale,
        pageCount: this.reader.pageCount,
        gpuLayers: this.cache.capacity,
        tileBudgetBytes: this.cache.budgetBytes,
        refreshIntervalMs,
        clockRttMs: this.clock.rttMs,
        demandsSent: this.sender.sent,
        demandFailures: this.sender.failures,
        gpuEvictions: this.cache.evictions,
        droppedQuads: this.renderer.droppedQuads,
        overall: this.overall?.report(refreshIntervalMs),
        segments: this.recorders.map((recorder) => recorder.report(refreshIntervalMs)),
        segmentOrder: this.segmentNames,
      },
    });
  }
}

let compositor: Compositor | null = null;
let shuttingDown = false;

async function start(message: InitMessage): Promise<void> {
  if (shuttingDown) {
    return;
  }
  const base = tileBaseUrl(message.session.id);
  const response = await fetch(`${base}/geometry`, { cache: 'no-store', credentials: 'omit' });
  if (shuttingDown) {
    return;
  }
  if (!response.ok) {
    throw new Error(`the host answered ${response.status} for the page geometry`);
  }
  const sizes = parseGeometry(await response.arrayBuffer());
  if (shuttingDown) {
    return;
  }
  const pageCount = sizes.length / 2;
  const widths = new Float32Array(pageCount);
  const heights = new Float32Array(pageCount);
  for (let page = 0; page < pageCount; page++) {
    widths[page] = sizes[page * 2];
    heights[page] = sizes[page * 2 + 1];
  }
  const { session } = message;
  const initialReading =
    message.initialState !== undefined && message.initialState !== null
      ? message.initialState
      : session.readingState;
  const pageLayout = session.pageLayout as PageLayoutHint;
  const direction =
    session.direction === 'R2L' || session.direction === 'L2R' ? session.direction : null;
  const cropLayout = new PageCropLayout(widths, heights, {
    autoCrop: message.autoCrop === true,
    crops: session.crops ?? null,
    plan: planSpreads(initialReading?.spreads ?? 'auto', pageLayout, direction),
  });
  const reader = new Reader(
    {
      widths,
      heights,
      pageLayout,
      direction,
      cropLayout,
    },
    {
      devicePixelRatio: message.devicePixelRatio,
      comfortableScale: message.comfortableScale,
      prefersReducedMotion: message.prefersReducedMotion,
      pageTurnStyle: message.pageTurnStyle,
      animationPreference: message.animationPreference,
      autoCrop: message.autoCrop === true,
    },
    initialReading,
  );
  const clock = await calibrateClock(base);
  if (shuttingDown) {
    return;
  }
  let delivery: Delivery | null = null;
  if (message.ring !== null) {
    delivery = new RingDelivery(new SabRingConsumer(message.ring));
  } else if (message.direct !== null) {
    delivery = new DirectDelivery(message.direct.slab, message.direct.ring);
  }
  compositor = new Compositor(
    reader,
    cropLayout,
    message.canvas,
    message.width,
    message.height,
    session,
    clock,
    delivery,
    message.bench,
    message.tileBudgetBytes ?? defaultBudgetBytes(message.screenWidth, message.screenHeight),
    message.colorSettings,
  );
  if (shuttingDown) {
    compositor.destroy();
    compositor = null;
    return;
  }
  post({
    type: 'ready',
    gpu: compositor.gpuName,
    pageCount,
    clockRttMs: clock.rttMs,
  });
  compositor.wake();
}

function fail(error: unknown): void {
  if (shuttingDown) {
    return;
  }
  post({ type: 'fatal', message: error instanceof Error ? (error.stack ?? error.message) : String(error) });
}

scope.addEventListener('error', (event) => fail(event.error ?? event.message));
scope.addEventListener('unhandledrejection', (event) => fail(event.reason));

scope.addEventListener('message', (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  switch (message.type) {
    case 'init':
      start(message).catch(fail);
      break;
    case 'resize':
      compositor?.resize(message.width, message.height);
      break;
    case 'probe':
      answerProbe(message);
      break;
    case 'destroy':
      shuttingDown = true;
      compositor?.destroy();
      compositor = null;
      probeBuffers.clear();
      break;
    case 'flush':
      if (message.destroy) {
        shuttingDown = true;
      }
      if (compositor !== null) {
        compositor.input(message);
        if (message.destroy) {
          compositor = null;
          probeBuffers.clear();
        }
      } else {
        post({ type: 'flushed' });
      }
      break;
    default:
      compositor?.input(message);
  }
});

const probeBuffers = new Map<string, ArrayBuffer>();

/** The worker's half of the experiment described in `probe.ts`. */
function answerProbe(request: ProbeRequest): void {
  if (request.step === 'take') {
    // A runtime that copies on transfer leaves the worker with exactly this.
    probeBuffers.set(request.label, request.simulateCopy ? request.buffer.slice(0) : request.buffer);
  }
  const buffer = request.step === 'forget' ? undefined : probeBuffers.get(request.label);
  if (request.step === 'forget') {
    probeBuffers.delete(request.label);
  }
  if (buffer === undefined || buffer.byteLength < 16) {
    post({
      type: 'probe-reply',
      label: request.label,
      byteLength: buffer?.byteLength ?? 0,
      firstWord: 0,
      hostWord: 0,
      workerHasWebviewApi: false,
    });
    return;
  }
  const words = new Uint32Array(buffer);
  if (request.step === 'write') {
    Atomics.store(words, PROBE_SCRIPT_WORD, request.value);
  }
  const chrome = (self as unknown as { chrome?: { webview?: unknown } }).chrome;
  post({
    type: 'probe-reply',
    label: request.label,
    byteLength: buffer.byteLength,
    firstWord: words[0],
    hostWord: Atomics.load(words, PROBE_HOST_WORD),
    workerHasWebviewApi: chrome?.webview !== undefined,
  });
}
