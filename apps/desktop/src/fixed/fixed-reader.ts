/**
 * The fixed-layout reader on the main thread: a compositor worker drawing on a canvas, the render
 * pool behind it, and the delivery path between them. Its job on this thread is deliberately
 * small: pick a delivery path, start things, pass input along, and on Path B copy tiles from the
 * WebView2 buffer into the worker's ring.
 *
 * One of these is one open document. The app opens one when a book is clicked and closes it when
 * the reader goes back to the library; the benchmarks and the tests of Phase 2 open one at start.
 */

import type { RegionSelection, Tool } from '../compositor/annotator';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

import { Samples } from '../bench/metrics';
import type {
  CurlZoneBand,
  FromWorker,
  Inspection,
  ReaderStatus,
  ToWorker,
} from '../compositor/messages';
import { type DeliveryEvidence, type DeliveryPlan, planDelivery } from '../delivery-select';
import { mainThreadSeesHostWrites, probeSharedBuffer } from '../probe';
import {
  type DeliveryPath,
  normalizePageColorSettings,
  type PageColorSettings,
  type PageTurnStyle,
  PROBE_MAGIC,
  RING_MAGIC,
  type SavedReadingState,
  SESSION_CROPS_EVENT,
  type SessionCropsPayload,
  type SessionInfo,
  type SessionPageCrop,
  SLAB_MAGIC,
  type StartupOptions,
  TILE_BYTES,
} from '../protocol';
import { RingPump } from '../ring-pump';
import { createAbortError, withReaderSessionLock } from '../reader-session-lock';
import { createSabRing, SabRingProducer } from '../sab-ring';
import { SharedBufferInbox, type WebviewApi } from '../shared-buffer-inbox';
import { isMotionReduced } from '../app/preferences/store';

/** A power of two, in tiles. Holds about two screens' worth of tiles in transit. */
const SAB_RING_CAPACITY = 32;
const BUFFER_WAIT_MS = 10_000;

declare global {
  interface Window {
    chrome?: { webview?: WebviewApi };
  }
}

interface SharedBuffers {
  slab: ArrayBuffer;
  ring: ArrayBuffer;
}

interface OpenedSession {
  session: SessionInfo;
  /** The WebView2 buffers of Paths B and C. Null on Path A. */
  buffers: SharedBuffers | null;
}

/** What `open_session` rejects with. */
interface OpenSessionError {
  deliveryFailed: boolean;
  message: string;
}

/** A delivery path failed to open, and the next one may still work. */
class DeliveryPathFailure extends Error {}

/** Keys the reader uses, which the page must not also act on. */
export const READER_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
]);

/** What the reader is told about where it runs, and what it tells back. */
export interface FixedReaderConfig {
  options: StartupOptions;
  /** A canvas never used before: its drawing goes to the compositor worker for good. */
  canvas: HTMLCanvasElement;
  document: string;
  /** Optional library document id so moved/deleted files report a clear missing-file error. */
  documentId?: number | null;
  /** Optional host-minted ephemeral handle for standalone files opened outside watched folders. */
  ephemeralId?: string | null;
  /** Optional in-memory tab snapshot restored immediately before the first frame draws. */
  initialState?: SavedReadingState | null;
  /** Effective page-turn style at open (`'none'` whenever reduced motion is active). */
  pageTurnStyle?: PageTurnStyle;
  /** User's own animation preference before reduced-motion override. */
  animationPreference?: boolean;
  /** Initial perceptual reading color filter settings (`pageColorFilter`, `pageContrast`, `scanGamma`). */
  colorSettings?: Partial<PageColorSettings> | null;
  /** Initial non-destructive Smart Auto-Crop state (`false` by default). */
  autoCrop?: boolean;
  /** Whether the keys C and A switch the mode and the animation here, as in the page of Phase 2. */
  shortcuts: boolean;
  /** The benchmark's own extras, or null in the app. */
  bench: StartupOptions['bench'];
  onStatus?(status: ReaderStatus): void;
  onHud?(text: string): void;
  onFatal?(message: string): void;
  onBenchDone?(report: Record<string, unknown>): void;
  onFirstSharp?(atEpochMs: number): void;
  onReady?(): void;
  /** What is selected now, in CSS pixels of the canvas; no spans when nothing is. */
  onSelection?(selection: FixedSelection): void;
  /** A click on a mark, which opens it. */
  onMarkClick?(id: string, rect: CssRect): void;
  /** A region drawn on the picture of a page, or none any more. */
  onRegion?(region: RegionSelection | null, rect: CssRect | null): void;
  /** Optional cancellation signal so an aborted mount skips or tears down cleanly. */
  signal?: AbortSignal;
}

/** A box in CSS pixels, relative to the canvas. */
export interface CssRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FixedSelection {
  spans: { page: number; start: number; end: number }[];
  text: string;
  rect: CssRect | null;
}

