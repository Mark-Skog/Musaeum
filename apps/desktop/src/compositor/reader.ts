/**
 * The reader's state and motion, with no DOM and no clock of its own: input goes in, and each frame
 * asks where the pages are. Everything here can be driven by a test, step by step.
 *
 * The reading mode is `paginated(animate)` or `continuous`. Continuous mode has no animation field
 * at all, so turning pages with a slide there is impossible by construction rather than by a check;
 * the preference lives beside the mode, and going back to paginated reading restores it.
 *
 * The position is a Locator, a page and a point on it, and it is the one thing both modes share.
 * It only changes when the reader moves, never because the mode, the zoom or the window did, which
 * is what brings a reader back to exactly where they were after switching back and forth.
 */

import type { PageTurnStyle } from '../protocol';
import { croppedUvToPageUv, type PageCropEntry } from './crop';
import {
  computeCurlGeometry,
  constrainCurlTarget,
  CURL_MARGIN_MAX_CSS_PX,
  CURL_MARGIN_WIDTH_FRACTION,
  type CurlDirection,
  type CurlGeometry,
  type CurlWindVariant,
  evaluateProgrammaticCurl,
  FAST_CUT_CURL_DURATION_MS,
  isCurlMirroredX,
  type Point2D,
  PROGRAMMATIC_CURL_DURATION_MS,
  shouldCommitCurl,
  SINGLE_PAGE_EXIT_OVERSHOOT,
  windVariantForTurn,
} from './curl-math';
import { WheelClassifier, type WheelInput, type WheelSource } from './input';
import { PageCropLayout } from './layout';
import type { CurlZoneBand, CurlZones } from './messages';
import {
  BLANK,
  type PageLayoutHint,
  planSpreads,
  type ReadingDirection,
  type Row,
  type SpreadsSetting,
} from './spreads';
import { Spring } from './spring';
import {
  ContinuousView,
  type Locator,
  PaginatedView,
  type Pan,
  PlacedPages,
  type Viewport,
} from './view';

export type ReadingMode = { kind: 'paginated'; animate: boolean } | { kind: 'continuous' };
export type ModeKind = ReadingMode['kind'];

/** What is saved in `reading_state`, and what a session starts from. */
export interface ReadingSnapshot {
  page: number;
  u: number;
  v: number;
  progress: number;
  mode: ModeKind;
  pageTurnAnimation: boolean;
  zoom: number;
  spreads: SpreadsSetting;
}

export interface DocumentShape {
  widths: Float32Array;
  heights: Float32Array;
  pageLayout: PageLayoutHint;
  direction: 'L2R' | 'R2L' | null;
  crops?: readonly PageCropEntry[] | null;
  cropLayout?: PageCropLayout;
}

export interface ReaderOptions {
  /** Device pixels per CSS pixel. */
  devicePixelRatio: number;
  /** Device pixels per point that continuous reading starts at, before the window limits it. */
  comfortableScale: number;
  /** Whether the reader has asked for less motion, which makes the page turn start off. */
  prefersReducedMotion: boolean;
  /** Effective page-turn style requested at open (`'curl' | 'slide' | 'none'`). */
  pageTurnStyle?: PageTurnStyle;
  /** User's animation preference for this document (preserved across reduced motion). */
  animationPreference?: boolean;
  /** Initial non-destructive Smart Auto-Crop state (`false` by default). */
  autoCrop?: boolean;
}

export interface WheelEventInput extends WheelInput {
  ctrlKey: boolean;
  /** Pointer position over the canvas, in device pixels. */
  x: number;
  y: number;
}

/** Where things were when a finger came down, which everything it does is measured from. */
interface Drag {
  pointerX: number;
  pointerY: number;
  strip: number;
  pan: Pan;
  topPt: number;
  leftPt: number;
  turned: boolean;
}

/** A trackpad gesture in progress, which turns at most one page however long it lasts. */
interface Swipe {
  start: number;
  travelled: number;
  lastTime: number;
  turned: boolean;
}

const PAGE_GAP_PT = 12;
const MARGIN_CSS_PX = 16;
const LINE_CSS_PX = 40;
const WHEEL_SMOOTHING_MS = 70;
/** Weight of the newest frame in the smoothed scroll speed. */
const VELOCITY_BLEND = 0.25;
const ZOOM_SMOOTHING_MS = 60;
/** How close a smoothed zoom has to come to land on its target: a fifth of a percent, unseen. */
const ZOOM_LANDS_WITHIN = 2e-3;
/** One notch of zoom, as browsers do it. */
const ZOOM_NOTCH = 1.1;
const ZOOM_KEY_STEP = 1.25;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 16;
/** A zoom target that has not changed for this long is where the reader is going. */
export const ZOOM_SETTLE_MS = 50;
/** A drag past this fraction of the viewport turns the page when released. */
const SWIPE_COMMIT_FRACTION = 0.3;
/** A release faster than this, in CSS pixels per second, turns the page whatever the distance. */
const FLING_CSS_PX_PER_S = 500;
/** With the page turn off, a swipe this long turns the page at once. */
const INSTANT_SWIPE_CSS_PX = 80;
/** A trackpad swipe ends when its events stop for this long. */
const SWIPE_GAP_MS = 120;
/** The fewest milliseconds between pages turned by successive mouse notches. */
const NOTCH_TURN_INTERVAL_MS = 90;

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

function smoothstep01(t: number): number {
  const u = clamp(t, 0, 1);
  return u * u * (3 - 2 * u);
}

/** Recent motion of a finger or a swipe, for the speed it is released with. */
class VelocityTracker {
  private readonly samples: { t: number; x: number }[] = [];

  constructor(private readonly windowMs = 100) {}

  reset(t: number, x: number): void {
    this.samples.length = 0;
    this.samples.push({ t, x });
  }

  add(t: number, x: number): void {
    this.samples.push({ t, x });
    while (this.samples.length > 2 && t - this.samples[0].t > this.windowMs) {
      this.samples.shift();
    }
  }

  /** Units per second over `windowMs` before `at`. Nothing recent means standing still. */
  speed(at: number): number {
    const recent = this.samples.filter((sample) => at - sample.t <= this.windowMs);
    if (recent.length < 2) {
      return 0;
    }
    const first = recent[0];
    const last = recent[recent.length - 1];
    const dt = last.t - first.t;
    return dt > 0 ? ((last.x - first.x) / dt) * 1000 : 0;
  }
}

export interface ActiveCurlFrame {
  readonly fromScreen: number;
  readonly toScreen: number;
  readonly direction: CurlDirection;
  readonly geometry: CurlGeometry;
}

const CURL_SPRING_SCALE = 1000;
const CURL_SPRING_STIFFNESS = 22;
const CURL_FLICK_WINDOW_MS = 60;
const CURL_SMOOTH_TAU_SEC = 0.042;
const CURL_SMOOTH_EPSILON = 1e-4;
const CURL_LEAD_IN_FRACTION = 0.22;
const CURL_OVERLAY_PROMOTE_PROGRESS = 0.5;
const KEY_HOLD_DELAY_MS = 220;
const KEY_HOLD_MAX_RATE = 13.0;
const KEY_HOLD_BASE_RATE = 2.3;
const KEY_HOLD_EXP_GROWTH = 0.95;
const RAPID_TURN_WINDOW_MS = 1000;
const RAPID_TURN_THRESHOLD = 3;
/**
 * How far the first frame of a motion that starts from rest may move it: one 60 Hz frame. The time
 * that passed while nothing moved (the reader looking at a page, the frame loop parked) belongs to
 * no animation, so a turn, a slide or a zoom started after it always begins at its beginning.
 */
const FIRST_FRAME_STEP_MS = 1000 / 60;
/**
 * The most one frame may move a running animation on: three 60 Hz frames, so a dropped frame or two
 * still keep wall-clock time. A frame later than this is a stall (page buffers being allocated and
 * captured again, a busy thread, a hidden window), not motion to catch up on: the animation carries
 * on from where it was instead of leaping toward its end.
 */
const MAX_FRAME_STEP_MS = 50;

interface ProgrammaticCurlState {
  kind: 'programmatic';
  fromScreen: number;
  toScreen: number;
  direction: CurlDirection;
  isSpread: boolean;
  aspect: number;
  elapsedMs: number;
  durationMs: number;
  windVariant: CurlWindVariant;
  geometry: CurlGeometry;
}

type InteractiveCurlState =
  | {
      kind: 'drag';
      fromScreen: number;
      toScreen: number;
      direction: CurlDirection;
      isSpread: boolean;
      mirrorX: boolean;
      spineX: number;
      topY: number;
      pageHeight: number;
      aspect: number;
      grab: Point2D;
      pointerStart: Point2D;
      grabOffsetX: number;
      grabOffsetY: number;
      rawTarget: Point2D;
      smoothTarget: Point2D;
      smoothVel: Point2D;
      lastSmoothAt: number;
      geometry: CurlGeometry;
    }
  | {
      kind: 'settling';
      fromScreen: number;
      toScreen: number;
      direction: CurlDirection;
      committed: boolean;
      isSpread: boolean;
      aspect: number;
      grab: Point2D;
      springX: Spring;
      springY: Spring;
      geometry: CurlGeometry;
    };

interface KeyHoldState {
  step: 1 | -1;
  startedAt: number;
  lastTickAt: number;
  accumulator: number;
  currentRate: number;
}

interface WheelRiffleState {
  step: 1 | -1;
  burst: number;
  rate: number;
  pendingTurns: number;
  nonCurlAccumMs: number;
  lastInputAt: number;
  lastStepAt: number;
}

function combineReleaseVelocity(smoothVel: number, flickVel: number): number {
  if (Math.abs(flickVel) > Math.abs(smoothVel)) {
    return 0.35 * smoothVel + 0.65 * flickVel;
  }
  return smoothVel;
}

export class Reader {
  readonly pageCount: number;
  readonly cropLayout: PageCropLayout;
  private readonly widths: Float32Array;
  private readonly heights: Float32Array;
  private readonly hints: { pageLayout: PageLayoutHint; direction: 'L2R' | 'R2L' | null };
  private readonly pendingLazyCrops: PageCropEntry[] = [];

  mode: ReadingMode;
  /** The paginated mode's page turn, kept while reading continuously. */
  animationPreference: boolean;
  /** Preferred animated style (`'curl'` or `'slide'`) used whenever page-turn animation is active. */
  private turnStyle: 'curl' | 'slide';
  /** Whether the person wants as little motion as possible: no page turn moves while it holds,
   * whatever the page turn preference, which is kept for when it no longer does. */
  private reducedMotion: boolean;
  spreads: SpreadsSetting;
  locator: Locator;

