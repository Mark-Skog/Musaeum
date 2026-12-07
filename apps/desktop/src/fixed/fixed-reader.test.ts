import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FromWorker, ProbeRequest, ToWorker } from '../compositor/messages';
import {
  PROBE_HOST_WORD,
  PROBE_MAGIC,
  PROBE_SCRIPT_WORD,
  RING_MAGIC,
  SESSION_CROPS_EVENT,
  type SessionCropsPayload,
  type SessionInfo,
  SLAB_MAGIC,
  type StartupOptions,
} from '../protocol';
import type { WebviewSharedBufferEvent } from '../shared-buffer-inbox';

const invokeMock = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();
const eventListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
let unlistenCalls = 0;

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    let set = eventListeners.get(eventName);
    if (set === undefined) {
      set = new Set();
      eventListeners.set(eventName, set);
    }
    set.add(handler);
    return () => {
      unlistenCalls++;
      set?.delete(handler);
    };
  }),
}));

vi.mock('../app/preferences/store', () => ({
  isMotionReduced: () => false,
}));

interface InitSnapshot {
  sessionId: number;
  ringTag: number | null;
  slabTag: number | null;
  initialPage: number | null;
  initialZoom: number | null;
}

function makeBuffer(magic: number, tag = 0, byteLength = 4096): ArrayBuffer {
  const buf = new ArrayBuffer(byteLength);
  const words = new Uint32Array(buf);
  words[0] = magic;
  words[3] = tag;
  return buf;
}

function makeOptions(): StartupOptions {
  return {
    document: null,
    e2e: false,
    epub: null,
    bookProtection: 'full',
    delivery: 'auto',
    deliveryFaults: [],
    workers: 4,
    pullBatch: 8,
    gpuLayers: null,
    tileBudgetMb: null,
    noSandbox: false,
    width: 1280,
    height: 800,
    bench: null,
  };
}

function makeSession(id: number): SessionInfo {
  return {
    id,
    format: 'pdf',
    delivery: 'c',
    pageCount: 402,
    orientation: 'portrait',
    slotCount: 64,
    sandboxed: true,
    openUs: 1500,
    geometryUs: 200,
    pageLayout: null,
    direction: null,
    geometryCached: true,
    documentId: id,
    readingState: null,
    background: { toClassify: 0, toDraw: 0, toTrace: 0 },
  };
}

function makeCanvas(): HTMLCanvasElement {
  return {
    clientWidth: 800,
    clientHeight: 600,
    style: { cursor: '' },
    addEventListener: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    transferControlToOffscreen: () => ({ width: 800, height: 600 }) as unknown as OffscreenCanvas,
  } as unknown as HTMLCanvasElement;
}