const CURSORS = { text: 'text', mark: 'pointer', crosshair: 'crosshair', default: '' } as const;

/** How often the host is asked again for a page's lines while it traces them, and for how long. */
const LINES_RETRY_MS = 500;
const LINES_TRIES = 60;

const toCss = (rect: { x: number; y: number; width: number; height: number }): CssRect => ({
  x: rect.x / devicePixelRatio,
  y: rect.y / devicePixelRatio,
  width: rect.width / devicePixelRatio,
  height: rect.height / devicePixelRatio,
});

/** One listener for the WebView2 buffers the host posts, for as long as the page lives. */
let sharedInbox: SharedBufferInbox | null | undefined;

function inbox(): SharedBufferInbox | null {
  if (sharedInbox === undefined) {
    const webview = window.chrome?.webview;
    sharedInbox = webview !== undefined ? new SharedBufferInbox(webview) : null;
  }
  return sharedInbox;
}

/** The delivery plan, found once per run of the app: the runtime does not change in between. */
let knownPlan: { evidence: DeliveryEvidence; plan: DeliveryPlan } | null = null;

/** Tries everything the choice of path depends on, on this runtime, right now. */
async function gatherDeliveryEvidence(
  worker: Worker,
  received: SharedBufferInbox | null,
  options: StartupOptions,
): Promise<DeliveryEvidence> {
  const faults = options.deliveryFaults;
  const evidence: DeliveryEvidence = {
    hasWebviewApi: received !== null,
    hostBufferError: null,
    mainThreadSeesHostWrites: false,
    crossOriginIsolated: crossOriginIsolated && !faults.includes('not-isolated'),
    hasAtomicsWaitAsync: typeof Atomics.waitAsync === 'function',
    workerProbes: [],
  };
  // Path A needs none of this, so asking for it leaves the shared buffers alone.
  if (received === null || options.delivery === 'a') {
    return evidence;
  }
  try {
    await invoke('open_delivery_probe');
    const readOnly = await received.next(PROBE_MAGIC, BUFFER_WAIT_MS);
    const readWrite = await received.next(PROBE_MAGIC, BUFFER_WAIT_MS);
    evidence.mainThreadSeesHostWrites = await mainThreadSeesHostWrites(readOnly);
    evidence.workerProbes = [
      await probeSharedBuffer(worker, 'read-only', readOnly, 0, false, faults),
      await probeSharedBuffer(worker, 'read-write', readWrite, 1, true, faults),
    ];
  } catch (error) {
    evidence.hostBufferError = error instanceof Error ? error.message : String(error);
  }
  return evidence;
}

async function openOnPath(
  document: string,
  documentId: number | null | undefined,
  ephemeralId: string | null | undefined,
  path: DeliveryPath,
  workers: number,
  received: SharedBufferInbox | null,
): Promise<OpenedSession> {
  let session: SessionInfo;
  const openArgs: Record<string, unknown> =
    ephemeralId !== undefined && ephemeralId !== null
      ? { document: '', ephemeralId, delivery: path, workers }
      : {
          document,
          ...(documentId !== undefined && documentId !== null ? { documentId } : {}),
          delivery: path,
          workers,
        };
  try {
    session = await invoke<SessionInfo>('open_session', {
      args: openArgs,
    });
  } catch (error) {
    const failure = error as OpenSessionError;
    throw failure.deliveryFailed
      ? new DeliveryPathFailure(failure.message ?? String(error))
      : new Error(failure.message ?? String(error));
  }
  if (path === 'a') {
    return { session, buffers: null };
  }
  if (received === null) {
    await invoke('close_session', { session: session.id }).catch(() => {});
    throw new DeliveryPathFailure('chrome.webview is missing');
  }
  try {
    const [ring, slab] = await Promise.all([
      received.next(RING_MAGIC, BUFFER_WAIT_MS),
      received.next(SLAB_MAGIC, BUFFER_WAIT_MS),
    ]);
    return { session, buffers: { ring, slab } };
  } catch (error) {
    await invoke('close_session', { session: session.id }).catch(() => {});
    throw new DeliveryPathFailure(error instanceof Error ? error.message : String(error));
  }
}

/** Walks down the plan until a path opens, recording every path that failed on the way. */
async function openFirstWorkingPath(
  document: string,
  documentId: number | null | undefined,
  ephemeralId: string | null | undefined,
  plan: DeliveryPlan,
  workers: number,
  received: SharedBufferInbox | null,
): Promise<OpenedSession> {
  for (const path of plan.candidates) {
    try {
      return await openOnPath(document, documentId, ephemeralId, path, workers, received);
    } catch (error) {
      if (!(error instanceof DeliveryPathFailure)) {
        throw error;
      }
      plan.rejected.push({ path, reason: error.message });
    }
  }
  throw new Error(`no delivery path can be used: ${JSON.stringify(plan.rejected)}`);
}