  private rows: Row[] = [];
  private direction: ReadingDirection = 'ltr';
  private continuous!: ContinuousView;
  private paginated!: PaginatedView;
  private readonly view: Viewport = { width: 1, height: 1 };

  // Zoom: a factor over what fits, moving toward its target.
  private zoom: number;
  private zoomTarget: number;
  private zoomChangedAt = Number.NEGATIVE_INFINITY;
  private zoomSmooth = true;
  /** The document point the zoom keeps under the pointer. */
  private zoomAnchor: { x: number; y: number; locator: Locator } | null = null;

  // Continuous camera, in points.
  private topPt = 0;
  private leftPt = 0;
  private targetTopPt = 0;
  private velocityPt = 0;
  /** Where the column was at the last frame, whatever moved it since: wheel, trackpad, finger. */
  private lastFrameTopPt = 0;

  // Paginated camera: the screen the reader is on, the strip's position in device pixels along the
  // reading direction, and the pan inside a zoomed screen.
  private screen = 0;
  private readonly strip = new Spring(0);
  private pan: Pan = { x: 0, y: 0 };

  private readonly wheelClassifier = new WheelClassifier();
  private dragging: Drag | null = null;
  private readonly dragVelocity = new VelocityTracker();
  private swipe: Swipe | null = null;
  private readonly swipeVelocity = new VelocityTracker();
  /** Up to 2 simultaneous programmatic curl leaves (ordered `[overlayCurl, baseCurl]`). */
  private readonly progCurls: ProgrammaticCurlState[] = [];
  private interactiveCurl: InteractiveCurlState | null = null;
  private turnSeq = 0;
  private keyHold: KeyHoldState | null = null;
  private wheelRiffle: WheelRiffleState | null = null;
  private readonly curlVelocityScreenX = new VelocityTracker(CURL_FLICK_WINDOW_MS);
  private readonly curlVelocityCanonY = new VelocityTracker(CURL_FLICK_WINDOW_MS);
  private readonly recentTurnTimes: number[] = [];
  private readonly curlScratch = new PlacedPages(8);
  private lastNotchTurn = Number.NEGATIVE_INFINITY;
  private lastTime = Number.NaN;
  /**
   * Whether nothing was moving when the last frame ended (or the frame loop parked since): the
   * next frame then starts whatever input set going, and must not hand it the time spent idle.
   */
  private clockAtRest = true;

  constructor(
    document: DocumentShape,
    private readonly options: ReaderOptions,
    saved: ReadingSnapshot | null,
  ) {
    const initialSpreads = saved?.spreads ?? 'auto';
    this.cropLayout =
      document.cropLayout ??
      new PageCropLayout(document.widths, document.heights, {
        autoCrop: options.autoCrop === true,
        crops: document.crops,
        plan: planSpreads(initialSpreads, document.pageLayout, document.direction),
      });
    this.widths = this.cropLayout.widths;
    this.heights = this.cropLayout.heights;
    this.pageCount = this.cropLayout.pageCount;
    this.hints = { pageLayout: document.pageLayout, direction: document.direction };
    this.turnStyle = options.pageTurnStyle === 'slide' ? 'slide' : 'curl';
    if (options.animationPreference === false) {
      this.animationPreference = false;
    } else if (options.animationPreference === true) {
      this.animationPreference = saved?.pageTurnAnimation ?? true;
    } else if (options.pageTurnStyle !== undefined && !options.prefersReducedMotion) {
      this.animationPreference = options.pageTurnStyle !== 'none';
    } else {
      this.animationPreference = saved?.pageTurnAnimation ?? !options.prefersReducedMotion;
    }
    this.reducedMotion = options.prefersReducedMotion;
    this.mode =
      saved?.mode === 'continuous'
        ? { kind: 'continuous' }
        : { kind: 'paginated', animate: this.animates };
    this.spreads = saved?.spreads ?? 'auto';
    this.zoom = clamp(saved?.zoom ?? 1, MIN_ZOOM, MAX_ZOOM);
    this.zoomTarget = this.zoom;
    this.locator = saved
      ? { page: clamp(saved.page, 0, Math.max(0, this.pageCount - 1)), u: saved.u, v: saved.v }
      : { page: 0, u: 0, v: 0 };
    this.relayout();
  }

  /** Whether a page turn moves now. */
  private get animates(): boolean {
    return this.animationPreference && !this.reducedMotion;
  }

  private get dpr(): number {
    return this.options.devicePixelRatio;
  }

  private get margin(): number {
    return MARGIN_CSS_PX * this.dpr;
  }

  private get stride(): number {
    return this.view.width + this.margin;
  }

  /** +1 when the next screen is to the right, -1 when it is to the left. */
  private get sign(): number {
    return this.direction === 'rtl' ? -1 : 1;
  }

  private clearAllCurls(): void {
    this.progCurls.length = 0;
    this.interactiveCurl = null;
  }

  private hasActiveCurl(): boolean {
    return this.interactiveCurl !== null || this.progCurls.length > 0;
  }

  // --- Layout ---

  private rebuildViews(): void {
    const cropOf = (page: number) => this.cropLayout.effectiveCrop(page);
    this.continuous = new ContinuousView(
      this.rows,
      this.widths,
      this.heights,
      PAGE_GAP_PT,
      cropOf,
    );
    this.paginated = new PaginatedView(this.rows, this.widths, this.heights, cropOf);
  }

  private relayout(): void {
    const plan = planSpreads(this.spreads, this.hints.pageLayout, this.hints.direction);
    this.direction = plan.direction;
    this.rows = this.cropLayout.rebuildForPlan(plan).rows;
    this.rebuildViews();
    this.moveTo(this.locator);
  }

  /** Puts the camera of the current mode at a Locator, without moving through anything. */
  private moveTo(locator: Locator): void {
    if (this.pageCount === 0) {
      return;
    }
    this.zoomAnchor = null;
    this.clearAllCurls();
    this.keyHold = null;
    this.wheelRiffle = null;
    if (this.mode.kind === 'continuous') {
      const scale = this.continuousScale(this.zoom);
      const position = this.continuous.positionOf(locator, scale, this.view);
      this.topPt = position.topPt;
      this.targetTopPt = position.topPt;
      this.leftPt = position.leftPt;
      // Being put somewhere is not moving there.
      this.lastFrameTopPt = position.topPt;
      this.velocityPt = 0;
    } else {
      this.screen = this.paginated.screenOf(locator.page);
      this.strip.snap(this.screen * this.stride);
      const scale = this.screenScale(this.screen, this.zoom);
      this.pan = this.paginated.panFor(locator, scale, this.view);
    }
  }

  private continuousScale(zoom: number): number {
    return this.continuous.scaleFor(this.view, this.options.comfortableScale, zoom, this.margin);
  }

  private screenScale(screen: number, zoom: number): number {
    return this.paginated.scaleOf(screen, this.view, this.margin, zoom);
  }

  resize(width: number, height: number): void {
    this.view.width = Math.max(1, width);
    this.view.height = Math.max(1, height);
    this.moveTo(this.locator);
  }

  // --- The state machine ---

  /** Switches mode, keeping the position. Paginated reading gets back its page turn preference. */
  setMode(kind: ModeKind): void {
    if (kind === this.mode.kind) {
      return;
    }
    this.endGestures();
    this.mode =
      kind === 'continuous'
        ? { kind: 'continuous' }
        : { kind: 'paginated', animate: this.animates };
    this.moveTo(this.locator);
  }

  /** Sets the page turn preference, which only paginated reading has a use for. */
  setAnimation(on: boolean): void {
    this.animationPreference = on;
    this.applyAnimation();
  }

  /**
   * Sets the page-turn style (`'curl' | 'slide' | 'none'`).
   */
  setPageTurnStyle(style: PageTurnStyle, animationPreference?: boolean): void {
    if (style === 'curl' || style === 'slide') {
      this.turnStyle = style;
      this.animationPreference = animationPreference ?? true;
    } else if (animationPreference !== undefined) {
      this.animationPreference = animationPreference;
    } else if (!this.reducedMotion) {
      this.animationPreference = false;
    }
    this.applyAnimation();
  }

  /** Effective `PageTurnStyle` right now (`'none'` in continuous mode or under reduced motion). */
  get effectivePageTurnStyle(): PageTurnStyle {
    return this.mode.kind === 'paginated' && this.animates ? this.turnStyle : 'none';
  }

  /** Chosen `PageTurnStyle` ignoring reduced motion and continuous mode. */
  get preferredPageTurnStyle(): PageTurnStyle {
    return this.animationPreference ? this.turnStyle : 'none';
  }

  /** Holds every page turn still, or lets them move again as the preference says. */
  setReducedMotion(on: boolean): void {
    this.reducedMotion = on;
    this.applyAnimation();
  }

  private applyAnimation(): void {
    if (this.mode.kind === 'paginated') {
      this.mode = { kind: 'paginated', animate: this.animates };
      if (!this.animates || this.turnStyle !== 'curl') {
        this.abortCurlToCurrentScreen();
      }
      if (!this.animates) {
        this.strip.snap(this.screen * this.stride);
      }
    } else {
      this.clearAllCurls();
    }
  }

  private abortCurlToCurrentScreen(): void {
    if (this.hasActiveCurl()) {
      this.clearAllCurls();
      this.strip.snap(this.screen * this.stride);
    }
  }

  setSpreads(setting: SpreadsSetting): void {
    if (setting !== this.spreads) {
      this.spreads = setting;
      this.relayout();
    }
  }

  /** Whether non-destructive Smart Auto-Crop is currently active. */
  get autoCrop(): boolean {
    return this.cropLayout.autoCrop;
  }

  /**
   * Toggles non-destructive Smart Auto-Crop live while preserving the current canonical `locator`
   * (`{ page, u, v }`), returning the page indices whose effective `CropBox` changed.
   */
  setAutoCrop(on: boolean): number[] {
    if (this.pendingLazyCrops.length > 0) {
      this.cropLayout.updateCrops(this.pendingLazyCrops.splice(0));
    }
    if (on === this.cropLayout.autoCrop) {
      return [];
    }
    const changed = this.cropLayout.setAutoCrop(on);
    this.rows = this.cropLayout.rows;
    this.rebuildViews();
    this.moveTo(this.locator);
    return changed;
  }