describe('FixedReader session lifecycle and shared-buffer serialization', () => {
  let postSharedBuffer: (buffer: ArrayBuffer) => void;
  let probeRegions: ArrayBuffer[];
  let inits: InitSnapshot[];
  let terminatedWorkers: number;
  const savedGlobals: Record<string, unknown> = {};

  beforeEach(() => {
    vi.resetModules();
    invokeMock.mockReset();
    eventListeners.clear();
    unlistenCalls = 0;
    probeRegions = [];
    inits = [];
    terminatedWorkers = 0;

    let sharedListener: ((event: WebviewSharedBufferEvent) => void) | undefined;
    postSharedBuffer = (buffer: ArrayBuffer) => {
      sharedListener?.({ getBuffer: () => buffer } as WebviewSharedBufferEvent);
    };

    class FakeWorker {
      private readonly messageListeners = new Set<(event: MessageEvent<FromWorker>) => void>();
      private readonly held = new Map<string, ArrayBuffer>();

      addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
        if (type === 'message' && typeof listener === 'function') {
          this.messageListeners.add(listener as (event: MessageEvent<FromWorker>) => void);
        }
      }

      removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
        if (type === 'message' && typeof listener === 'function') {
          this.messageListeners.delete(listener as (event: MessageEvent<FromWorker>) => void);
        }
      }

      postMessage(raw: ToWorker): void {
        queueMicrotask(() => {
          if (raw.type === 'probe') {
            this.handleProbe(raw);
            return;
          }
          if (raw.type === 'init') {
            inits.push({
              sessionId: raw.session.id,
              ringTag: raw.direct ? new Uint32Array(raw.direct.ring)[3] : null,
              slabTag: raw.direct ? new Uint32Array(raw.direct.slab)[3] : null,
              initialPage: raw.initialState?.page ?? null,
              initialZoom: raw.initialState?.zoom ?? null,
            });
            this.emit({
              type: 'ready',
              gpu: 'mock-webgl2',
              pageCount: raw.session.pageCount,
              clockRttMs: 0.2,
            });
            return;
          }
          if (raw.type === 'flush') {
            this.emit({ type: 'flushed' });
          }
        });
      }

      terminate(): void {
        terminatedWorkers++;
        this.messageListeners.clear();
      }

      private handleProbe(req: ProbeRequest): void {
        if (req.step === 'take') {
          this.held.set(req.label, req.buffer);
          this.emit({
            type: 'probe-reply',
            label: req.label,
            byteLength: req.buffer.byteLength,
            firstWord: PROBE_MAGIC,
            hostWord: 0,
            workerHasWebviewApi: false,
          });
          return;
        }
        const buf = this.held.get(req.label);
        if (req.step === 'read') {
          const hostWord = buf ? Atomics.load(new Uint32Array(buf), PROBE_HOST_WORD) : 0;
          this.emit({
            type: 'probe-reply',
            label: req.label,
            byteLength: buf?.byteLength ?? 0,
            firstWord: PROBE_MAGIC,
            hostWord,
            workerHasWebviewApi: false,
          });
          return;
        }
        if (req.step === 'write') {
          if (buf) {
            Atomics.store(new Uint32Array(buf), PROBE_SCRIPT_WORD, req.value);
          }
          this.emit({
            type: 'probe-reply',
            label: req.label,
            byteLength: buf?.byteLength ?? 0,
            firstWord: PROBE_MAGIC,
            hostWord: 0,
            workerHasWebviewApi: false,
          });
          return;
        }
        if (req.step === 'forget') {
          this.held.delete(req.label);
          this.emit({
            type: 'probe-reply',
            label: req.label,
            byteLength: 0,
            firstWord: 0,
            hostWord: 0,
            workerHasWebviewApi: false,
          });
        }
      }

      private emit(data: FromWorker): void {
        for (const listener of [...this.messageListeners]) {
          listener({ data } as MessageEvent<FromWorker>);
        }
      }
    }

    class FakeResizeObserver {
      observe(): void {}
      disconnect(): void {}
    }

    for (const key of [
      'window',
      'screen',
      'devicePixelRatio',
      'crossOriginIsolated',
      'requestAnimationFrame',
      'Worker',
      'ResizeObserver',
    ]) {
      savedGlobals[key] = (globalThis as Record<string, unknown>)[key];
    }

    Object.assign(globalThis, {
      window: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        chrome: {
          webview: {
            addEventListener: (_type: string, cb: (event: WebviewSharedBufferEvent) => void) => {
              sharedListener = cb;
            },
          },
        },
      },
      screen: { width: 1920, height: 1080 },
      devicePixelRatio: 1,
      crossOriginIsolated: true,
      requestAnimationFrame: vi.fn(() => 1),
      Worker: FakeWorker,
      ResizeObserver: FakeResizeObserver,
    });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedGlobals)) {
      if (value === undefined) {
        delete (globalThis as Record<string, unknown>)[key];
      } else {
        (globalThis as Record<string, unknown>)[key] = value;
      }
    }
  });

  function installDefaultHostMock(openDelaysMs: number[] = []): {
    openCalls: string[];
    closeCalls: (number | null)[];
  } {
    let nextSessionId = 1;
    const openCalls: string[] = [];
    const closeCalls: (number | null)[] = [];

    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === 'open_delivery_probe') {
        const ro = makeBuffer(PROBE_MAGIC);
        const rw = makeBuffer(PROBE_MAGIC);
        probeRegions = [ro, rw];
        postSharedBuffer(ro);
        postSharedBuffer(rw);
        return;
      }
      if (cmd === 'probe_exchange') {
        const value = (args?.value as number) >>> 0;
        return probeRegions.map((region) => {
          const words = new Uint32Array(region);
          Atomics.store(words, PROBE_HOST_WORD, value);
          return Atomics.load(words, PROBE_SCRIPT_WORD);
        });
      }
      if (cmd === 'open_session') {
        const req = args?.args as { document: string };
        const id = nextSessionId++;
        openCalls.push(req.document);
        postSharedBuffer(makeBuffer(RING_MAGIC, id));
        postSharedBuffer(makeBuffer(SLAB_MAGIC, id));
        const waitMs = openDelaysMs.shift() ?? 0;
        if (waitMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
        return makeSession(id);
      }
      if (cmd === 'close_session') {
        closeCalls.push((args?.session as number | null | undefined) ?? null);
        return;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    return { openCalls, closeCalls };
  }

  it('skips host probe and session spawn when aborted synchronously (React StrictMode mount)', async () => {
    const { openCalls, closeCalls } = installDefaultHostMock();
    const { FixedReader } = await import('./fixed-reader');
    const options = makeOptions();

    const firstAbort = new AbortController();
    const secondAbort = new AbortController();

    const firstOpen = FixedReader.open({
      options,
      canvas: makeCanvas(),
      document: 'synthetic-large.pdf',
      shortcuts: false,
      bench: null,
      signal: firstAbort.signal,
    });
    // StrictMode unmounts the first effect synchronously before microtasks flush, then mounts #2.
    firstAbort.abort();
    const secondOpen = FixedReader.open({
      options,
      canvas: makeCanvas(),
      document: 'synthetic-large.pdf',
      shortcuts: false,
      bench: null,
      signal: secondAbort.signal,
    });

    await expect(firstOpen).rejects.toMatchObject({ name: 'AbortError' });
    const reader = await secondOpen;
    await reader.ready();

    expect(openCalls).toEqual(['synthetic-large.pdf']);
    expect(closeCalls).toEqual([]);
    expect(reader.session?.id).toBe(1);
    expect(inits).toEqual([{ sessionId: 1, ringTag: 1, slabTag: 1, initialPage: null, initialZoom: null }]);
    expect(terminatedWorkers).toBe(1);

    // Idempotent close sends the exact session id once.
    await Promise.all([reader.close(), reader.close()]);
    expect(closeCalls).toEqual([1]);
  });

  it('serializes overlapping opens and drains/closes a slow session aborted mid-startup without buffer mix-up', async () => {
    const { openCalls, closeCalls } = installDefaultHostMock([40, 5]);
    const { FixedReader } = await import('./fixed-reader');
    const options = makeOptions();

    const firstAbort = new AbortController();
    const firstOpen = FixedReader.open({
      options,
      canvas: makeCanvas(),
      document: 'slow-first.pdf',
      shortcuts: false,
      bench: null,
      signal: firstAbort.signal,
    });

    // Let open_session #1 enter its slow worker startup, then abort #1 and immediately start #2.
    await new Promise((resolve) => setTimeout(resolve, 10));
    firstAbort.abort();
    const secondOpen = FixedReader.open({
      options,
      canvas: makeCanvas(),
      document: 'second.pdf',
      shortcuts: false,
      bench: null,
    });

    await expect(firstOpen).rejects.toMatchObject({ name: 'AbortError' });
    const secondReader = await secondOpen;
    await secondReader.ready();

    expect(openCalls).toEqual(['slow-first.pdf', 'second.pdf']);
    // Session 1 was cleanly closed by id before Session 2 opened, and Session 2 got its own buffers.
    expect(closeCalls).toEqual([1]);
    expect(secondReader.session?.id).toBe(2);
    expect(inits).toEqual([{ sessionId: 2, ringTag: 2, slabTag: 2, initialPage: null, initialZoom: null }]);

    await secondReader.close();
    expect(closeCalls).toEqual([1, 2]);
  });

  it('aborts intermediate tabs on rapid Tab A -> Tab B -> Tab C -> Home -> Tab A stress switching with <= 1 active session', async () => {
    let nextSessionId = 1;
    let activeSessions = 0;
    let peakActiveSessions = 0;
    const openCalls: string[] = [];
    const closeCalls: (number | null)[] = [];

    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === 'open_delivery_probe') {
        const ro = makeBuffer(PROBE_MAGIC);
        const rw = makeBuffer(PROBE_MAGIC);
        probeRegions = [ro, rw];
        postSharedBuffer(ro);
        postSharedBuffer(rw);
        return;
      }
      if (cmd === 'probe_exchange') {
        const value = (args?.value as number) >>> 0;
        return probeRegions.map((region) => {
          const words = new Uint32Array(region);
          Atomics.store(words, PROBE_HOST_WORD, value);
          return Atomics.load(words, PROBE_SCRIPT_WORD);
        });
      }
      if (cmd === 'open_session') {
        const req = args?.args as { document: string };
        const id = nextSessionId++;
        openCalls.push(req.document);
        activeSessions++;
        peakActiveSessions = Math.max(peakActiveSessions, activeSessions);
        postSharedBuffer(makeBuffer(RING_MAGIC, id));
        postSharedBuffer(makeBuffer(SLAB_MAGIC, id));
        await new Promise((resolve) => setTimeout(resolve, 25));
        return makeSession(id);
      }
      if (cmd === 'close_session') {
        const closedId = (args?.session as number | null | undefined) ?? null;
        closeCalls.push(closedId);
        if (closedId !== null && activeSessions > 0) {
          activeSessions--;
        }
        return;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const { FixedReader } = await import('./fixed-reader');
    const options = makeOptions();

    const abortA1 = new AbortController();
    const abortB = new AbortController();
    const abortC = new AbortController();

    // Start Tab A, let it enter open_session, then rapidly switch -> Tab B -> Tab C -> Home
    const openA1 = FixedReader.open({
      options,
      canvas: makeCanvas(),
      document: 'tab-a.pdf',
      documentId: 101,
      shortcuts: false,
      bench: null,
      signal: abortA1.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    abortA1.abort();
    const openB = FixedReader.open({
      options,
      canvas: makeCanvas(),
      document: 'tab-b.pdf',
      documentId: 102,
      shortcuts: false,
      bench: null,
      signal: abortB.signal,
    });
    abortB.abort();
    const openC = FixedReader.open({
      options,
      canvas: makeCanvas(),
      document: 'tab-c.pdf',
      documentId: 103,
      shortcuts: false,
      bench: null,
      signal: abortC.signal,
    });
    // Switch to Home: abort C as well
    abortC.abort();

    await expect(openA1).rejects.toMatchObject({ name: 'AbortError' });
    await expect(openB).rejects.toMatchObject({ name: 'AbortError' });
    await expect(openC).rejects.toMatchObject({ name: 'AbortError' });

    // On Home: 0 active sessions, and queued intermediate tabs B and C never even called open_session!
    expect(activeSessions).toBe(0);
    expect(peakActiveSessions).toBe(1);
    expect(openCalls).toEqual(['tab-a.pdf']);
    expect(closeCalls).toEqual([1]);

    // Return to Tab A with its saved snapshot: opens cleanly at exact page & zoom
    const readerA2 = await FixedReader.open({
      options,
      canvas: makeCanvas(),
      document: 'tab-a.pdf',
      documentId: 101,
      initialState: {
        page: 42,
        u: 0.15,
        v: 0.68,
        progress: 0.1,
        mode: 'continuous',
        pageTurnAnimation: false,
        zoom: 1.75,
        spreads: 'double',
      },
      shortcuts: false,
      bench: null,
    });
    await readerA2.ready();

    expect(activeSessions).toBe(1);
    expect(peakActiveSessions).toBe(1);
    expect(openCalls).toEqual(['tab-a.pdf', 'tab-a.pdf']);
    expect(inits).toEqual([
      { sessionId: 2, ringTag: 2, slabTag: 2, initialPage: 42, initialZoom: 1.75 },
    ]);

    // Suspend back to Home: session closes deterministically -> 0 active sessions
    await readerA2.close();
    expect(activeSessions).toBe(0);
    expect(closeCalls).toEqual([1, 2]);
  });

  it('disambiguates outer-margin pointer-curl drags from center text selection and cancels on Escape', async () => {
    installDefaultHostMock();
    const sentMessages: ToWorker[] = [];
    const canvasHandlers = new Map<string, (ev: Record<string, unknown>) => void>();
    const windowHandlers = new Map<string, (ev: Record<string, unknown>) => void>();
    let capturedId: number | null = null;

    class CapturingWorker {
      private readonly listeners = new Set<(event: MessageEvent<FromWorker>) => void>();

      addEventListener(type: string, cb: EventListenerOrEventListenerObject): void {
        if (type === 'message' && typeof cb === 'function') {
          this.listeners.add(cb as (event: MessageEvent<FromWorker>) => void);
        }
      }
      removeEventListener(type: string, cb: EventListenerOrEventListenerObject): void {
        if (type === 'message' && typeof cb === 'function') {
          this.listeners.delete(cb as (event: MessageEvent<FromWorker>) => void);
        }
      }
      terminate(): void {
        this.listeners.clear();
      }
      private emit(data: FromWorker): void {
        for (const listener of [...this.listeners]) {
          listener({ data } as MessageEvent<FromWorker>);
        }
      }
      postMessage(raw: ToWorker): void {
        sentMessages.push(raw);
        queueMicrotask(() => {
          if (raw.type === 'init') {
            this.emit({ type: 'ready', gpu: 'mock', pageCount: 10, clockRttMs: 0.1 });
            this.emit({
              type: 'status',
              mode: 'paginated',
              animating: true,
              animationPreference: true,
              pageTurnStyle: 'curl',
              curlZones: {
                forward: { minX: 620, maxX: 700, minY: 40, maxY: 560 },
                backward: null,
              },
              spreads: 'single',
              zoom: 1,
              page: 0,
              pageCount: 10,
              u: 0,
              v: 0,
              progress: 0,
            });
          } else if (raw.type === 'flush') {
            this.emit({ type: 'flushed' });
          }
        });
      }
    }

    (globalThis as Record<string, unknown>).Worker = CapturingWorker;
    ((globalThis as Record<string, unknown>).window as Record<string, unknown>).addEventListener = (
      type: string,
      cb: (ev: Record<string, unknown>) => void,
    ) => {
      windowHandlers.set(type, cb);
    };

    const testCanvas = {
      clientWidth: 800,
      clientHeight: 600,
      style: { cursor: '' },
      addEventListener: (type: string, cb: (ev: Record<string, unknown>) => void) => {
        canvasHandlers.set(type, cb);
      },
      setPointerCapture: (id: number) => {
        capturedId = id;
      },
      hasPointerCapture: (id: number) => capturedId === id,
      releasePointerCapture: () => {
        capturedId = null;
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
      transferControlToOffscreen: () => ({ width: 800, height: 600 }) as unknown as OffscreenCanvas,
    } as unknown as HTMLCanvasElement;

    const { FixedReader } = await import('./fixed-reader');
    const reader = await FixedReader.open({
      options: { ...makeOptions(), delivery: 'a' },
      canvas: testCanvas,
      document: 'curl-disambig.pdf',
      pageTurnStyle: 'curl',
      shortcuts: false,
      bench: null,
    });
    await reader.ready();
    sentMessages.length = 0;

    // 1. Drag in center of page (400, 300) -> normal `pointer` events for text selection/annotations
    canvasHandlers.get('pointerdown')?.({ button: 0, pointerId: 1, clientX: 400, clientY: 300 });
    canvasHandlers.get('pointermove')?.({ button: 0, pointerId: 1, clientX: 350, clientY: 300, timeStamp: 16 });
    canvasHandlers.get('pointerup')?.({ type: 'pointerup', button: 0, pointerId: 1, clientX: 350, clientY: 300 });
    expect(sentMessages.map((m) => m.type)).toEqual(['pointer', 'pointer', 'pointer']);

    sentMessages.length = 0;

    // 2. Drag from outer right margin (660, 480) -> `pointer-curl-start` -> `pointer-curl-move` -> `pointer-curl-end`
    canvasHandlers.get('pointerdown')?.({ button: 0, pointerId: 2, clientX: 660, clientY: 480 });
    canvasHandlers.get('pointermove')?.({ button: 0, pointerId: 2, clientX: 520, clientY: 460, timeStamp: 32 });
    canvasHandlers.get('pointerup')?.({ type: 'pointerup', button: 0, pointerId: 2, clientX: 380, clientY: 450 });
    expect(sentMessages.map((m) => m.type)).toEqual([
      'pointer-curl-start',
      'pointer-curl-move',
      'pointer-curl-end',
    ]);

    sentMessages.length = 0;

    // 3. Escape mid-drag -> `pointer-curl-cancel`
    canvasHandlers.get('pointerdown')?.({ button: 0, pointerId: 3, clientX: 660, clientY: 480 });
    canvasHandlers.get('pointermove')?.({ button: 0, pointerId: 3, clientX: 500, clientY: 470, timeStamp: 64 });
    windowHandlers.get('keydown')?.({
      key: 'Escape',
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    });
    expect(sentMessages.map((m) => m.type)).toEqual([
      'pointer-curl-start',
      'pointer-curl-move',
      'pointer-curl-cancel',
    ]);

    sentMessages.length = 0;

    // 4. Held ArrowRight sends 1 `turn-hold-start`, ignores OS auto-repeat, and sends mandatory `turn-hold-stop` on keyup / blur
    windowHandlers.get('keydown')?.({
      key: 'ArrowRight',
      repeat: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      target: null,
      preventDefault: () => {},
    });
    windowHandlers.get('keydown')?.({
      key: 'ArrowRight',
      repeat: true,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      target: null,
      preventDefault: () => {},
    });
    windowHandlers.get('keyup')?.({ key: 'ArrowRight' });
    expect(sentMessages).toEqual([
      { type: 'turn-hold-start', step: 1 },
      { type: 'turn-hold-stop' },
    ]);

    sentMessages.length = 0;
    windowHandlers.get('keydown')?.({
      key: 'ArrowLeft',
      repeat: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      target: null,
      preventDefault: () => {},
    });
    windowHandlers.get('blur')?.({});
    expect(sentMessages).toEqual([
      { type: 'turn-hold-start', step: -1 },
      { type: 'turn-hold-stop' },
    ]);

    // Modifier chord (e.g. Ctrl+, opening Preferences) or outside-canvas click also forces turn-hold-stop
    sentMessages.length = 0;
    windowHandlers.get('keydown')?.({
      key: 'PageDown',
      repeat: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      target: null,
      preventDefault: () => {},
    });
    windowHandlers.get('keydown')?.({
      key: ',',
      repeat: false,
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: true,
      target: null,
      preventDefault: () => {},
    });
    expect(sentMessages).toEqual([
      { type: 'turn-hold-start', step: 1 },
      { type: 'turn-hold-stop' },
    ]);

    await reader.close();
  });

  it('streams initial autoCrop & cached crops, forwards matching session-crops events, and unlistens deterministically on close', async () => {
    installDefaultHostMock();
    const sentToWorker: ToWorker[] = [];

    class CropSpyWorker {
      private readonly listeners = new Set<(event: MessageEvent<FromWorker>) => void>();
      addEventListener(type: string, cb: EventListenerOrEventListenerObject): void {
        if (type === 'message' && typeof cb === 'function') {
          this.listeners.add(cb as (event: MessageEvent<FromWorker>) => void);
        }
      }
      removeEventListener(type: string, cb: EventListenerOrEventListenerObject): void {
        if (type === 'message' && typeof cb === 'function') {
          this.listeners.delete(cb as (event: MessageEvent<FromWorker>) => void);
        }
      }
      terminate(): void {
        this.listeners.clear();
      }
      postMessage(raw: ToWorker): void {
        sentToWorker.push(raw);
        queueMicrotask(() => {
          if (raw.type === 'init') {
            for (const fn of [...this.listeners]) {
              fn({
                data: { type: 'ready', gpu: 'mock', pageCount: 10, clockRttMs: 0.1 },
              } as MessageEvent<FromWorker>);
            }
          } else if (raw.type === 'flush') {
            for (const fn of [...this.listeners]) {
              fn({ data: { type: 'flushed' } } as MessageEvent<FromWorker>);
            }
          }
        });
      }
    }

    (globalThis as Record<string, unknown>).Worker = CropSpyWorker;

    const { FixedReader } = await import('./fixed-reader');
    const reader = await FixedReader.open({
      options: { ...makeOptions(), delivery: 'a' },
      canvas: makeCanvas(),
      document: 'auto-crop.pdf',
      autoCrop: true,
      shortcuts: false,
      bench: null,
    });
    await reader.ready();

    const initMsg = sentToWorker.find((m) => m.type === 'init');
    expect(initMsg?.type === 'init' && initMsg.autoCrop).toBe(true);
    expect(eventListeners.get(SESSION_CROPS_EVENT)?.size).toBe(1);

    // Emit stale session id (999) -> ignored; emit active session id (1) -> forwarded to worker
    const emitCrops = (payload: SessionCropsPayload): void => {
      for (const fn of [...(eventListeners.get(SESSION_CROPS_EVENT) ?? [])]) {
        fn({ payload });
      }
    };
    emitCrops({
      session: 999,
      crops: [{ page: 0, left: 0.1, top: 0.1, right: 0.9, bottom: 0.9 }],
    });
    emitCrops({
      session: reader.session!.id,
      crops: [{ page: 2, left: 0.12, top: 0.08, right: 0.88, bottom: 0.92 }],
    });

    reader.setAutoCrop(false);

    expect(sentToWorker.filter((m) => m.type === 'session-crops')).toEqual([
      {
        type: 'session-crops',
        crops: [{ page: 2, left: 0.12, top: 0.08, right: 0.88, bottom: 0.92 }],
      },
    ]);
    expect(sentToWorker.filter((m) => m.type === 'set-auto-crop')).toEqual([
      { type: 'set-auto-crop', autoCrop: false },
    ]);

    await reader.close();
    expect(eventListeners.get(SESSION_CROPS_EVENT)?.size ?? 0).toBe(0);
    expect(unlistenCalls).toBe(1);
  });
});

describe('TileRenderer explicit WebGL2 GPU resource cleanup on tab suspension', () => {
  it('deletes textures, buffers, VAOs, programs and framebuffers, zeroes OffscreenCanvas, and loses context without spurious restore', async () => {
    const deletedTextures: unknown[] = [];
    const deletedBuffers: unknown[] = [];
    const deletedVaos: unknown[] = [];
    const deletedPrograms: unknown[] = [];
    const deletedShaders: unknown[] = [];
    const deletedFramebuffers: unknown[] = [];
    let loseContextCalls = 0;
    let nextHandle = 1;

    const canvasListeners = new Map<string, Set<(ev: Event) => void>>();
    const loseContextExt = {
      loseContext: () => {
        loseContextCalls++;
        // Simulate browser firing webglcontextlost + webglcontextrestored if listeners remained attached
        let prevented = false;
        const lostEvent = {
          preventDefault() {
            prevented = true;
          },
        } as unknown as Event;
        for (const cb of [...(canvasListeners.get('webglcontextlost') ?? [])]) {
          cb(lostEvent);
        }
        if (prevented) {
          for (const cb of [...(canvasListeners.get('webglcontextrestored') ?? [])]) {
            cb({} as Event);
          }
        }
      },
    };

    const mockGl = {
      MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
      RENDERER: 0x1f01,
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE0: 0x84c0,
      TEXTURE1: 0x84c1,
      TEXTURE_2D: 0x0de1,
      TEXTURE_2D_ARRAY: 0x8c1a,
      RGBA8: 0x8058,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_MAX_LEVEL: 0x813d,
      LINEAR: 0x2601,
      LINEAR_MIPMAP_NEAREST: 0x2701,
      CLAMP_TO_EDGE: 0x812f,
      UNPACK_ALIGNMENT: 0x0cf5,
      ARRAY_BUFFER: 0x8892,
      DYNAMIC_DRAW: 0x88e8,
      FLOAT: 0x1406,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      DEPTH_TEST: 0x0b71,
      BLEND: 0x0be2,
      SRC_ALPHA: 0x0302,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      getParameter: (param: number) => (param === 0x88ff ? 256 : 'Mock GPU'),
      getExtension: (name: string) => (name === 'WEBGL_lose_context' ? loseContextExt : null),
      createShader: () => ({ kind: 'shader', id: nextHandle++ }),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      getShaderInfoLog: () => '',
      deleteShader: (s: unknown) => deletedShaders.push(s),
      createProgram: () => ({ kind: 'program', id: nextHandle++ }),
      attachShader: () => {},
      detachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      getProgramInfoLog: () => '',
      useProgram: () => {},
      deleteProgram: (p: unknown) => deletedPrograms.push(p),
      getUniformLocation: () => ({ kind: 'uniform', id: nextHandle++ }),
      uniform1i: () => {},
      uniform1f: () => {},
      uniform2f: () => {},
      uniform3fv: () => {},
      uniform4f: () => {},
      createTexture: () => ({ kind: 'texture', id: nextHandle++ }),
      activeTexture: () => {},
      bindTexture: () => {},
      texStorage3D: () => {},
      texStorage2D: () => {},
      texParameteri: () => {},
      pixelStorei: () => {},
      deleteTexture: (t: unknown) => deletedTextures.push(t),
      createBuffer: () => ({ kind: 'buffer', id: nextHandle++ }),
      bindBuffer: () => {},
      bufferData: () => {},
      deleteBuffer: (b: unknown) => deletedBuffers.push(b),
      createVertexArray: () => ({ kind: 'vao', id: nextHandle++ }),
      bindVertexArray: () => {},
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      vertexAttribDivisor: () => {},
      deleteVertexArray: (v: unknown) => deletedVaos.push(v),
      createFramebuffer: () => ({ kind: 'fbo', id: nextHandle++ }),
      bindFramebuffer: () => {},
      framebufferTexture2D: () => {},
      deleteFramebuffer: (f: unknown) => deletedFramebuffers.push(f),
      bufferSubData: () => {},
      drawArraysInstanced: () => {},
      generateMipmap: () => {},
      clear: () => {},
      enable: () => {},
      disable: () => {},
      blendFunc: () => {},
      clearColor: () => {},
      viewport: () => {},
    } as unknown as WebGL2RenderingContext;

    const fakeOffscreen = {
      width: 1280,
      height: 800,
      getContext: () => mockGl,
      addEventListener: (type: string, cb: (ev: Event) => void, opts?: AddEventListenerOptions) => {
        let set = canvasListeners.get(type);
        if (!set) {
          set = new Set();
          canvasListeners.set(type, set);
        }
        set.add(cb);
        opts?.signal?.addEventListener('abort', () => set?.delete(cb), { once: true });
      },
    } as unknown as OffscreenCanvas;

    const { TileRenderer } = await import('../compositor/renderer');
    let lostCount = 0;
    let restoredCount = 0;
    const renderer = new TileRenderer(
      fakeOffscreen,
      64 * 1024 * 1024,
      () => lostCount++,
      () => restoredCount++,
    );

    // 6 shaders compiled across 3 programs (tile, mark, curl), immediately detached & deleted after linking
    expect(deletedShaders).toHaveLength(6);

    // Destroy deterministically releases every GPU allocation and loses the WebGL2 context once
    renderer.destroy();
    renderer.destroy(); // Idempotent

    expect(deletedTextures).toHaveLength(3); // tile 2D_ARRAY + frame 2D + curl 1x1 dummy 2D texture
    expect(deletedFramebuffers).toHaveLength(1);
    expect(deletedBuffers).toHaveLength(3); // tileBuffer + markBuffer + curlBuffer
    expect(deletedVaos).toHaveLength(3); // tileVertexArray + markVertexArray + curlVertexArray
    expect(deletedPrograms).toHaveLength(3); // tileProgram + markProgram + curlProgram
    expect(fakeOffscreen.width).toBe(0);
    expect(fakeOffscreen.height).toBe(0);
    expect(loseContextCalls).toBe(1);
    expect(lostCount).toBe(0);
    expect(restoredCount).toBe(0);
  });

  it('deletes 100% of PageFboPool and CurlShaderPipeline GPU resources after full curl rendering, releaseIdle(), and TileRenderer.destroy()', async () => {
    const createdTextures: { id: number }[] = [];
    const deletedTextures: { id: number }[] = [];
    const createdFbos: { id: number }[] = [];
    const deletedFbos: { id: number }[] = [];
    const createdBuffers: { id: number }[] = [];
    const deletedBuffers: { id: number }[] = [];
    const createdVaos: { id: number }[] = [];
    const deletedVaos: { id: number }[] = [];
    const createdPrograms: { id: number }[] = [];
    const deletedPrograms: { id: number }[] = [];
    let nextHandle = 1;

    const mockGl = {
      MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
      MAX_TEXTURE_SIZE: 0x0d33,
      RENDERER: 0x1f01,
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE0: 0x84c0,
      TEXTURE1: 0x84c1,
      TEXTURE_2D: 0x0de1,
      TEXTURE_2D_ARRAY: 0x8c1a,
      RGBA8: 0x8058,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_MAX_LEVEL: 0x813d,
      LINEAR: 0x2601,
      LINEAR_MIPMAP_NEAREST: 0x2701,
      CLAMP_TO_EDGE: 0x812f,
      UNPACK_ALIGNMENT: 0x0cf5,
      ARRAY_BUFFER: 0x8892,
      DYNAMIC_DRAW: 0x88e8,
      FLOAT: 0x1406,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      COLOR_BUFFER_BIT: 0x4000,
      TRIANGLE_STRIP: 0x0005,
      DEPTH_TEST: 0x0b71,
      BLEND: 0x0be2,
      SRC_ALPHA: 0x0302,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      getParameter: (param: number) => (param === 0x88ff ? 256 : param === 0x0d33 ? 4096 : 'Mock GPU'),
      getExtension: (name: string) =>
        name === 'WEBGL_lose_context' ? { loseContext: () => {} } : null,
      createShader: () => ({ id: nextHandle++ }),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      getShaderInfoLog: () => '',
      deleteShader: () => {},
      createProgram: () => {
        const p = { id: nextHandle++ };
        createdPrograms.push(p);
        return p;
      },
      attachShader: () => {},
      detachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      getProgramInfoLog: () => '',
      useProgram: () => {},
      deleteProgram: (p: { id: number }) => deletedPrograms.push(p),
      getUniformLocation: () => ({ id: nextHandle++ }),
      uniform1i: () => {},
      uniform1f: () => {},
      uniform2f: () => {},
      uniform3fv: () => {},
      uniform4f: () => {},
      createTexture: () => {
        const t = { id: nextHandle++ };
        createdTextures.push(t);
        return t;
      },
      activeTexture: () => {},
      bindTexture: () => {},
      texStorage3D: () => {},
      texStorage2D: () => {},
      texParameteri: () => {},
      generateMipmap: () => {},
      pixelStorei: () => {},
      deleteTexture: (t: { id: number }) => deletedTextures.push(t),
      createBuffer: () => {
        const b = { id: nextHandle++ };
        createdBuffers.push(b);
        return b;
      },
      bindBuffer: () => {},
      bufferData: () => {},
      bufferSubData: () => {},
      deleteBuffer: (b: { id: number }) => deletedBuffers.push(b),
      createVertexArray: () => {
        const v = { id: nextHandle++ };
        createdVaos.push(v);
        return v;
      },
      bindVertexArray: () => {},
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      vertexAttribDivisor: () => {},
      deleteVertexArray: (v: { id: number }) => deletedVaos.push(v),
      createFramebuffer: () => {
        const f = { id: nextHandle++ };
        createdFbos.push(f);
        return f;
      },
      bindFramebuffer: () => {},
      framebufferTexture2D: () => {},
      deleteFramebuffer: (f: { id: number }) => deletedFbos.push(f),
      drawArraysInstanced: () => {},
      enable: () => {},
      disable: () => {},
      blendFunc: () => {},
      clearColor: () => {},
      clear: () => {},
      viewport: () => {},
    } as unknown as WebGL2RenderingContext;

    const fakeOffscreen = {
      width: 1280,
      height: 800,
      getContext: () => mockGl,
      addEventListener: () => {},
    } as unknown as OffscreenCanvas;

    const { TileRenderer } = await import('../compositor/renderer');
    const renderer = new TileRenderer(
      fakeOffscreen,
      64 * 1024 * 1024,
      () => {},
      () => {},
    );

    const { evaluateProgrammaticCurl } = await import('../compositor/curl-math');
    const { Annotator } = await import('../compositor/annotator');
    const { FramePlanner } = await import('../compositor/frame-planner');
    const { Reader } = await import('../compositor/reader');
    const { TileCache } = await import('../compositor/tile-cache');

    const widths = new Float32Array([600, 600, 600, 600]);
    const heights = new Float32Array([800, 800, 800, 800]);
    const docReader = new Reader(
      { widths, heights, pageLayout: 'TwoPageRight', direction: 'L2R' },
      { devicePixelRatio: 1, comfortableScale: 1.5, prefersReducedMotion: false, pageTurnStyle: 'curl' },
      null,
    );
    docReader.resize(1280, 800);
    docReader.goToPage(1);
    const cache = new TileCache(renderer.layers);
    const planner = new FramePlanner(widths, heights, cache);
    const annotator = new Annotator(widths, heights, () => {});

    // Exercise asymmetric odd-final-page double-spread FBO capture (spread 1=[1,2] -> spread 2=[3,BLANK]) + curl shader draw pass
    const spreadFbos = renderer.captureSpreadFbos(
      { reader: docReader, widths, heights, cache, planner, annotator, frameNumber: 1, nowMs: 100 },
      1,
      2,
    );
    renderer.renderCurlFrame(spreadFbos, evaluateProgrammaticCurl(0.45, 0.75, true, 'forward', false));
    expect(renderer.pageFboPool.activeSlotCount).toBe(3);

    // Also exercise full 4-slot double-spread FBOs + curl shader draw pass
    for (const [slot, page] of [
      ['currLeft', 0],
      ['currRight', 1],
      ['nextLeft', 2],
      ['nextRight', 3],
    ] as const) {
      renderer.renderPageToFbo(
        slot,
        page,
        { x: 0, y: 0, width: 480, height: 640 },
        1,
        (sink, w, h) => {
          sink.plate(0, 0, w, h);
          sink.mark([10, 10, 80, 10, 80, 24, 10, 24], [1, 0.89, 0.42], [0.55, 0.49, 0.23]);
        },
        { nowMs: 100 },
      );
    }
    expect(renderer.pageFboPool.activeSlotCount).toBe(4);
    expect(renderer.pageFboPool.allocatedBytes).toBe(4 * 480 * 640 * 4);

    // Idle release after 2s frees all 4 FBOs & textures -> 0 residual FBO VRAM
    expect(renderer.releaseIdlePageFbos(2150, 2000)).toBe(4);
    expect(renderer.pageFboPool.activeSlotCount).toBe(0);
    expect(renderer.pageFboPool.allocatedBytes).toBe(0);

    // Exercise single-page curl render (`curr`, `next`), then immediately destroy renderer on tab close
    docReader.setSpreads('single');
    docReader.goToPage(0);
    const singleFbos = renderer.captureSpreadFbos(
      { reader: docReader, widths, heights, cache, planner, annotator, frameNumber: 2, nowMs: 3000 },
      0,
      1,
    );
    renderer.renderCurlFrame(singleFbos, evaluateProgrammaticCurl(0.35, 0.75, false, 'forward', false));
    expect(renderer.pageFboPool.activeSlotCount).toBe(2);

    // Exercise 6-slot 2-leaf overlay curl render (`baseFbos` + `overlayFbos` with `uOverlayOnly = 1`),
    // then immediately destroy renderer on tab close and verify 0 leaked WebGL2 objects
    docReader.setSpreads('double');
    const widths6 = new Float32Array([600, 600, 600, 600, 600, 600, 600]);
    const heights6 = new Float32Array([800, 800, 800, 800, 800, 800, 800]);
    const spreadReader6 = new Reader(
      { widths: widths6, heights: heights6, pageLayout: 'TwoPageRight', direction: 'L2R' },
      { devicePixelRatio: 1, comfortableScale: 1.5, prefersReducedMotion: false, pageTurnStyle: 'curl' },
      null,
    );
    spreadReader6.resize(1280, 800);
    spreadReader6.goToPage(3);
    const planner6 = new FramePlanner(widths6, heights6, cache);
    const annotator6 = new Annotator(widths6, heights6, () => {});
    const baseFbos6 = renderer.captureSpreadFbos(
      { reader: spreadReader6, widths: widths6, heights: heights6, cache, planner: planner6, annotator: annotator6, frameNumber: 3, nowMs: 3200 },
      2,
      3,
      { overlay: false },
    );
    const overlayFbos6 = renderer.captureSpreadFbos(
      { reader: spreadReader6, widths: widths6, heights: heights6, cache, planner: planner6, annotator: annotator6, frameNumber: 3, nowMs: 3200 },
      1,
      2,
      { overlay: true },
    );
    expect(renderer.pageFboPool.activeSlotCount).toBe(6);
    renderer.renderCurlFrame(baseFbos6, evaluateProgrammaticCurl(0.25, 0.75, true, 'forward', false), false);
    renderer.renderCurlFrame(overlayFbos6, evaluateProgrammaticCurl(0.75, 0.75, true, 'forward', false), true);

    renderer.destroy();
    expect(deletedTextures.map((t) => t.id).sort((a, b) => a - b)).toEqual(
      createdTextures.map((t) => t.id).sort((a, b) => a - b),
    );
    expect(deletedFbos.map((f) => f.id).sort((a, b) => a - b)).toEqual(
      createdFbos.map((f) => f.id).sort((a, b) => a - b),
    );
    expect(deletedBuffers.map((b) => b.id).sort((a, b) => a - b)).toEqual(
      createdBuffers.map((b) => b.id).sort((a, b) => a - b),
    );
    expect(deletedVaos.map((v) => v.id).sort((a, b) => a - b)).toEqual(
      createdVaos.map((v) => v.id).sort((a, b) => a - b),
    );
    expect(deletedPrograms.map((p) => p.id).sort((a, b) => a - b)).toEqual(
      createdPrograms.map((p) => p.id).sort((a, b) => a - b),
    );
  });
});