function hasOpenOverlayOrMenu(): boolean {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return false;
  }
  return document.querySelector('.modal-overlay, .context-menu-portal, .popover') !== null;
}

function pointInCurlBand(
  x: number,
  y: number,
  band: CurlZoneBand | null | undefined,
): boolean {
  return (
    band !== null &&
    band !== undefined &&
    x >= band.minX &&
    x <= band.maxX &&
    y >= band.minY &&
    y <= band.maxY
  );
}

function paginatedHoldStep(
  key: string,
  shift: boolean,
  direction: 'ltr' | 'rtl',
): (1 | -1) | null {
  switch (key) {
    case 'ArrowRight':
      return direction === 'rtl' ? -1 : 1;
    case 'ArrowLeft':
      return direction === 'rtl' ? 1 : -1;
    case 'PageDown':
    case 'ArrowDown':
      return 1;
    case 'PageUp':
    case 'ArrowUp':
      return -1;
    case ' ':
      return shift ? -1 : 1;
    default:
      return null;
  }
}

/**
 * Sends what the pointer and the keyboard do to the compositor, in device pixels. `status` gives
 * what the reading bar last showed, which the shortcuts that act like its controls start from.
 */
function forwardInput(
  canvas: HTMLCanvasElement,
  send: (message: ToWorker) => void,
  status: () => ReaderStatus | null,
  currentTool: () => Tool,
  shortcuts: boolean,
  signal: AbortSignal,
  controls?: {
    stopKeyHoldRef: { current: (() => void) | null };
    cancelCurlRef: { current: (() => boolean) | null };
  },
): void {
  const at = (event: MouseEvent): { x: number; y: number } => {
    const box = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - box.left) * devicePixelRatio,
      y: (event.clientY - box.top) * devicePixelRatio,
    };
  };

  let curlGesture: {
    pointerId: number;
    startX: number;
    startY: number;
    dragged: boolean;
  } | null = null;
  let heldTurnKey: string | null = null;

  const stopKeyHold = (): void => {
    if (heldTurnKey === null) {
      return;
    }
    heldTurnKey = null;
    send({ type: 'turn-hold-stop' });
  };

  const cancelCurlGesture = (): boolean => {
    if (curlGesture === null) {
      return false;
    }
    const { pointerId } = curlGesture;
    curlGesture = null;
    if (typeof canvas.hasPointerCapture === 'function' && canvas.hasPointerCapture(pointerId)) {
      canvas.releasePointerCapture(pointerId);
    }
    send({ type: 'pointer-curl-cancel' });
    return true;
  };

  if (controls !== undefined) {
    controls.stopKeyHoldRef.current = stopKeyHold;
    controls.cancelCurlRef.current = cancelCurlGesture;
  }

  canvas.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const legacy = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
      send({
        type: 'wheel',
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        wheelDeltaY: legacy,
        ctrlKey: event.ctrlKey,
        ...at(event),
        timeMs: event.timeStamp,
      });
    },
    { passive: false, signal },
  );
  canvas.addEventListener(
    'pointerdown',
    (event) => {
      stopKeyHold();
      if (event.button !== 0) {
        return;
      }
      const pt = at(event);
      const shown = status();
      const zones = shown?.curlZones ?? null;
      const canStartMarginCurl =
        shown !== null &&
        shown.mode === 'paginated' &&
        shown.pageTurnStyle === 'curl' &&
        currentTool() === 'text' &&
        zones !== null &&
        !hasOpenOverlayOrMenu() &&
        (pointInCurlBand(pt.x, pt.y, zones.forward) || pointInCurlBand(pt.x, pt.y, zones.backward));

      canvas.setPointerCapture(event.pointerId);
      if (canStartMarginCurl) {
        curlGesture = {
          pointerId: event.pointerId,
          startX: pt.x,
          startY: pt.y,
          dragged: false,
        };
        send({ type: 'pointer-curl-start', x: pt.x, y: pt.y });
        return;
      }
      send({ type: 'pointer', phase: 'down', ...pt });
    },
    { signal },
  );
  // A pointer over the pages without a press only says where it is, now and then, so the cursor can
  // show text where there is some.
  let lastHover = 0;
  canvas.addEventListener(
    'pointermove',
    (event) => {
      const pt = at(event);
      if (curlGesture !== null && curlGesture.pointerId === event.pointerId) {
        if (
          !curlGesture.dragged &&
          Math.hypot(pt.x - curlGesture.startX, pt.y - curlGesture.startY) >= 4 * devicePixelRatio
        ) {
          curlGesture.dragged = true;
        }
        send({ type: 'pointer-curl-move', x: pt.x, y: pt.y });
        return;
      }
      if (canvas.hasPointerCapture(event.pointerId)) {
        send({ type: 'pointer', phase: 'move', ...pt });
      } else if (event.timeStamp - lastHover > 60) {
        lastHover = event.timeStamp;
        send({ type: 'hover', ...pt });
      }
    },
    { signal },
  );
  canvas.addEventListener(
    'pointerup',
    (event: PointerEvent) => {
      const pt = at(event);
      if (curlGesture !== null && curlGesture.pointerId === event.pointerId) {
        const { dragged, startX, startY } = curlGesture;
        curlGesture = null;
        if (canvas.hasPointerCapture(event.pointerId)) {
          canvas.releasePointerCapture(event.pointerId);
        }
        if (dragged) {
          send({ type: 'pointer-curl-end', x: pt.x, y: pt.y });
        } else {
          // Stationary click inside the outer margin: cancel curl and pass click through cleanly.
          send({ type: 'pointer-curl-cancel' });
          send({ type: 'pointer', phase: 'down', x: startX, y: startY });
          send({ type: 'pointer', phase: 'up', ...pt });
        }
        return;
      }
      if (event.button !== 0 && !canvas.hasPointerCapture(event.pointerId)) {
        return;
      }
      if (canvas.hasPointerCapture(event.pointerId)) {
        canvas.releasePointerCapture(event.pointerId);
      }
      send({ type: 'pointer', phase: 'up', ...pt });
    },
    { signal },
  );
  canvas.addEventListener(
    'pointercancel',
    (event: PointerEvent) => {
      if (curlGesture !== null && curlGesture.pointerId === event.pointerId) {
        cancelCurlGesture();
        return;
      }
      if (canvas.hasPointerCapture(event.pointerId)) {
        canvas.releasePointerCapture(event.pointerId);
      }
      send({ type: 'pointer', phase: 'up', ...at(event) });
    },
    { signal },
  );
  window.addEventListener(
    'blur',
    () => {
      cancelCurlGesture();
      stopKeyHold();
    },
    { signal },
  );
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState !== 'visible') {
          cancelCurlGesture();
          stopKeyHold();
        }
      },
      { signal },
    );
  }
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (event.target !== canvas) {
        stopKeyHold();
      }
    },
    { signal, capture: true },
  );
  window.addEventListener(
    'keyup',
    (event) => {
      if (heldTurnKey !== null && (event.key === heldTurnKey || READER_KEYS.has(event.key))) {
        stopKeyHold();
      }
    },
    { signal, capture: true },
  );
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') {
        stopKeyHold();
        if (curlGesture !== null) {
          event.preventDefault();
          event.stopImmediatePropagation();
          cancelCurlGesture();
          return;
        }
      }
      if (
        heldTurnKey !== null &&
        (event.ctrlKey ||
          event.altKey ||
          event.metaKey ||
          event.key === 'Control' ||
          event.key === 'Alt' ||
          event.key === 'Meta')
      ) {
        stopKeyHold();
      }
      if (hasOpenOverlayOrMenu()) {
        stopKeyHold();
        return;
      }
      const target = event.target as HTMLElement | null;
      const typing =
        target !== null &&
        (['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName) || target.isContentEditable);
      if (typing && target.id !== 'page-turn') {
        stopKeyHold();
        return;
      }
      if (event.defaultPrevented) {
        stopKeyHold();
        return;
      }
      const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
      const shown = status();
      // The reading bar's controls, from the keyboard: C switches between paginated and
      // continuous, A turns the page-turn animation on or off, which only paginated reading has.
      if (shortcuts && plain && shown !== null && (event.key === 'c' || event.key === 'C')) {
        event.preventDefault();
        stopKeyHold();
        send({ type: 'set-mode', mode: shown.mode === 'paginated' ? 'continuous' : 'paginated' });
        return;
      }
      if (shortcuts && plain && shown !== null && (event.key === 'a' || event.key === 'A')) {
        event.preventDefault();
        stopKeyHold();
        if (shown.mode === 'paginated') {
          send({ type: 'set-animation', on: !shown.animating });
        }
        return;
      }
      if (
        plain &&
        READER_KEYS.has(event.key) &&
        target !== null &&
        typeof target.closest === 'function'
      ) {
        if (
          target.closest(
            '[role="radiogroup"], [role="listbox"], [role="tree"], [role="grid"], [role="slider"]',
          ) !== null
        ) {
          return;
        }
        if (
          event.key === ' ' &&
          target.id !== 'page-turn' &&
          target.closest('button, [role="button"], [role="switch"], label') !== null
        ) {
          return;
        }
      }
      const zoomKey = event.ctrlKey && ['=', '+', '-', '0'].includes(event.key);
      if (zoomKey) {
        event.preventDefault();
        stopKeyHold();
        send({ type: 'key', key: event.key, ctrl: event.ctrlKey, shift: event.shiftKey });
        return;
      }
      if (plain && READER_KEYS.has(event.key)) {
        if (shown !== null && shown.mode === 'paginated') {
          const holdStep = paginatedHoldStep(
            event.key,
            event.shiftKey,
            shown.direction ?? 'ltr',
          );
          if (holdStep !== null) {
            event.preventDefault();
            if (event.repeat && heldTurnKey === event.key) {
              return;
            }
            if (heldTurnKey !== null && heldTurnKey !== event.key) {
              stopKeyHold();
            }
            heldTurnKey = event.key;
            send({ type: 'turn-hold-start', step: holdStep });
            return;
          }
          stopKeyHold();
        }
        event.preventDefault();
        send({ type: 'key', key: event.key, ctrl: event.ctrlKey, shift: event.shiftKey });
      }
    },
    { signal },
  );
}