  /**
   * Applies incremental background `CropBox` updates smoothly without ever jumping back to page 0
   * or interrupting an in-flight physical page curl or drag gesture.
   */
  updatePageCrops(crops: readonly PageCropEntry[]): number[] {
    if (crops.length === 0) {
      return [];
    }
    if (!this.cropLayout.autoCrop) {
      return this.cropLayout.updateCrops(crops);
    }
    const midPaginatedMotion =
      this.mode.kind === 'paginated' &&
      (this.hasActiveCurl() || this.dragging !== null || !this.strip.atRest);
    if (midPaginatedMotion) {
      this.pendingLazyCrops.push(...crops);
      return [];
    }
    return this.applyLazyCrops(crops);
  }

  private applyLazyCrops(crops: readonly PageCropEntry[]): number[] {
    const anchor = this.locator;
    const scrollDeltaPt = this.targetTopPt - this.topPt;
    const changed = this.cropLayout.updateCrops(crops);
    if (changed.length === 0) {
      return [];
    }
    this.rows = this.cropLayout.rows;
    this.rebuildViews();
    if (this.pageCount === 0) {
      return changed;
    }
    if (this.mode.kind === 'continuous') {
      const scale = this.continuousScale(this.zoom);
      const pos = this.continuous.positionOf(anchor, scale, this.view);
      this.topPt = pos.topPt;
      this.targetTopPt = clamp(
        pos.topPt + scrollDeltaPt,
        0,
        this.continuous.maxTopPt(scale, this.view),
      );
      this.leftPt = pos.leftPt;
      this.lastFrameTopPt = this.topPt;
    } else {
      this.screen = this.paginated.screenOf(anchor.page);
      this.strip.snap(this.screen * this.stride);
      const scale = this.screenScale(this.screen, this.zoom);
      this.pan = this.paginated.panFor(anchor, scale, this.view);
    }
    return changed;
  }

  /** Zooms to a factor over what fits, keeping the point under `anchor` where it is. */
  setZoom(zoom: number, now: number, anchor?: { x: number; y: number }, smooth = true): void {
    const target = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    if (target === this.zoomTarget) {
      return;
    }
    this.keyHold = null;
    this.wheelRiffle = null;
    this.abortCurlToCurrentScreen();
    const at = anchor ?? { x: this.view.width / 2, y: this.view.height / 2 };
    if (this.zoomAnchor === null || this.zoomAnchor.x !== at.x || this.zoomAnchor.y !== at.y) {
      this.zoomAnchor = { x: at.x, y: at.y, locator: this.locatorUnder(at.x, at.y) };
    }
    this.zoomTarget = target;
    this.zoomChangedAt = now;
    this.zoomSmooth = smooth;
    if (!smooth) {
      this.applyZoom(target);
    }
  }

  get zoomFactor(): number {
    return this.zoomTarget;
  }

  /** Fits the current page either wholly inside the viewport (`'page'`) or to viewport/column width (`'width'`). */
  fit(target: 'page' | 'width', now: number): void {
    if (this.pageCount === 0) {
      return;
    }
    if (target === 'page') {
      if (this.mode.kind === 'paginated') {
        this.setZoom(1, now);
        return;
      }
      const page = clamp(this.locator.page, 0, this.pageCount - 1);
      const availW = Math.max(1, this.view.width - 2 * this.margin);
      const availH = Math.max(1, this.view.height - 2 * this.margin);
      const fitScale = Math.min(availW / Math.max(1, this.widths[page]), availH / Math.max(1, this.heights[page]));
      const base = Math.max(1e-6, this.continuousScale(1));
      this.setZoom(fitScale / base, now);
      return;
    }
    if (this.mode.kind === 'continuous') {
      this.setZoom(1, now);
      return;
    }
    const page = clamp(this.locator.page, 0, this.pageCount - 1);
    const availW = Math.max(1, this.view.width - 2 * this.margin);
    const fitScale = availW / Math.max(1, this.widths[page]);
    const base = Math.max(1e-6, this.screenScale(this.screen, 1));
    this.setZoom(fitScale / base, now);
  }

  // --- Navigation ---

  /** Turns one screen in reading order: +1 is the next one. */
  turn(step: 1 | -1, now?: number): void {
    if (this.mode.kind === 'continuous') {
      const scale = this.continuousScale(this.zoom);
      const screenPt = (this.view.height - LINE_CSS_PX * this.dpr) / scale;
      this.scrollContinuous(step * screenPt, true);
      return;
    }
    this.goToScreen(this.screen + step, now);
  }

  /**
   * Begins holding a directional turn key (`+1` forward, `-1` backward): immediately turns 1 page
   * and, if held past `220 ms`, accelerates exponentially up to `13.0` pages/sec.
   */
  turnHoldStart(step: 1 | -1, now?: number): void {
    const at = this.resolveTime(now);
    this.wheelRiffle = null;
    if (this.mode.kind === 'continuous') {
      this.keyHold = null;
      this.turn(step, at);
      return;
    }
    if (this.rows.length === 0) {
      this.keyHold = null;
      return;
    }
    const firstTarget = clamp(this.screen + step, 0, this.rows.length - 1);
    if (firstTarget === this.screen) {
      this.keyHold = null;
      return;
    }
    this.goToScreen(firstTarget, at);
    const canContinue = clamp(this.screen + step, 0, this.rows.length - 1) !== this.screen;
    this.keyHold = canContinue
      ? {
          step,
          startedAt: at,
          lastTickAt: at,
          // Pre-prime so ~115 ms after the 220 ms hold gate the 2nd leaf launches while leaf #1 is ~75% across.
          accumulator: 0.72,
          currentRate: 0,
        }
      : null;
  }

  /**
   * Stops an active key-hold riffle without advancing any extra pages beyond the turn already
   * started, softly cushioning any in-flight programmatic leaf(ves) onto the current page.
   */
  turnHoldStop(_now?: number): void {
    this.keyHold = null;
    for (const leaf of this.progCurls) {
      if (leaf.durationMs < 300 && leaf.durationMs > 0) {
        const progress = clamp(leaf.elapsedMs / leaf.durationMs, 0, 1);
        const softDuration = 300;
        leaf.durationMs = softDuration;
        leaf.elapsedMs = progress * softDuration;
      }
    }
  }

  /** Whether a key-hold or wheel riffle is waiting to emit further turns on upcoming frames. */
  hasPendingRiffle(): boolean {
    return (
      this.keyHold !== null ||
      (this.wheelRiffle !== null && this.wheelRiffle.pendingTurns >= 1)
    );
  }

  /** Shows a point of a page, as fractions of the page as shown, a little below the top. */
  goToPoint(page: number, u: number, v: number): void {
    const target = clamp(page, 0, this.pageCount - 1);
    this.locator = { page: target, u: clamp(u, 0, 1), v: clamp(v - 0.04, 0, 1) };
    this.moveTo(this.locator);
  }

  goToPage(page: number): void {
    const target = clamp(page, 0, this.pageCount - 1);
    this.locator = { page: target, u: 0, v: 0 };
    this.moveTo(this.locator);
  }

  private resolveTime(now?: number): number {
    if (now !== undefined && Number.isFinite(now)) {
      return now;
    }
    // Never the last frame's time: once the loop has parked, that is a moment from before the
    // pause, and a turn or a key hold anchored there would start already seconds old.
    return performance.now();
  }

  private goToScreen(
    screen: number,
    now?: number,
    allowProgrammaticCurl = true,
    options?: { riffleRate?: number },
  ): void {
    if (this.rows.length === 0 || this.mode.kind !== 'paginated') {
      return;
    }
    const target = clamp(screen, 0, this.rows.length - 1);
    const prevScreen = this.screen;
    const delta = target - prevScreen;
    this.screen = target;
    this.pan = { x: 0, y: 0 };
    this.locator = { page: this.rows[target].pages[0], u: 0, v: 0 };

    const riffleRate = options?.riffleRate;

    if (
      allowProgrammaticCurl &&
      this.mode.animate &&
      this.turnStyle === 'curl' &&
      Math.abs(delta) === 1 &&
      this.panRange().x === 0
    ) {
      const at = this.resolveTime(now);
      while (this.recentTurnTimes.length > 0 && at - this.recentTurnTimes[0] > RAPID_TURN_WINDOW_MS) {
        this.recentTurnTimes.shift();
      }
      this.recentTurnTimes.push(at);

      const direction: CurlDirection = delta > 0 ? 'forward' : 'backward';
      const frame = this.resolveCurlSheetFrame(prevScreen, target, direction);
      const targetPage = this.rows[target].pages[0] ?? target;

      const speedNorm =
        riffleRate !== undefined
          ? clamp((riffleRate - 2.0) / (KEY_HOLD_MAX_RATE - 2.0), 0, 1)
          : this.recentTurnTimes.length > RAPID_TURN_THRESHOLD
            ? 0.55
            : 0;
      const windVariant = windVariantForTurn(targetPage, this.turnSeq++, speedNorm);

      let durationMs: number;
      if (riffleRate !== undefined && riffleRate > 0) {
        // Scale leaf duration smoothly with rate (`clamp(1.45 / rate, 0.145, 0.43)` s), capped at
        // `1.92 / rate` s so the next riffle tick always arrives past `progress >= 0.50`!
        const baseSec = clamp(1.45 / riffleRate, 0.145, 0.43);
        const maxForOverlapMs = Math.max(145, (1.92 / riffleRate) * 1000);
        durationMs = clamp(baseSec * 1000 * windVariant.durationScale, 145, Math.min(430, maxForOverlapMs));
      } else if (this.recentTurnTimes.length > RAPID_TURN_THRESHOLD) {
        durationMs = clamp(FAST_CUT_CURL_DURATION_MS * windVariant.durationScale, 120, 145);
      } else {
        durationMs = clamp(PROGRAMMATIC_CURL_DURATION_MS * windVariant.durationScale, 360, 452);
      }

      this.interactiveCurl = null;

      // Maintain at most 2 simultaneous leaves in flight (oldest/upper at [0], newest/lower at [1]).
      if (
        this.progCurls.length > 0 &&
        this.progCurls[this.progCurls.length - 1].direction !== direction
      ) {
        this.progCurls.length = 0;
      }
      while (this.progCurls.length >= 2) {
        this.progCurls.shift();
      }
      if (this.progCurls.length === 1) {
        const prevLeaf = this.progCurls[0];
        const prevProgress =
          prevLeaf.durationMs > 0 ? prevLeaf.elapsedMs / prevLeaf.durationMs : 1;
        if (prevProgress < CURL_OVERLAY_PROMOTE_PROGRESS) {
          // Single rapid cut before 50%: finalize the earlier sheet cleanly instead of stacking early.
          this.progCurls.length = 0;
        } else {
          const prevRemainingMs = Math.max(0, prevLeaf.durationMs - prevLeaf.elapsedMs);
          durationMs = Math.max(durationMs, Math.min(430, prevRemainingMs * 1.75));
        }
      }

      this.progCurls.push({
        kind: 'programmatic',
        fromScreen: prevScreen,
        toScreen: target,
        direction,
        isSpread: frame.isSpread,
        aspect: frame.aspect,
        elapsedMs: 0,
        durationMs,
        windVariant,
        geometry: evaluateProgrammaticCurl(
          0,
          frame.aspect,
          frame.isSpread,
          direction,
          this.direction === 'rtl',
          windVariant,
        ),
      });

      this.strip.target = target * this.stride;
      return;
    }

    this.clearAllCurls();
    if (this.mode.animate) {
      // Retargeting keeps the velocity, so turning again mid-slide continues smoothly.
      this.strip.target = target * this.stride;
      if (riffleRate !== undefined && riffleRate > 3 && delta !== 0) {
        const minSpeed = delta * this.stride * Math.min(riffleRate * 0.85, 10);
        if (Math.sign(minSpeed) === Math.sign(delta) && Math.abs(this.strip.velocity) < Math.abs(minSpeed)) {
          this.strip.velocity = minSpeed;
        }
      }
    } else {
      this.strip.snap(target * this.stride);
    }
  }