/** An open fixed-layout document. */
export class FixedReader {
  private finished = false;
  private lastStatus: ReaderStatus | null = null;
  private activeTool: Tool = 'text';
  private readonly inspections: ((inspection: Inspection) => void)[] = [];
  private readonly savedStates: SavedReadingState[] = [];
  private readonly listeners = new AbortController();
  private readonly stopKeyHoldRef: { current: (() => void) | null } = { current: null };
  private readonly cancelCurlRef: { current: (() => boolean) | null } = { current: null };
  private pump: RingPump | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private unlistenCrops: (() => void) | null = null;
  private mainRafId = 0;
  private transferredOffscreen = false;
  private workerDestroyed = false;
  private compositorReady = false;
  private readyWaiters: (() => void)[] = [];
  private flushWaiters: (() => void)[] = [];
  /** Saves of the position still on their way to the library. */
  private readonly saving = new Set<Promise<unknown>>();
  private closePromise: Promise<void> | null = null;
  readonly copySamples = new Samples(1 << 16);
  readonly mainFrameIntervals = new Samples(1 << 16);
  /** What the benchmark report carries about how the document opened. */
  report: Record<string, unknown> = {};
  session: SessionInfo | null = null;

  private constructor(
    private readonly config: FixedReaderConfig,
    private readonly worker: Worker,
  ) {}

  /** Opens a document. Rejects if no delivery path can carry its tiles or the file is not one. */
  static async open(config: FixedReaderConfig): Promise<FixedReader> {
    if (config.signal?.aborted) {
      throw createAbortError();
    }
    const worker = new Worker(new URL('../compositor/worker.ts', import.meta.url), {
      type: 'module',
    });
    const reader = new FixedReader(config, worker);
    try {
      await reader.start();
    } catch (error) {
      reader.dispose();
      throw error;
    }
    return reader;
  }

  send(message: ToWorker, transfer: Transferable[] = []): void {
    if (!this.workerDestroyed) {
      this.worker.postMessage(message, transfer);
    }
  }

  status(): ReaderStatus | null {
    return this.lastStatus;
  }

  saved(): SavedReadingState[] {
    return this.savedStates.slice();
  }

  /** Most recent reading state known on the main thread (live frame status, flushed save, or initial state). */
  currentReadingState(): SavedReadingState | null {
    if (this.lastStatus !== null) {
      return {
        page: this.lastStatus.page,
        u: this.lastStatus.u,
        v: this.lastStatus.v,
        progress: this.lastStatus.progress,
        mode: this.lastStatus.mode,
        pageTurnAnimation: this.lastStatus.animationPreference,
        zoom: this.lastStatus.zoom,
        spreads: this.lastStatus.spreads,
      };
    }
    if (this.savedStates.length > 0) {
      return this.savedStates[this.savedStates.length - 1];
    }
    return this.config.initialState ?? this.session?.readingState ?? null;
  }

  inspect(): Promise<Inspection> {
    return new Promise((resolve) => {
      this.inspections.push(resolve);
      this.send({ type: 'inspect' });
    });
  }