  // --- Input ---

  wheel(input: WheelEventInput): void {
    const source = this.wheelClassifier.classify(input);
    const unit =
      input.deltaMode === 1 ? LINE_CSS_PX : input.deltaMode === 2 ? this.view.height / this.dpr : 1;
    const dx = input.deltaX * unit * this.dpr;
    const dy = input.deltaY * unit * this.dpr;

    if (input.ctrlKey) {
      // A pinch on a trackpad arrives as a wheel with Ctrl held, and follows the fingers exactly.
      const factor = ZOOM_NOTCH ** (-dy / (100 * this.dpr));
      const anchor = { x: input.x, y: input.y };
      this.setZoom(this.zoomTarget * factor, input.timeMs, anchor, source === 'mouse');
      return;
    }
    if (this.mode.kind === 'continuous') {
      const scale = this.continuousScale(this.zoom);
      this.scrollContinuous(dy / scale, source === 'mouse');
      if (dx !== 0) {
        const max = this.continuous.maxLeftPt(scale, this.view);
        this.leftPt = clamp(this.leftPt + dx / scale, 0, max);
        this.updateContinuousLocator();
      }
      return;
    }
    this.paginatedWheel(dx, dy, source, input.timeMs);
  }

  private scrollContinuous(deltaPt: number, smooth: boolean): void {
    const scale = this.continuousScale(this.zoom);
    const max = this.continuous.maxTopPt(scale, this.view);
    this.targetTopPt = clamp(this.targetTopPt + deltaPt, 0, max);
    if (!smooth) {
      this.topPt = this.targetTopPt;
      this.updateContinuousLocator();
    }
  }

  private panRange(): Pan {
    const scale = this.screenScale(this.screen, this.zoom);
    return this.paginated.panRange(this.screen, scale, this.view);
  }

  private swipeLength(): number {
    return INSTANT_SWIPE_CSS_PX * this.dpr;
  }

  private paginatedWheel(dx: number, dy: number, source: WheelSource, now: number): void {
    const range = this.panRange();
    const hasPanOverflow = range.x > 0 || range.y > 0;
    if (Math.abs(dx) > Math.abs(dy)) {
      if (range.x > 0) {
        this.wheelRiffle = null;
        this.pan = { x: clamp(this.pan.x + dx, 0, range.x), y: this.pan.y };
        this.updatePaginatedLocator();
      } else if (hasPanOverflow) {
        this.wheelRiffle = null;
      } else {
        this.swipeBy(this.sign * dx, now);
      }
      return;
    }
    if (dy === 0) {
      return;
    }
    // Inviolable invariant: when pan overflow exists (`range.y > 0 || range.x > 0`), wheel pans
    // normally and never enters exponential wheel riffle.
    if (hasPanOverflow) {
      this.wheelRiffle = null;
      const canPanY = dy > 0 ? this.pan.y < range.y : this.pan.y > 0;
      if (range.y > 0 && canPanY) {
        this.pan = { x: this.pan.x, y: clamp(this.pan.y + dy, 0, range.y) };
        this.updatePaginatedLocator();
        return;
      }
      if (range.x > 0 && dx !== 0) {
        this.pan = { x: clamp(this.pan.x + dx, 0, range.x), y: this.pan.y };
        this.updatePaginatedLocator();
        return;
      }
      if (source === 'mouse') {
        if (now - this.lastNotchTurn >= NOTCH_TURN_INTERVAL_MS) {
          this.lastNotchTurn = now;
          this.goToScreen(this.screen + (dy > 0 ? 1 : -1), now);
        }
        return;
      }
      const swipe = this.continueSwipe(now);
      swipe.travelled += dy;
      if (!swipe.turned && Math.abs(swipe.travelled) > this.swipeLength()) {
        swipe.turned = true;
        this.goToScreen(swipe.start + (dy > 0 ? 1 : -1), now);
      }
      return;
    }

    if (source === 'mouse') {
      this.handleMousePaginatedWheel(dy, now);
      return;
    }

    // Trackpad in paginated mode without pan overflow: 1 deliberate swipe = 1 turn, while rapid
    // repeated flings feed exponential wheel riffle smoothly.
    const swipe = this.continueSwipe(now);
    swipe.travelled += dy;
    const threshold = this.swipeLength();
    if (!swipe.turned && Math.abs(swipe.travelled) > threshold) {
      swipe.turned = true;
      const step: 1 | -1 = dy > 0 ? 1 : -1;
      this.goToScreen(swipe.start + step, now);
    } else if (swipe.turned && Math.abs(swipe.travelled) > threshold * 2.6) {
      swipe.travelled = Math.sign(swipe.travelled) * threshold * 1.2;
      this.feedWheelBurst(dy > 0 ? 1 : -1, 0.9, now);
    }
  }

  private handleMousePaginatedWheel(dy: number, now: number): void {
    const step: 1 | -1 = dy > 0 ? 1 : -1;
    const notches = clamp(Math.abs(dy) / (100 * this.dpr), 0.35, 4.0);
    const wr = this.wheelRiffle;

    if (wr === null || wr.step !== step || now - wr.lastInputAt > 260) {
      this.wheelRiffle = {
        step,
        burst: notches,
        rate: 2.4,
        pendingTurns: 0,
        nonCurlAccumMs: 0,
        lastInputAt: now,
        lastStepAt: now,
      };
      if (now - this.lastNotchTurn >= NOTCH_TURN_INTERVAL_MS || (wr !== null && wr.step !== step)) {
        this.lastNotchTurn = now;
        this.goToScreen(this.screen + step, now);
      }
      return;
    }

    const dtSec = Math.max(0, (now - wr.lastInputAt) / 1000);
    const decayed = wr.burst * Math.exp(-dtSec / 0.24);
    const nextBurst = Math.min(8.0, decayed + notches);
    wr.burst = nextBurst;
    wr.lastInputAt = now;

    // Deliberate individual notches (`>= 175 ms` apart, `nextBurst < 1.75`) turn strictly 1 page.
    if (nextBurst < 1.75) {
      if (now - this.lastNotchTurn >= NOTCH_TURN_INTERVAL_MS) {
        this.lastNotchTurn = now;
        this.goToScreen(this.screen + step, now);
      }
      return;
    }

    this.feedWheelBurst(step, notches, now);
  }

  private feedWheelBurst(step: 1 | -1, notches: number, now: number): void {
    let wr = this.wheelRiffle;
    if (wr === null || wr.step !== step) {
      wr = {
        step,
        burst: 1.8 + notches,
        rate: 3.2,
        pendingTurns: 0,
        nonCurlAccumMs: 0,
        lastInputAt: now,
        lastStepAt: now,
      };
      this.wheelRiffle = wr;
    }
    const excess = Math.max(0, wr.burst - 1.5);
    wr.rate = Math.min(KEY_HOLD_MAX_RATE, 2.5 * Math.exp(0.38 * excess));
    const gain = Math.min(3.2, 0.88 * Math.exp(0.26 * excess)) * notches;
    wr.pendingTurns = Math.min(12, wr.pendingTurns + gain);
    wr.lastInputAt = now;

    if (this.canEmitNextWheelTurn(now) && wr.pendingTurns >= 1) {
      wr.pendingTurns -= 1;
      this.lastNotchTurn = now;
      this.goToScreen(this.screen + step, now, true, { riffleRate: wr.rate });
    }
  }

  private canEmitNextWheelTurn(_now: number): boolean {
    if (this.mode.kind !== 'paginated') {
      return false;
    }
    if (!this.mode.animate) {
      return true;
    }
    if (this.turnStyle === 'curl') {
      if (this.progCurls.length === 0) {
        return true;
      }
      const newest = this.progCurls[this.progCurls.length - 1];
      const progress = newest.durationMs > 0 ? newest.elapsedMs / newest.durationMs : 1;
      return progress >= 0.52;
    }
    return true;
  }

  /** The swipe in progress, or a new one if the last ended long enough ago. */
  private continueSwipe(now: number): Swipe {
    if (this.swipe === null || now - this.swipe.lastTime > SWIPE_GAP_MS) {
      this.swipe = { start: this.screen, travelled: 0, lastTime: now, turned: false };
      this.swipeVelocity.reset(now, 0);
    }
    this.swipe.lastTime = now;
    return this.swipe;
  }

  /** A sideways trackpad swipe: the strip follows it exactly, and settles when it stops. */
  private swipeBy(along: number, now: number): void {
    const swipe = this.continueSwipe(now);
    swipe.travelled += along;
    this.swipeVelocity.add(now, swipe.travelled);
    if (this.mode.kind !== 'paginated') {
      return;
    }
    if (!this.mode.animate || this.turnStyle === 'curl') {
      if (!swipe.turned && Math.abs(swipe.travelled) > this.swipeLength()) {
        swipe.turned = true;
        this.goToScreen(swipe.start + Math.sign(swipe.travelled), now);
      }
      return;
    }
    // One page per gesture, so momentum cannot fling through several.
    const travelled = clamp(swipe.travelled, -this.stride, this.stride);
    this.strip.snap(swipe.start * this.stride + travelled);
  }