  /** Resolves once the compositor runs: anything asked before that would be dropped. */
  ready(): Promise<void> {
    if (this.compositorReady) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  private async start(): Promise<void> {
    const { config, worker } = this;
    const { options, canvas, bench } = config;
    const measuringMemory = bench?.scenario === 'memory';
    const documentIdHolder: { id: number | null } = { id: null };

    worker.addEventListener('message', (event: MessageEvent<FromWorker>) => {
      const message = event.data;
      switch (message.type) {
        case 'hud':
          config.onHud?.(message.text);
          break;
        case 'status':
          this.lastStatus = message;
          config.onStatus?.(message);
          break;
        case 'inspection':
          this.inspections.shift()?.(message);
          break;
        case 'reading-state':
          this.savedStates.push(message.state as SavedReadingState);
          if (documentIdHolder.id !== null) {
            const reading = { document: documentIdHolder.id, reading: message.state };
            const save = invoke('save_reading_state', reading)
              .catch((error) => console.warn('saving the reading position failed', error))
              .finally(() => this.saving.delete(save));
            this.saving.add(save);
          }
          break;
        case 'ready':
          console.info(`GPU: ${message.gpu}; clock round trip ${message.clockRttMs.toFixed(2)} ms`);
          this.compositorReady = true;
          for (const waiter of this.readyWaiters.splice(0)) {
            waiter();
          }
          config.onReady?.();
          break;
        case 'bench-done':
          this.finished = true;
          config.onBenchDone?.(message.report);
          break;
        case 'fatal':
          this.finished = true;
          config.onFatal?.(`compositor: ${message.message}`);
          break;
        case 'first-sharp':
          config.onFirstSharp?.(message.atEpochMs);
          break;
        case 'flushed':
          for (const waiter of this.flushWaiters.splice(0)) {
            waiter();
          }
          break;
        case 'probe-reply':
          break;
        case 'need-chars':
          for (const page of message.pages) {
            void this.sendChars(page);
          }
          break;
        case 'selection':
          config.onSelection?.({
            spans: message.spans,
            text: message.text,
            rect: message.rect === null ? null : toCss(message.rect),
          });
          break;
        case 'mark-click':
          config.onMarkClick?.(message.id, toCss(message.rect));
          break;
        case 'cursor':
          canvas.style.cursor = CURSORS[message.cursor];
          break;
        case 'need-lines':
          for (const page of message.pages) {
            void this.sendLines(page);
          }
          break;
        case 'region':
          config.onRegion?.(message.region, message.rect === null ? null : toCss(message.rect));
          break;
      }
    });
    worker.addEventListener('error', (event) => {
      this.finished = true;
      config.onFatal?.(`compositor failed to load: ${event.message}`);
    });

    // Listening starts before the host is asked to post anything.
    let initSent = false;
    const bufferedCropBatches: SessionCropsPayload[] = [];
    if (bench === null) {
      void listen<SessionCropsPayload>(SESSION_CROPS_EVENT, (event) => {
        if (this.finished) {
          return;
        }
        const payload = event.payload;
        if (
          payload === null ||
          payload === undefined ||
          !Array.isArray(payload.crops) ||
          payload.crops.length === 0
        ) {
          return;
        }
        if (!initSent) {
          bufferedCropBatches.push(payload);
          return;
        }
        if (this.session !== null && payload.session === this.session.id) {
          this.send({ type: 'session-crops', crops: payload.crops });
        }
      }).then(
        (unlisten) => {
          if (this.finished) {
            unlisten();
          } else {
            this.unlistenCrops = unlisten;
          }
        },
        () => {
          // Non-Tauri unit test or standalone benchmark harness without the event plugin.
        },
      );
    }
    const received = inbox();
    const selectionStarted = performance.now();
    const { evidence, plan, session, buffers } = await withReaderSessionLock(async () => {
      if (config.signal?.aborted) {
        throw createAbortError();
      }
      let nextEvidence: DeliveryEvidence;
      let nextPlan: DeliveryPlan;
      let probedNow = false;
      if (knownPlan !== null && bench === null) {
        nextEvidence = knownPlan.evidence;
        nextPlan = { ...knownPlan.plan, rejected: [] };
      } else {
        probedNow = received !== null && options.delivery !== 'a';
        nextEvidence = await gatherDeliveryEvidence(worker, received, options);
        nextPlan = planDelivery(options.delivery, nextEvidence);
        knownPlan = {
          evidence: nextEvidence,
          plan: { ...nextPlan, rejected: [...nextPlan.rejected] },
        };
      }
      if (config.signal?.aborted) {
        if (probedNow) {
          await invoke('close_session', { session: null }).catch(() => {});
        }
        throw createAbortError();
      }
      const opened = await openFirstWorkingPath(
        config.document,
        config.documentId,
        config.ephemeralId,
        nextPlan,
        options.workers,
        received,
      );
      if (config.signal?.aborted) {
        await invoke('close_session', { session: opened.session.id }).catch(() => {});
        throw createAbortError();
      }
      return {
        evidence: nextEvidence,
        plan: nextPlan,
        session: opened.session,
        buffers: opened.buffers,
      };
    });
    for (const { path, reason } of plan.rejected) {
      console.warn(`delivery path ${path} is not available: ${reason}`);
    }
    this.session = session;
    documentIdHolder.id = session.documentId;
    this.report = {
      session,
      sharedBufferProbes: evidence.workerProbes,
      deliverySelection: {
        requested: options.delivery,
        path: session.delivery,
        rejected: plan.rejected,
        evidence,
        elapsedMs: performance.now() - selectionStarted,
      },
    };

    const ring = session.delivery === 'b' ? createSabRing(SAB_RING_CAPACITY) : null;
    if (buffers !== null && ring !== null) {
      this.pump = new RingPump(buffers.slab, buffers.ring, new SabRingProducer(ring), (ms) =>
        this.copySamples.add(ms),
      );
    }

    const devicePixels = (element: HTMLElement): { width: number; height: number } => ({
      width: Math.max(1, Math.round(element.clientWidth * devicePixelRatio)),
      height: Math.max(1, Math.round(element.clientHeight * devicePixelRatio)),
    });

    const size = devicePixels(canvas);
    const offscreen = canvas.transferControlToOffscreen();
    this.transferredOffscreen = true;
    const direct = session.delivery === 'c' ? buffers : null;
    const tileBudgetBytes =
      options.tileBudgetMb !== null
        ? options.tileBudgetMb * 1024 * 1024
        : options.gpuLayers !== null
          ? options.gpuLayers * TILE_BYTES
          : null;
    const initMessage: ToWorker = {
      type: 'init',
      canvas: offscreen,
      width: size.width,
      height: size.height,
      session,
      ring,
      direct: direct !== null ? { slab: direct.slab, ring: direct.ring } : null,
      // The compositor plays scripted scenarios, and the memory scenario is not one of those.
      bench: measuringMemory ? null : bench,
      devicePixelRatio,
      comfortableScale: bench?.zoom ?? 1.5 * devicePixelRatio,
      prefersReducedMotion: isMotionReduced(),
      ...(config.pageTurnStyle !== undefined
        ? { pageTurnStyle: isMotionReduced() ? ('none' as const) : config.pageTurnStyle }
        : {}),
      ...(config.animationPreference !== undefined ? { animationPreference: config.animationPreference } : {}),
      screenWidth: Math.round(screen.width * devicePixelRatio),
      screenHeight: Math.round(screen.height * devicePixelRatio),
      tileBudgetBytes,
      ...(config.initialState !== undefined ? { initialState: config.initialState } : {}),
      ...(config.colorSettings !== undefined && config.colorSettings !== null
        ? { colorSettings: normalizePageColorSettings(config.colorSettings) }
        : {}),
      ...(config.autoCrop !== undefined ? { autoCrop: config.autoCrop } : {}),
    };
    this.send(
      initMessage,
      direct !== null ? [offscreen, direct.slab, direct.ring] : [offscreen],
    );
    initSent = true;
    for (const batch of bufferedCropBatches.splice(0)) {
      if (batch.session === session.id && batch.crops.length > 0) {
        this.send({ type: 'session-crops', crops: batch.crops });
      }
    }

    this.resizeObserver = new ResizeObserver(() => {
      const { width, height } = devicePixels(canvas);
      this.send({ type: 'resize', width, height });
    });
    this.resizeObserver.observe(canvas);

    forwardInput(
      canvas,
      (message) => this.send(message),
      () => this.lastStatus,
      () => this.activeTool,
      config.shortcuts,
      this.listeners.signal,
      {
        stopKeyHoldRef: this.stopKeyHoldRef,
        cancelCurlRef: this.cancelCurlRef,
      },
    );

    let lastFrame = 0;
    const onAnimationFrame = (now: number): void => {
      this.mainRafId = 0;
      if (this.finished) {
        return;
      }
      if (lastFrame > 0) {
        this.mainFrameIntervals.add(now - lastFrame);
      }
      lastFrame = now;
      this.pump?.poll();
      if (!this.finished) {
        this.mainRafId = requestAnimationFrame(onAnimationFrame);
      }
    };
    // Only Path B needs the main thread for tiles, but measuring its responsiveness on both
    // paths is what shows whether the stress test really happened.
    if (this.pump !== null || (bench !== null && !measuringMemory)) {
      this.mainRafId = requestAnimationFrame(onAnimationFrame);
    }
  }

  /** Fetches a page's characters from the host and hands them to the compositor. */
  private async sendChars(page: number): Promise<void> {
    const session = this.session;
    if (session === null || this.finished) {
      return;
    }
    try {
      const bytes = await invoke<ArrayBuffer | number[]>('page_chars', { session: session.id, page });
      const buffer = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer;
      this.send({ type: 'chars', page, buffer }, [buffer]);
    } catch (error) {
      console.warn(`page ${page}'s characters`, error);
      this.send({ type: 'chars', page, buffer: null });
    }
  }

  /**
   * Sends the compositor a page's lines. The host traces a page it has none of ahead of the rest
   * of the background and answers empty meanwhile, so an empty answer is asked again a moment
   * later; after a while the compositor is told to ask again when it wants them.
   */
  private async sendLines(page: number): Promise<void> {
    for (let tries = 0; tries < LINES_TRIES; tries++) {
      const session = this.session;
      if (session === null || this.finished) {
        return;
      }
      try {
        const bytes = await invoke<ArrayBuffer | number[]>('line_model', { session: session.id, page });
        const buffer = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer;
        if (buffer.byteLength > 0) {
          this.send({ type: 'lines', page, buffer, retry: false }, [buffer]);
          return;
        }
      } catch (error) {
        console.warn(`page ${page}'s lines`, error);
        this.send({ type: 'lines', page, buffer: null, retry: false });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, LINES_RETRY_MS));
    }
    this.send({ type: 'lines', page, buffer: null, retry: true });
  }

  /** What a press on a page does: select text, or draw on the picture along lines, a box or a stroke. */
  /** The person's motion preference changed: true holds every page turn still. */
  setReducedMotion(on: boolean): void {
    this.send({ type: 'set-reduced-motion', on });
  }

  /** Applies the effective `PageTurnStyle` (`'none'` when motion is reduced) while preserving user choice. */
  setPageTurnStyle(pageTurnStyle: PageTurnStyle, animationPreference?: boolean): void {
    const effective: PageTurnStyle = isMotionReduced() ? 'none' : pageTurnStyle;
    this.send({
      type: 'set-page-turn-style',
      pageTurnStyle: effective,
      ...(animationPreference !== undefined ? { animationPreference } : {}),
    });
  }

  /** Applies perceptual reading color filter, contrast, and scan gamma live to the compositor. */
  setColorSettings(settings: Partial<PageColorSettings>): void {
    this.send({
      type: 'set-color-filter',
      settings: normalizePageColorSettings(settings),
    });
  }

  /** Toggles non-destructive Smart Auto-Crop live on the compositor worker. */
  setAutoCrop(on: boolean): void {
    this.send({ type: 'set-auto-crop', autoCrop: on });
  }

  /** Forwards incremental per-page `CropBox` bounds to the compositor worker. */
  setPageCrops(crops: SessionPageCrop[]): void {
    if (crops.length > 0) {
      this.send({ type: 'session-crops', crops });
    }
  }