  private endSwipe(now: number): void {
    const swipe = this.swipe;
    if (swipe === null || now - swipe.lastTime <= SWIPE_GAP_MS) {
      return;
    }
    this.swipe = null;
    const animated = this.mode.kind === 'paginated' && this.mode.animate;
    if (animated && !swipe.turned && this.strip.atRest) {
      this.release(this.swipeVelocity.speed(swipe.lastTime), swipe.start);
    }
  }

  pointerDown(x: number, y: number, now: number): void {
    this.keyHold = null;
    this.wheelRiffle = null;
    this.dragging = {
      pointerX: x,
      pointerY: y,
      strip: this.strip.position,
      pan: { ...this.pan },
      topPt: this.topPt,
      leftPt: this.leftPt,
      turned: false,
    };
    this.dragVelocity.reset(now, 0);
    // A finger catches a sliding page exactly where it is.
    this.strip.snap(this.strip.position);
  }

  pointerMove(x: number, y: number, now: number): void {
    const drag = this.dragging;
    if (drag === null) {
      return;
    }
    const dx = x - drag.pointerX;
    const dy = y - drag.pointerY;
    if (this.mode.kind === 'continuous') {
      const scale = this.continuousScale(this.zoom);
      this.topPt = clamp(drag.topPt - dy / scale, 0, this.continuous.maxTopPt(scale, this.view));
      this.targetTopPt = this.topPt;
      const maxLeft = this.continuous.maxLeftPt(scale, this.view);
      this.leftPt = clamp(drag.leftPt - dx / scale, 0, maxLeft);
      this.updateContinuousLocator();
      return;
    }
    const range = this.panRange();
    if (range.x > 0 || range.y > 0) {
      this.pan = { x: clamp(drag.pan.x - dx, 0, range.x), y: clamp(drag.pan.y - dy, 0, range.y) };
      this.updatePaginatedLocator();
      return;
    }
    const along = -this.sign * dx;
    this.dragVelocity.add(now, along);
    if (this.mode.animate) {
      // Exactly under the finger, one screen either way at most.
      this.strip.snap(drag.strip + clamp(along, -this.stride, this.stride));
    } else if (!drag.turned && Math.abs(along) > this.swipeLength()) {
      drag.turned = true;
      this.goToScreen(this.screen + Math.sign(along));
    }
  }

  pointerUp(now: number): void {
    const drag = this.dragging;
    this.dragging = null;
    if (drag === null || this.mode.kind !== 'paginated' || !this.mode.animate || drag.turned) {
      return;
    }
    this.release(this.dragVelocity.speed(now), this.screen);
  }

  /** Lets go of the strip: on to the next screen if it went far or fast enough, back if not. */
  private release(speed: number, from: number): void {
    const displacement = this.strip.position - from * this.stride;
    const fling = FLING_CSS_PX_PER_S * this.dpr;
    let step = 0;
    if (Math.abs(speed) > fling) {
      step = Math.sign(speed);
    } else if (Math.abs(displacement) > SWIPE_COMMIT_FRACTION * this.stride) {
      step = Math.sign(displacement);
    }
    this.goToScreen(from + step, undefined, false);
    // The page carries on at the speed it was let go with.
    this.strip.velocity = speed;
  }

  private endGestures(): void {
    this.dragging = null;
    this.swipe = null;
    this.keyHold = null;
    this.wheelRiffle = null;
    this.abortCurlToCurrentScreen();
  }

  /** Whether the current paginated screen overflows viewport bounds and therefore pans on drag. */
  canPanCurrentScreen(): boolean {
    if (this.mode.kind !== 'paginated' || this.pageCount === 0) {
      return false;
    }
    const range = this.panRange();
    return range.x > 0 || range.y > 0;
  }

  /**
   * Computes outer-margin drag hit zones (`min(84px, 16% of page width)`) in device pixels when
   * paginated `'curl'` is active without horizontal pan overflow; otherwise `null`.
   */
  curlZones(): CurlZones | null {
    if (
      this.pageCount === 0 ||
      this.mode.kind !== 'paginated' ||
      this.effectivePageTurnStyle !== 'curl' ||
      this.panRange().x > 0
    ) {
      return null;
    }
    const row = this.rows[this.screen];
    if (row === undefined) {
      return null;
    }
    this.curlScratch.clear();
    this.placeScreenAt(this.screen, this.curlScratch);
    if (this.curlScratch.count === 0) {
      return null;
    }

    let leftIdx = 0;
    let rightIdx = 0;
    let minLeft = Number.POSITIVE_INFINITY;
    let maxRight = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < this.curlScratch.count; i++) {
      const page = this.curlScratch.pages[i];
      const scale = this.curlScratch.scales[i];
      const x = this.curlScratch.x[i];
      const right = x + this.widths[page] * scale;
      if (x < minLeft) {
        minLeft = x;
        leftIdx = i;
      }
      if (right > maxRight) {
        maxRight = right;
        rightIdx = i;
      }
    }

    const hasLeftOuter = row.slots.length === 1 || row.slots[0] !== BLANK;
    const hasRightOuter = row.slots.length === 1 || row.slots[1] !== BLANK;
    const maxBandPx = CURL_MARGIN_MAX_CSS_PX * this.dpr;

    let leftBand: CurlZoneBand | null = null;
    if (hasLeftOuter) {
      const lp = this.curlScratch.pages[leftIdx];
      const ls = this.curlScratch.scales[leftIdx];
      const lw = this.widths[lp] * ls;
      const lh = this.heights[lp] * ls;
      const lx = Math.round(this.curlScratch.x[leftIdx]);
      const ly = Math.round(this.curlScratch.y[leftIdx]);
      const bandW = Math.min(maxBandPx, CURL_MARGIN_WIDTH_FRACTION * lw);
      leftBand = {
        minX: Math.round(lx),
        maxX: Math.round(lx + bandW),
        minY: Math.round(ly),
        maxY: Math.round(ly + lh),
      };
    }

    let rightBand: CurlZoneBand | null = null;
    if (hasRightOuter) {
      const rp = this.curlScratch.pages[rightIdx];
      const rs = this.curlScratch.scales[rightIdx];
      const rw = this.widths[rp] * rs;
      const rh = this.heights[rp] * rs;
      const rx = Math.round(this.curlScratch.x[rightIdx]);
      const ry = Math.round(this.curlScratch.y[rightIdx]);
      const rightEdge = rx + rw;
      const bandW = Math.min(maxBandPx, CURL_MARGIN_WIDTH_FRACTION * rw);
      rightBand = {
        minX: Math.round(rightEdge - bandW),
        maxX: Math.round(rightEdge),
        minY: Math.round(ry),
        maxY: Math.round(ry + rh),
      };
    }

    const canForward = this.screen + 1 < this.rows.length;
    const canBackward = this.screen - 1 >= 0;
    const isRtl = this.direction === 'rtl';