  setTool(tool: Tool): void {
    this.activeTool = tool;
    this.send({ type: 'set-tool', tool });
  }

  setSnap(on: boolean): void {
    this.send({ type: 'set-snap', on });
  }

  /** Every mark to draw, replacing the ones before. */
  setMarks(marks: import('../compositor/annotator').FixedMark[]): void {
    this.send({ type: 'marks', marks });
  }

  clearSelection(): void {
    this.send({ type: 'clear-selection' });
  }

  /** Guarantees any held directional turn key stops advancing pages immediately. */
  stopTurnHold(): void {
    if (this.stopKeyHoldRef.current !== null) {
      this.stopKeyHoldRef.current();
    } else {
      this.send({ type: 'turn-hold-stop' });
    }
  }

  /** Cancels an active margin pointer-curl drag if one is in progress (`true` if cancelled). */
  cancelActiveCurlGesture(): boolean {
    return this.cancelCurlRef.current?.() ?? false;
  }

  /** How many shared slots arrived damaged, for the benchmark report. */
  badSlots(): number {
    return this.pump?.badSlots ?? 0;
  }

  private dispose(destroyedInWorker = false): void {
    this.finished = true;
    if (this.mainRafId !== 0) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.mainRafId);
      }
      this.mainRafId = 0;
    }
    this.pump = null;
    if (this.unlistenCrops !== null) {
      const stopCrops = this.unlistenCrops;
      this.unlistenCrops = null;
      stopCrops();
    }
    this.listeners.abort();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter();
    }
    if (!this.transferredOffscreen) {
      try {
        this.config.canvas.width = 0;
        this.config.canvas.height = 0;
      } catch {
        // Mock or locked canvas in unit tests.
      }
    }
    if (!this.workerDestroyed) {
      if (!destroyedInWorker && this.transferredOffscreen) {
        try {
          this.worker.postMessage({ type: 'destroy' } satisfies ToWorker);
        } catch {
          // Ignore if worker is already closing.
        }
      }
      this.workerDestroyed = true;
      this.worker.terminate();
    }
  }

  /**
   * Closes the document: the compositor flushes any pending position and Explicitly frees its
   * WebGL2 resources, then the host stops the render pool and releases the WebView2 buffers.
   */
  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closePromise = (async () => {
      const sessionId = this.session?.id ?? null;
      this.session = null;
      let destroyedInWorker = false;
      if (this.compositorReady && !this.finished) {
        // The last move may still be waiting out its pause before being sent: it is sent now, and
        // GPU resources are explicitly released on the worker thread before termination.
        await Promise.race([
          new Promise<void>((resolve) => {
            this.flushWaiters.push(() => {
              destroyedInWorker = true;
              resolve();
            });
            this.send({ type: 'flush', destroy: true });
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 1000)),
        ]);
        await Promise.all([...this.saving]);
      }
      this.dispose(destroyedInWorker);
      await invoke('close_session', { session: sessionId });
    })();
    return this.closePromise;
  }
}