    return {
      forward: canForward ? (isRtl ? leftBand : rightBand) : null,
      backward: canBackward ? (isRtl ? rightBand : leftBand) : null,
    };
  }

  private resolveCurlSheetFrame(
    fromScreen: number,
    _toScreen: number,
    direction: CurlDirection,
  ): {
    isSpread: boolean;
    mirrorX: boolean;
    spineX: number;
    topY: number;
    pageWidth: number;
    pageHeight: number;
    aspect: number;
  } {
    const currRow = this.rows[fromScreen];
    const mirrorX = isCurlMirroredX(direction, this.direction === 'rtl');

    this.curlScratch.clear();
    this.placeScreenAt(fromScreen, this.curlScratch);

    let targetPage = currRow.pages[0] ?? 0;
    let isSpread = false;
    if (currRow.slots.length > 1) {
      const preferredSlot = mirrorX ? 0 : 1;
      if (currRow.slots[preferredSlot] !== BLANK) {
        targetPage = currRow.slots[preferredSlot];
        isSpread = true;
      } else {
        targetPage = currRow.pages[0] ?? 0;
        isSpread = false;
      }
    }

    let vpX = 0;
    let vpY = 0;
    let vpW = Math.max(1, this.view.width * 0.8);
    let vpH = Math.max(1, this.view.height * 0.9);
    let minTopY = Number.POSITIVE_INFINITY;
    let maxSlotH = 0;
    for (let i = 0; i < this.curlScratch.count; i++) {
      const p = this.curlScratch.pages[i];
      const s = this.curlScratch.scales[i];
      const py = Math.round(this.curlScratch.y[i]);
      const ph = Math.max(1, this.heights[p] * s);
      if (py < minTopY) {
        minTopY = py;
      }
      if (ph > maxSlotH) {
        maxSlotH = ph;
      }
      if (p === targetPage) {
        vpX = Math.round(this.curlScratch.x[i]);
        vpY = py;
        vpW = Math.max(1, this.widths[p] * s);
        vpH = ph;
      }
    }
    if (isSpread && Number.isFinite(minTopY) && maxSlotH > 0) {
      vpY = minTopY;
      vpH = maxSlotH;
    }

    return {
      isSpread,
      mirrorX,
      spineX: mirrorX ? vpX + vpW : vpX,
      topY: vpY,
      pageWidth: vpW,
      pageHeight: vpH,
      aspect: vpW / vpH,
    };
  }

  /**
   * Starts an interactive margin page-curl drag if `(x, y)` lies inside the forward or backward
   * outer-margin band of the current paginated screen. Anchors `grab` at `(a, clamp(py, 0.04, 0.96))`
   * and records `grabOffsetX` so initial lift starts with strictly `0 px` jump.
   */
  pointerCurlStart(x: number, y: number, now: number): boolean {
    const zones = this.curlZones();
    if (zones === null) {
      return false;
    }
    const tolerance = 8 * this.dpr;
    const inBand = (band: CurlZoneBand | null): boolean =>
      band !== null &&
      x >= band.minX - tolerance &&
      x <= band.maxX + tolerance &&
      y >= band.minY - tolerance &&
      y <= band.maxY + tolerance;

    let direction: CurlDirection | null = null;
    if (inBand(zones.forward)) {
      direction = 'forward';
    } else if (inBand(zones.backward)) {
      direction = 'backward';
    }
    if (direction === null) {
      return false;
    }

    this.dragging = null;
    this.swipe = null;
    this.keyHold = null;
    this.wheelRiffle = null;
    this.abortCurlToCurrentScreen();

    const fromScreen = this.screen;
    const toScreen = fromScreen + (direction === 'forward' ? 1 : -1);
    if (toScreen < 0 || toScreen >= this.rows.length) {
      return false;
    }

    const frame = this.resolveCurlSheetFrame(fromScreen, toScreen, direction);
    const startQx = (frame.mirrorX ? frame.spineX - x : x - frame.spineX) / frame.pageHeight;
    const startQy = (y - frame.topY) / frame.pageHeight;
    const grab: Point2D = {
      x: frame.aspect,
      y: clamp(startQy, 0.04, 0.96),
    };
    const grabOffsetX = Math.max(0, frame.aspect - startQx);
    const grabOffsetY = grab.y - startQy;
    const geometry = computeCurlGeometry(
      grab,
      grab,
      frame.aspect,
      frame.isSpread,
      direction,
      this.direction === 'rtl',
    );

    this.curlVelocityScreenX.reset(now, x / frame.pageHeight);
    this.curlVelocityCanonY.reset(now, startQy);
    this.interactiveCurl = {
      kind: 'drag',
      fromScreen,
      toScreen,
      direction,
      isSpread: frame.isSpread,
      mirrorX: frame.mirrorX,
      spineX: frame.spineX,
      topY: frame.topY,
      pageHeight: frame.pageHeight,
      aspect: frame.aspect,
      grab,
      pointerStart: { x: startQx, y: startQy },
      grabOffsetX,
      grabOffsetY,
      rawTarget: { x: grab.x, y: grab.y },
      smoothTarget: { x: grab.x, y: grab.y },
      smoothVel: { x: 0, y: 0 },
      lastSmoothAt: now,
      geometry,
    };
    return true;
  }

  private computeRelativeDesiredTarget(
    c: Extract<InteractiveCurlState, { kind: 'drag' }>,
    x: number,
    y: number,
  ): { localPointer: Point2D; constrainedRaw: Point2D } {
    const qx = (c.mirrorX ? c.spineX - x : x - c.spineX) / c.pageHeight;
    const qy = (y - c.topY) / c.pageHeight;
    const pulledX = Math.max(0, c.pointerStart.x - qx);
    const leadIn = smoothstep01(pulledX / Math.max(1e-5, CURL_LEAD_IN_FRACTION * c.aspect));
    const desiredTarget: Point2D = {
      x: qx + (1 - leadIn) * c.grabOffsetX,
      y: qy + (1 - leadIn) * c.grabOffsetY,
    };
    return {
      localPointer: { x: qx, y: qy },
      constrainedRaw: constrainCurlTarget(c.grab, desiredTarget, c.aspect, c.isSpread),
    };
  }

  private integrateDragSmoothTarget(
    c: Extract<InteractiveCurlState, { kind: 'drag' }>,
    dtMs: number,
    atMs: number,
  ): void {
    if (dtMs <= 0) {
      return;
    }
    const dtSec = Math.min(0.1, dtMs / 1000);
    const dx = c.rawTarget.x - c.smoothTarget.x;
    const dy = c.rawTarget.y - c.smoothTarget.y;
    const dist = Math.hypot(dx, dy);

    let nextSmooth: Point2D;
    let nextVel: Point2D;
    if (dist <= CURL_SMOOTH_EPSILON) {
      nextSmooth = { x: c.rawTarget.x, y: c.rawTarget.y };
      nextVel = { x: 0, y: 0 };
    } else {
      const alpha = 1 - Math.exp(-dtSec / CURL_SMOOTH_TAU_SEC);
      const nx = c.smoothTarget.x + dx * alpha;
      const ny = c.smoothTarget.y + dy * alpha;
      const rem = Math.hypot(c.rawTarget.x - nx, c.rawTarget.y - ny);
      if (rem <= CURL_SMOOTH_EPSILON) {
        nextSmooth = { x: c.rawTarget.x, y: c.rawTarget.y };
      } else {
        nextSmooth = { x: nx, y: ny };
      }
      nextVel = {
        x: (nextSmooth.x - c.smoothTarget.x) / dtSec,
        y: (nextSmooth.y - c.smoothTarget.y) / dtSec,
      };
    }

    c.smoothTarget = nextSmooth;
    c.smoothVel = nextVel;
    c.lastSmoothAt = atMs;
    c.geometry = computeCurlGeometry(
      c.grab,
      c.smoothTarget,
      c.aspect,
      c.isSpread,
      c.direction,
      this.direction === 'rtl',
    );
  }

  /** Updates an active interactive margin page-curl drag to `(x, y)` in device pixels. */
  pointerCurlMove(x: number, y: number, now: number): void {
    const c = this.interactiveCurl;
    if (c === null || c.kind !== 'drag') {
      return;
    }
    const { localPointer, constrainedRaw } = this.computeRelativeDesiredTarget(c, x, y);
    this.curlVelocityScreenX.add(now, x / c.pageHeight);
    this.curlVelocityCanonY.add(now, localPointer.y);
    c.rawTarget = constrainedRaw;
    if (now > c.lastSmoothAt) {
      this.integrateDragSmoothTarget(c, now - c.lastSmoothAt, now);
    }
  }

  /**
   * Releases an interactive margin page-curl drag, committing or canceling via `shouldCommitCurl`
   * and launching the settling spring from the exact rendered `smoothTarget` and combined velocity
   * for strict C1 continuity with zero frame jump.
   */
  pointerCurlEnd(x: number, y: number, now: number): void {
    const c = this.interactiveCurl;
    if (c === null || c.kind !== 'drag') {
      return;
    }
    const { localPointer, constrainedRaw } = this.computeRelativeDesiredTarget(c, x, y);
    this.curlVelocityScreenX.add(now, x / c.pageHeight);
    this.curlVelocityCanonY.add(now, localPointer.y);
    c.rawTarget = constrainedRaw;

    const isRtl = this.direction === 'rtl';
    const rawGeometry = computeCurlGeometry(
      c.grab,
      c.rawTarget,
      c.aspect,
      c.isSpread,
      c.direction,
      isRtl,
    );
    const velocityScreenX = this.curlVelocityScreenX.speed(now);
    const velocityCanonX = c.mirrorX ? -velocityScreenX : velocityScreenX;
    const velocityCanonY = this.curlVelocityCanonY.speed(now);
    const effectiveProgress = Math.max(c.geometry.progress, rawGeometry.progress);
    const committed = shouldCommitCurl(effectiveProgress, velocityScreenX, c.direction, isRtl);

    if (committed) {
      this.screen = c.toScreen;
      this.pan = { x: 0, y: 0 };
      this.locator = { page: this.rows[c.toScreen].pages[0], u: 0, v: 0 };
      this.strip.snap(c.toScreen * this.stride);
    } else {
      this.strip.snap(c.fromScreen * this.stride);
    }

    const endX = committed
      ? c.isSpread
        ? -c.grab.x
        : -Math.max(c.grab.x, SINGLE_PAGE_EXIT_OVERSHOOT * c.aspect)
      : c.grab.x;
    const endY = c.grab.y;

    const releaseVelX = combineReleaseVelocity(c.smoothVel.x, velocityCanonX);
    const releaseVelY = combineReleaseVelocity(c.smoothVel.y, velocityCanonY);

    const springX = new Spring(c.smoothTarget.x * CURL_SPRING_SCALE, CURL_SPRING_STIFFNESS);
    springX.velocity = releaseVelX * CURL_SPRING_SCALE;
    springX.target = endX * CURL_SPRING_SCALE;

    const springY = new Spring(c.smoothTarget.y * CURL_SPRING_SCALE, CURL_SPRING_STIFFNESS);
    springY.velocity = releaseVelY * CURL_SPRING_SCALE;
    springY.target = endY * CURL_SPRING_SCALE;

    if (springX.atRest && springY.atRest) {
      this.interactiveCurl = null;
      return;
    }

    this.interactiveCurl = {
      kind: 'settling',
      fromScreen: c.fromScreen,
      toScreen: c.toScreen,
      direction: c.direction,
      committed,
      isSpread: c.isSpread,
      aspect: c.aspect,
      grab: c.grab,
      springX,
      springY,
      geometry: c.geometry,
    };
  }

  /** Smoothly cancels an active pointer curl drag (`Escape`, `pointercancel`, or window `blur`). */
  pointerCurlCancel(_now?: number): void {
    const c = this.interactiveCurl;
    if (c === null || c.kind !== 'drag') {
      return;
    }
    this.strip.snap(c.fromScreen * this.stride);
    if (c.geometry.progress < 0.005) {
      this.interactiveCurl = null;
      return;
    }
    const springX = new Spring(c.smoothTarget.x * CURL_SPRING_SCALE, CURL_SPRING_STIFFNESS);
    springX.velocity = c.smoothVel.x * CURL_SPRING_SCALE;
    springX.target = c.grab.x * CURL_SPRING_SCALE;
    const springY = new Spring(c.smoothTarget.y * CURL_SPRING_SCALE, CURL_SPRING_STIFFNESS);
    springY.velocity = c.smoothVel.y * CURL_SPRING_SCALE;
    springY.target = c.grab.y * CURL_SPRING_SCALE;
    this.interactiveCurl = {
      kind: 'settling',
      fromScreen: c.fromScreen,
      toScreen: c.toScreen,
      direction: c.direction,
      committed: false,
      isSpread: c.isSpread,
      aspect: c.aspect,
      grab: c.grab,
      springX,
      springY,
      geometry: c.geometry,
    };
  }

  /**
   * Active physical page-curl leaves in flight (`0`, `1`, or `2` leaves ordered from oldest/upper
   * `overlayCurl` at `[0]` to newest/lower `baseCurl` at `[length - 1]`).
   */
  get activeCurls(): readonly ActiveCurlFrame[] {
    if (this.mode.kind !== 'paginated' || !this.mode.animate || this.turnStyle !== 'curl') {
      return [];
    }
    if (this.interactiveCurl !== null) {
      return [
        {
          fromScreen: this.interactiveCurl.fromScreen,
          toScreen: this.interactiveCurl.toScreen,
          direction: this.interactiveCurl.direction,
          geometry: this.interactiveCurl.geometry,
        },
      ];
    }
    if (this.progCurls.length === 0) {
      return [];
    }
    return this.progCurls.map((leaf) => ({
      fromScreen: leaf.fromScreen,
      toScreen: leaf.toScreen,
      direction: leaf.direction,
      geometry: leaf.geometry,
    }));
  }

  /** Primary/newest physical page-curl frame descriptor, or `null` when at rest / in another mode. */
  get activeCurl(): ActiveCurlFrame | null {
    const curls = this.activeCurls;
    return curls.length > 0 ? curls[curls.length - 1] : null;
  }

  /** Keyboard navigation. Returns whether the key meant something here. */
  key(key: string, ctrl: boolean, shift: boolean, now: number): boolean {
    if (ctrl) {
      if (key === '=' || key === '+') {
        this.setZoom(this.zoomTarget * ZOOM_KEY_STEP, now);
      } else if (key === '-') {
        this.setZoom(this.zoomTarget / ZOOM_KEY_STEP, now);
      } else if (key === '0') {
        this.setZoom(1, now);
      } else {
        return false;
      }
      return true;
    }
    return this.mode.kind === 'continuous'
      ? this.continuousKey(key, shift)
      : this.pageKey(key, shift, now);
  }

  private continuousKey(key: string, shift: boolean): boolean {
    const line = (LINE_CSS_PX * this.dpr) / this.continuousScale(this.zoom);
    switch (key) {
      case 'ArrowDown':
        this.scrollContinuous(line, true);
        return true;
      case 'ArrowUp':
        this.scrollContinuous(-line, true);
        return true;
      case 'PageDown':
      case ' ':
        this.turn(shift && key === ' ' ? -1 : 1);
        return true;
      case 'PageUp':
        this.turn(-1);
        return true;
      case 'Home':
        this.goToPage(0);
        return true;
      case 'End':
        this.goToPage(this.pageCount - 1);
        return true;
      default:
        return false;
    }
  }

  private pageKey(key: string, shift: boolean, now: number): boolean {
    const forward = this.direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const backward = this.direction === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    switch (key) {
      case forward:
      case 'PageDown':
      case 'ArrowDown':
        this.goToScreen(this.screen + 1, now);
        return true;
      case ' ':
        this.goToScreen(this.screen + (shift ? -1 : 1), now);
        return true;
      case backward:
      case 'PageUp':
      case 'ArrowUp':
        this.goToScreen(this.screen - 1, now);
        return true;
      case 'Home':
        this.goToScreen(0, now, false);
        return true;
      case 'End':
        this.goToScreen(this.rows.length - 1, now, false);
        return true;
      default:
        return false;
    }
  }

  // --- Motion ---

  /**
   * Tells the reader its frame loop is stopping: whatever time passes until the next `advance` is
   * idle time, never a step of an animation. The compositor calls it when it parks the loop.
   */
  parkClock(): void {
    this.clockAtRest = true;
  }

  /** Moves everything forward to `now`. Returns whether anything is still moving. */
  advance(now: number): boolean {
    // Wall-clock time since the last frame, for measurements; after a pause it is the whole pause.
    const elapsed = Number.isNaN(this.lastTime) ? 0 : Math.max(0, now - this.lastTime);
    // Time animations move by. A motion that starts from rest is anchored to this, its first drawn
    // frame, and gets one nominal frame at most, so neither the idle stretch before the input nor a
    // late first frame can swallow it; a running one is capped so a stall pauses it, not skips it.
    const dt = Math.min(elapsed, this.clockAtRest ? FIRST_FRAME_STEP_MS : MAX_FRAME_STEP_MS);
    this.lastTime = now;
    this.endSwipe(now);

    if (this.zoom !== this.zoomTarget) {
      const blend = this.zoomSmooth ? 1 - Math.exp(-dt / ZOOM_SMOOTHING_MS) : 1;
      const next = this.zoom + (this.zoomTarget - this.zoom) * blend;
      const landed = Math.abs(next - this.zoomTarget) < this.zoomTarget * ZOOM_LANDS_WITHIN;
      this.applyZoom(landed ? this.zoomTarget : next);
    } else {
      this.zoomAnchor = null;
    }

    if (this.mode.kind === 'continuous') {
      const remaining = this.targetTopPt - this.topPt;
      if (remaining !== 0) {
        const blend = 1 - Math.exp(-dt / WHEEL_SMOOTHING_MS);
        this.topPt =
          Math.abs(remaining) < 0.01 ? this.targetTopPt : this.topPt + remaining * blend;
        this.updateContinuousLocator();
      }
      this.updateVelocity(elapsed);
    } else {
      this.stepCurl(dt, now);
      this.stepKeyHold(now);
      this.stepWheelRiffle(dt, now);
      if (this.dragging === null) {
        this.strip.step(dt);
      }
      if (
        this.pendingLazyCrops.length > 0 &&
        !this.hasActiveCurl() &&
        this.dragging === null &&
        this.strip.atRest
      ) {
        this.applyLazyCrops(this.pendingLazyCrops.splice(0));
      }
    }
    const moving = this.isMoving();
    this.clockAtRest = !moving && !this.hasPendingRiffle();
    return moving;
  }

  private stepKeyHold(now: number): void {
    const hold = this.keyHold;
    if (hold === null) {
      return;
    }
    if (this.mode.kind !== 'paginated' || this.rows.length === 0) {
      this.keyHold = null;
      return;
    }
    const holdMs = now - hold.startedAt;
    if (holdMs < KEY_HOLD_DELAY_MS) {
      hold.lastTickAt = now;
      hold.currentRate = 0;
      return;
    }
    const windowStart = Math.max(hold.lastTickAt, hold.startedAt + KEY_HOLD_DELAY_MS);
    const dtSec = Math.max(0, Math.min(0.1, (now - windowStart) / 1000));
    hold.lastTickAt = now;

    const holdSec = holdMs / 1000;
    const rate = Math.min(
      KEY_HOLD_MAX_RATE,
      KEY_HOLD_BASE_RATE * Math.exp(KEY_HOLD_EXP_GROWTH * (holdSec - 0.22)),
    );
    hold.currentRate = rate;
    hold.accumulator += rate * dtSec;

    let emitted = 0;
    while (hold.accumulator >= 1 && emitted < 2) {
      hold.accumulator -= 1;
      emitted++;
      const target = clamp(this.screen + hold.step, 0, this.rows.length - 1);
      if (target === this.screen) {
        this.keyHold = null;
        return;
      }
      this.goToScreen(target, now, true, { riffleRate: rate });
      if (clamp(this.screen + hold.step, 0, this.rows.length - 1) === this.screen) {
        this.keyHold = null;
        return;
      }
    }
    if (hold.accumulator > 1.5) {
      hold.accumulator = 1.5;
    }
  }

  private stepWheelRiffle(dt: number, now: number): void {
    const wr = this.wheelRiffle;
    if (wr === null) {
      return;
    }
    if (this.mode.kind !== 'paginated' || this.rows.length === 0) {
      this.wheelRiffle = null;
      return;
    }

    const dtSec = Math.max(0, Math.min(0.1, dt / 1000));
    wr.lastStepAt = now;
    const idleSec = Math.max(0, (now - wr.lastInputAt) / 1000);

    if (idleSec > 0.08 && dtSec > 0) {
      wr.rate = Math.max(2.6, wr.rate * Math.exp(-dtSec / 0.32));
      wr.pendingTurns *= Math.exp(-dtSec / 2.2);
    }

    if (wr.pendingTurns < 1) {
      if (idleSec > 0.28) {
        this.wheelRiffle = null;
      }
      return;
    }

    const nextTarget = clamp(this.screen + wr.step, 0, this.rows.length - 1);
    if (nextTarget === this.screen) {
      wr.pendingTurns = 0;
      this.wheelRiffle = null;
      return;
    }

    if (this.mode.animate && this.turnStyle === 'curl') {
      if (this.canEmitNextWheelTurn(now)) {
        wr.pendingTurns = Math.max(0, wr.pendingTurns - 1);
        this.lastNotchTurn = now;
        this.goToScreen(nextTarget, now, true, { riffleRate: wr.rate });
      }
      return;
    }

    wr.nonCurlAccumMs += dt;
    const intervalMs = 1000 / Math.max(2.4, wr.rate);
    if (wr.nonCurlAccumMs >= intervalMs) {
      wr.nonCurlAccumMs -= intervalMs;
      wr.pendingTurns = Math.max(0, wr.pendingTurns - 1);
      this.lastNotchTurn = now;
      this.goToScreen(nextTarget, now, false, { riffleRate: wr.rate });
    }
  }

  private stepCurl(dt: number, now: number): void {
    const isRtl = this.direction === 'rtl';

    if (this.progCurls.length > 0) {
      for (let i = this.progCurls.length - 1; i >= 0; i--) {
        const leaf = this.progCurls[i];
        leaf.elapsedMs += dt;
        if (leaf.elapsedMs >= leaf.durationMs) {
          this.progCurls.splice(i, 1);
        }
      }
      for (let i = 0; i < this.progCurls.length; i++) {
        const leaf = this.progCurls[i];
        let tNorm = leaf.durationMs > 0 ? leaf.elapsedMs / leaf.durationMs : 1;
        if (i > 0) {
          const upper = this.progCurls[i - 1];
          const upperT = upper.durationMs > 0 ? upper.elapsedMs / upper.durationMs : 1;
          tNorm = Math.min(tNorm, Math.max(0, upperT - 0.06));
        }
        leaf.geometry = evaluateProgrammaticCurl(
          tNorm,
          leaf.aspect,
          leaf.isSpread,
          leaf.direction,
          isRtl,
          leaf.windVariant,
        );
      }
      if (this.progCurls.length === 0) {
        this.strip.snap(this.screen * this.stride);
      }
      return;
    }

    const c = this.interactiveCurl;
    if (c === null) {
      return;
    }
    if (c.kind === 'drag') {
      if (now > c.lastSmoothAt) {
        this.integrateDragSmoothTarget(c, now - c.lastSmoothAt, now);
      }
      return;
    }
    if (c.kind === 'settling') {
      c.springX.step(dt);
      c.springY.step(dt);
      if (c.springX.atRest && c.springY.atRest) {
        this.interactiveCurl = null;
        this.strip.snap(this.screen * this.stride);
        return;
      }
      const ptr: Point2D = {
        x: c.springX.position / CURL_SPRING_SCALE,
        y: c.springY.position / CURL_SPRING_SCALE,
      };
      c.geometry = computeCurlGeometry(c.grab, ptr, c.aspect, c.isSpread, c.direction, isRtl);
    }
  }

  /**
   * The smoothed speed through the column, which decides what to ask the host for. Smoothing keeps
   * one uneven frame from flipping that decision, but standing still and jumping take effect at
   * once: a reader who stopped wants sharp tiles now, and landing somewhere from the scrollbar is
   * not a speed.
   */
  private updateVelocity(dt: number): void {
    const moved = this.topPt - this.lastFrameTopPt;
    this.lastFrameTopPt = this.topPt;
    if (dt <= 0) {
      return;
    }
    const viewHeightPt = this.view.height / this.continuousScale(this.zoom);
    if (moved === 0 || Math.abs(moved) > viewHeightPt) {
      this.velocityPt = 0;
    } else {
      const instant = (moved / dt) * 1000;
      this.velocityPt = this.velocityPt * (1 - VELOCITY_BLEND) + instant * VELOCITY_BLEND;
    }
  }

  isMoving(): boolean {
    const wheelMomentum = this.wheelRiffle !== null && this.wheelRiffle.pendingTurns >= 1;
    const camera =
      this.mode.kind === 'continuous'
        ? this.topPt !== this.targetTopPt
        : !this.strip.atRest || this.hasActiveCurl() || wheelMomentum;
    return (
      this.zoom !== this.zoomTarget || camera || this.dragging !== null || this.swipe !== null
    );
  }

  /** Whether the zoom has stopped changing long enough to render for where it is going. */
  zoomSettled(now: number): boolean {
    return this.zoom === this.zoomTarget || now - this.zoomChangedAt >= ZOOM_SETTLE_MS;
  }

  /** Signed speed through the document, in pages per second: positive is forward. */
  get pagesPerSecond(): number {
    if (this.pageCount === 0) {
      return 0;
    }
    if (this.mode.kind === 'continuous') {
      return (this.velocityPt * this.pageCount) / Math.max(this.continuous.totalHeightPt, 1);
    }
    if (this.keyHold !== null && this.keyHold.currentRate > 0) {
      const pagesPerSpread = this.rows[this.screen]?.pages.length ?? 1;
      return this.keyHold.step * this.keyHold.currentRate * pagesPerSpread;
    }
    if (this.wheelRiffle !== null && this.wheelRiffle.pendingTurns >= 1) {
      const pagesPerSpread = this.rows[this.screen]?.pages.length ?? 1;
      return this.wheelRiffle.step * this.wheelRiffle.rate * pagesPerSpread;
    }
    return 0;
  }

  /** The continuous camera that keeps the zoom's anchor under the pointer at `zoom`. */
  private anchoredContinuous(zoom: number): { topPt: number; leftPt: number; scale: number } {
    const scale = this.continuousScale(zoom);
    const maxTop = this.continuous.maxTopPt(scale, this.view);
    const maxLeft = this.continuous.maxLeftPt(scale, this.view);
    const anchor = this.zoomAnchor;
    if (anchor === null) {
      return {
        topPt: clamp(this.targetTopPt, 0, maxTop),
        leftPt: clamp(this.leftPt, 0, maxLeft),
        scale,
      };
    }
    const point = this.continuous.pointOf(anchor.locator);
    const leftPt = this.continuous.overflows(scale, this.view) ? point.xPt - anchor.x / scale : 0;
    return {
      topPt: clamp(point.yPt - anchor.y / scale, 0, maxTop),
      leftPt: clamp(leftPt, 0, maxLeft),
      scale,
    };
  }

  /** The pan that keeps the zoom's anchor under the pointer at `zoom`. */
  private anchoredPan(zoom: number): { pan: Pan; scale: number } {
    const scale = this.screenScale(this.screen, zoom);
    const range = this.paginated.panRange(this.screen, scale, this.view);
    const anchor = this.zoomAnchor;
    if (anchor === null) {
      return {
        pan: { x: clamp(this.pan.x, 0, range.x), y: clamp(this.pan.y, 0, range.y) },
        scale,
      };
    }
    const point = this.paginated.pointOf(anchor.locator, scale);
    return {
      pan: { x: clamp(point.x - anchor.x, 0, range.x), y: clamp(point.y - anchor.y, 0, range.y) },
      scale,
    };
  }

  private applyZoom(zoom: number): void {
    this.zoom = zoom;
    if (this.mode.kind === 'continuous') {
      const camera = this.anchoredContinuous(zoom);
      this.topPt = camera.topPt;
      this.targetTopPt = camera.topPt;
      this.leftPt = camera.leftPt;
      this.updateContinuousLocator();
      return;
    }
    this.pan = this.anchoredPan(zoom).pan;
    this.updatePaginatedLocator();
  }

  /** The document point under a pixel of the viewport, as a canonical uncropped Locator. */
  private locatorUnder(x: number, y: number): Locator {
    const placed = new PlacedPages(16);
    this.placeCurrent(placed);
    for (let at = 0; at < placed.count; at++) {
      const page = placed.pages[at];
      const scale = placed.scales[at];
      const uCrop = (x - placed.x[at]) / (this.widths[page] * scale);
      const vCrop = (y - placed.y[at]) / (this.heights[page] * scale);
      if (uCrop >= 0 && uCrop <= 1 && vCrop >= 0 && vCrop <= 1) {
        const [u, v] = croppedUvToPageUv(uCrop, vCrop, this.cropLayout.effectiveCrop(page));
        return { page, u, v };
      }
    }
    // Off the pages, the nearest point of the page the reader is on.
    return this.locator;
  }

  private updateContinuousLocator(): void {
    const scale = this.continuousScale(this.zoom);
    this.locator = this.continuous.locatorAt(this.topPt, this.leftPt, scale, this.view);
  }

  private updatePaginatedLocator(): void {
    const scale = this.screenScale(this.screen, this.zoom);
    this.locator = this.paginated.locatorAt(this.screen, scale, this.pan, this.view);
  }

  // --- What the frame shows ---

  /** The pages on screen right now, wherever an animation has them. */
  placeCurrent(out: PlacedPages): void {
    if (this.pageCount === 0) {
      return;
    }
    if (this.mode.kind === 'continuous') {
      const scale = this.continuousScale(this.zoom);
      this.continuous.place(this.topPt, this.leftPt, scale, this.view, out);
      return;
    }
    // Whichever screens the strip shows, at most two while sliding.
    const position = this.strip.position / this.stride;
    const first = clamp(Math.floor(position), 0, this.rows.length - 1);
    const last = clamp(Math.ceil(position), 0, this.rows.length - 1);
    for (let screen = first; screen <= last; screen++) {
      const slotLeft = this.sign * (screen * this.stride - this.strip.position);
      if (slotLeft >= this.view.width || slotLeft + this.view.width <= 0) {
        continue;
      }
      const pan = screen === this.screen ? this.pan : { x: 0, y: 0 };
      const scale = this.screenScale(screen, this.zoom);
      this.paginated.placeScreen(screen, slotLeft, scale, pan, this.view, out);
    }
  }

  /** The pages where every motion in progress will come to rest: what to render sharp. */
  placeTarget(out: PlacedPages): void {
    if (this.pageCount === 0) {
      return;
    }
    if (this.mode.kind === 'continuous') {
      const camera = this.anchoredContinuous(this.zoomTarget);
      this.continuous.place(camera.topPt, camera.leftPt, camera.scale, this.view, out);
      return;
    }
    const { pan, scale } = this.anchoredPan(this.zoomTarget);
    this.paginated.placeScreen(this.screen, 0, scale, pan, this.view, out);
  }

  /**
   * Where the reader is likely to go next, fully rendered ahead of time at the scale it will be
   * shown: the screens on either side, or the rows just past the viewport.
   */
  neighbours(out: PlacedPages): void {
    if (this.pageCount === 0) {
      return;
    }
    if (this.mode.kind === 'paginated') {
      for (const screen of [this.screen + 1, this.screen - 1]) {
        if (screen >= 0 && screen < this.rows.length) {
          const scale = this.screenScale(screen, this.zoomTarget);
          this.paginated.placeScreen(screen, 0, scale, { x: 0, y: 0 }, this.view, out);
        }
      }
      return;
    }
    const scale = this.continuousScale(this.zoomTarget);
    const viewPt = this.view.height / scale;
    // The viewport just below, and just above, as if scrolled there.
    this.continuous.place(this.targetTopPt + viewPt, this.leftPt, scale, this.view, out);
    const above = Math.max(0, this.targetTopPt - viewPt);
    this.continuous.place(above, this.leftPt, scale, this.view, out);
  }

  /** What to save. */
  snapshot(): ReadingSnapshot {
    const { page, u, v } = this.locator;
    return {
      page,
      u,
      v,
      progress: this.pageCount > 0 ? clamp((page + v) / this.pageCount, 0, 1) : 0,
      mode: this.mode.kind,
      pageTurnAnimation: this.animationPreference,
      zoom: this.zoomTarget,
      spreads: this.spreads,
    };
  }

  /** For benchmarks: the continuous column's scroll position, in points. */
  get scrollPt(): number {
    return this.topPt;
  }

  scrollRange(): { min: number; max: number; viewHeightPt: number } {
    const scale = this.continuousScale(this.zoom);
    const max = this.continuous.maxTopPt(scale, this.view);
    return { min: 0, max, viewHeightPt: this.view.height / scale };
  }

  /** For benchmarks: puts the continuous column somewhere, with no smoothing. */
  scrollTo(topPt: number): void {
    const range = this.scrollRange();
    this.topPt = clamp(topPt, range.min, range.max);
    this.targetTopPt = this.topPt;
    this.updateContinuousLocator();
  }

  /** The device pixels per point the current mode shows the first visible page at. */
  get currentScale(): number {
    return this.mode.kind === 'continuous'
      ? this.continuousScale(this.zoom)
      : this.screenScale(this.screen, this.zoom);
  }

  get rowCount(): number {
    return this.rows.length;
  }

  get currentScreen(): number {
    return this.screen;
  }

  get stripPosition(): number {
    return this.strip.position;
  }

  get readingDirection(): ReadingDirection {
    return this.direction;
  }

  get spreadRows(): readonly Row[] {
    return this.rows;
  }

  get devicePixelRatio(): number {
    return this.dpr;
  }

  /**
   * Places a paginated spread (`0 <= screen < rowCount`) at its resting viewport coordinates
   * (`slotLeft = 0`) for adjacent-spread pre-warming and offscreen page FBO capture.
   */
  placeScreenAt(screen: number, out: PlacedPages): void {
    if (this.pageCount === 0 || screen < 0 || screen >= this.rows.length) {
      return;
    }
    const scale = this.screenScale(screen, this.zoomTarget);
    const pan = screen === this.screen && this.mode.kind === 'paginated'
      ? this.anchoredPan(this.zoomTarget).pan
      : { x: 0, y: 0 };
    this.paginated.placeScreen(screen, 0, scale, pan, this.view, out);
  }

  /**
   * Adjacent spread indices in reading order (`+1` next, `-1` previous) when in `paginated` mode,
   * or `{ next: null, prev: null }` in continuous mode.
   */
  adjacentScreens(): { next: number | null; prev: number | null } {
    if (this.pageCount === 0 || this.mode.kind !== 'paginated') {
      return { next: null, prev: null };
    }
    return {
      next: this.screen + 1 < this.rows.length ? this.screen + 1 : null,
      prev: this.screen - 1 >= 0 ? this.screen - 1 : null,
    };
  }
}
