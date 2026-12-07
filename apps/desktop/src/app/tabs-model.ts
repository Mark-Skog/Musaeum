/**
 * Pure, DOM-free state machine for the unified tab strip: a permanent Library home tab (`'home'`)
 * followed by deduplicated open book tabs, with neighbor focus on close, circular keyboard cycling,
 * direct index selection (`Ctrl+1..Ctrl+9`), and synchronization with library metadata edits/removals.
 */

import type { Tool } from '../compositor/annotator';
import {
  clampPageContrast,
  clampScanGamma,
  isPageColorFilter,
  PAGE_CONTRAST_DEFAULT,
  type PageColorFilter,
  type PageColorSettings,
  type PageTurnStyle,
  SCAN_GAMMA_DEFAULT,
} from '../protocol';
import type { FlowMode } from '../reader/messages';
import type { ReadingStyle } from '../reader/typography';
import type {
  AnnotationKind,
  BookRow,
  EphemeralBookInfo,
  ReaderTarget,
  StandaloneOpenOutcome,
} from './api';

export const HOME_TAB_ID = 'home' as const;
export type HomeTabId = typeof HOME_TAB_ID;
export type TabId = HomeTabId | string;

/** Threshold above which opening multiple selected books asks for confirmation first. */
export const MAX_UNCONFIRMED_BULK_TABS = 15;

export interface HomeTab {
  readonly id: HomeTabId;
  readonly kind: 'home';
  readonly closable: false;
}

export const HOME_TAB: HomeTab = Object.freeze({
  id: HOME_TAB_ID,
  kind: 'home',
  closable: false,
});

/** Fit mode of a fixed-layout document (`zoom === 1` fits page in paginated or width in continuous). */
export type FixedFitMode = 'page' | 'width' | 'manual';

/**
 * Complete per-tab reader state snapshot captured synchronously when suspending a book tab (to
 * `'home'` or another book tab) and restored without visual jumps or default overwrites on return.
 */
export interface ReaderTabSnapshot {
  readonly layout: 'fixed' | 'flow';
  readonly mode?: FlowMode;
  readonly pageTurnAnimation?: boolean;
  readonly pageTurnStyle?: PageTurnStyle;
  readonly pageTurnOverride?: boolean;
  // Reading-surface color filter state & optional per-tab overrides (Block 4B-1 / 4C)
  readonly pageColorFilter?: PageColorFilter;
  readonly pageContrast?: number;
  readonly scanGamma?: number;
  readonly pageColorFilterOverride?: PageColorFilter;
  readonly pageContrastOverride?: number;
  readonly scanGammaOverride?: number;
  // Non-destructive Smart Auto-Crop state & optional per-tab override (Block 4B-2 / 4C)
  readonly autoCrop?: boolean;
  readonly autoCropOverride?: boolean;
  // Fixed-layout state (PDF / DjVu / CBZ / CBR / images)
  readonly page?: number;
  readonly pageCount?: number;
  readonly u?: number;
  readonly v?: number;
  readonly scrollOffset?: number;
  readonly zoom?: number;
  readonly fitMode?: FixedFitMode;
  readonly spreads?: 'auto' | 'single' | 'double';
  readonly tool?: Tool;
  readonly snap?: boolean;
  // Flowing-layout state (EPUB / MOBI / AZW3 / FB2)
  readonly readerCfi?: string | null;
  readonly section?: number;
  readonly progress?: number | null;
  readonly locator?: Readonly<Record<string, unknown>> | null;
  readonly style?: ReadingStyle;
  // Auxiliary reader panels & search/filter state
  readonly tocOpen?: boolean;
  readonly bookmarksOpen?: boolean;
  readonly annotationsOpen?: boolean;
  readonly annotationSearch?: string;
  readonly annotationFilterColors?: readonly string[];
  readonly annotationFilterKind?: 'all' | AnnotationKind;
  readonly annotationFilterOrphans?: boolean;
  readonly capturedAt?: number;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Derives the semantic fit mode for a fixed-layout reader from its reading mode and zoom factor. */
export function deriveFixedFitMode(mode: FlowMode, zoom: number): FixedFitMode {
  if (Math.abs(zoom - 1) < 1e-4) {
    return mode === 'continuous' ? 'width' : 'page';
  }
  return 'manual';
}

export interface PageTurnResolution {
  /** Style chosen for this tab before reduced-motion override (`'curl' | 'slide' | 'none'`). */
  readonly chosenStyle: PageTurnStyle;
  /** Effective style sent to fixed/flow readers (`'none'` whenever `reducedMotion` is active). */
  readonly effectiveStyle: PageTurnStyle;
  /** Whether page-turn animation is enabled as the user's choice for this tab. */
  readonly animationPreference: boolean;
}

/** Restores a non-none turn style when toggling animation ON via `A` (`'curl'` when global is `'none'`). */
export function resolveRestoredTurnStyle(globalStyle: PageTurnStyle): 'curl' | 'slide' {
  return globalStyle === 'slide' ? 'slide' : 'curl';
}

/**
 * Derives the tab's chosen and effective `PageTurnStyle` from the global preference, reduced-motion
 * state, per-tab `A` shortcut override, and optional persisted `reading_state` animation flag.
 */
export function deriveTabPageTurn(params: {
  globalStyle: PageTurnStyle;
  reducedMotion: boolean;
  tabOverride?: boolean | null;
  savedAnimation?: boolean | null;
}): PageTurnResolution {
  const { globalStyle, reducedMotion, tabOverride, savedAnimation } = params;
  let chosenStyle: PageTurnStyle;
  if (tabOverride === false) {
    chosenStyle = 'none';
  } else if (tabOverride === true) {
    chosenStyle = resolveRestoredTurnStyle(globalStyle);
  } else if (globalStyle === 'none') {
    chosenStyle = 'none';
  } else if (savedAnimation === false) {
    chosenStyle = 'none';
  } else {
    chosenStyle = globalStyle;
  }
  const animationPreference = chosenStyle !== 'none';
  const effectiveStyle: PageTurnStyle = reducedMotion ? 'none' : chosenStyle;
  return { chosenStyle, effectiveStyle, animationPreference };
}

export interface PageColorOverrides {
  readonly pageColorFilter?: PageColorFilter;
  readonly pageContrast?: number;
  readonly scanGamma?: number;
}

export interface TabColorResolution extends PageColorSettings {
  readonly overrides: PageColorOverrides;
}

/**
 * Resolves the effective reading-surface color settings for a tab by layering any per-tab
 * overrides on top of global `Preferences`, clamping contrast and gamma to safe ranges.
 */
export function deriveTabColorSettings(params: {
  globalFilter?: PageColorFilter | null;
  globalContrast?: number | null;
  globalGamma?: number | null;
  filterOverride?: PageColorFilter | null;
  contrastOverride?: number | null;
  gammaOverride?: number | null;
}): TabColorResolution {
  const baseFilter: PageColorFilter = isPageColorFilter(params.globalFilter)
    ? params.globalFilter
    : 'none';
  const baseContrast = clampPageContrast(params.globalContrast ?? PAGE_CONTRAST_DEFAULT);
  const baseGamma = clampScanGamma(params.globalGamma ?? SCAN_GAMMA_DEFAULT);

  const filterOverride = isPageColorFilter(params.filterOverride) ? params.filterOverride : null;
  const hasContrastOverride =
    typeof params.contrastOverride === 'number' && Number.isFinite(params.contrastOverride);
  const hasGammaOverride =
    typeof params.gammaOverride === 'number' && Number.isFinite(params.gammaOverride);

  const pageColorFilter: PageColorFilter = filterOverride ?? baseFilter;
  const pageContrast = hasContrastOverride
    ? clampPageContrast(params.contrastOverride as number)
    : baseContrast;
  const scanGamma = hasGammaOverride
    ? clampScanGamma(params.gammaOverride as number)
    : baseGamma;

  const overrides: PageColorOverrides = {
    ...(filterOverride !== null ? { pageColorFilter: filterOverride } : {}),
    ...(hasContrastOverride ? { pageContrast } : {}),
    ...(hasGammaOverride ? { scanGamma } : {}),
  };

  return { pageColorFilter, pageContrast, scanGamma, overrides };
}

export interface TabAutoCropResolution {
  readonly autoCrop: boolean;
  readonly override?: boolean;
}

/**
 * Resolves the effective `autoCrop` flag for a tab by layering any per-tab boolean override on top
 * of global `Preferences.autoCrop` (defaulting to `false`).
 */
export function deriveTabAutoCrop(params: {
  globalAutoCrop?: boolean | null;
  tabOverride?: boolean | null;
}): TabAutoCropResolution {
  const base = params.globalAutoCrop === true;
  const override = typeof params.tabOverride === 'boolean' ? params.tabOverride : null;
  return {
    autoCrop: override ?? base,
    ...(override !== null ? { override } : {}),
  };
}

/** Resolves the numeric zoom factor to restore for a fixed-layout tab snapshot. */
export function resolveFixedSnapshotZoom(snapshot: ReaderTabSnapshot | undefined): number {
  if (snapshot === undefined) {
    return 1;
  }
  if (snapshot.fitMode === 'page' || snapshot.fitMode === 'width') {
    return typeof snapshot.zoom === 'number' && Math.abs(snapshot.zoom - 1) < 1e-4 ? snapshot.zoom : 1;
  }
  if (typeof snapshot.zoom === 'number' && Number.isFinite(snapshot.zoom) && snapshot.zoom > 0) {
    return snapshot.zoom;
  }
  return 1;
}

export interface BookTab {
  /** Stable unique tab identifier (`doc:<documentId>` or `eph:<ephemeralId>`). */
  readonly id: string;
  /** Canonical open-book identifier (`BookRow.documentId`, negative for ephemeral tabs). */
  readonly documentId: number;
  /** Canonical library work identifier (`BookRow.workId`, `0` for ephemeral tabs). */
  readonly workId: number;
  readonly title: string;
  readonly format?: string;
  /** Opaque host-minted handle when opened as a standalone ephemeral file outside the library. */
  readonly ephemeralId?: string;
  /** Standalone descriptor when `ephemeralId` is present. */
  readonly ephemeral?: EphemeralBookInfo;
  /** Full `BookRow` descriptor when opened from the library (or synthetic row for ephemeral). */
  readonly book?: BookRow;
  /** Optional deep-link destination (e.g. full-text search match) for the current open request. */
  readonly target: ReaderTarget | null;
  /** Monotonic counter incremented when a fresh `target` is requested on an open tab. */
  readonly targetSeq: number;
  /** Reserved for Etapa 2B tab suspension/rehydration. */
  readonly snapshot?: ReaderTabSnapshot;
}

export interface OpenBookTabInput {
  readonly documentId: number;
  readonly workId: number;
  readonly title: string;
  readonly format?: string;
  readonly book?: BookRow;
}

export interface TabsState {
  readonly home: HomeTab;
  readonly bookTabs: readonly BookTab[];
  readonly activeTabId: TabId;
}

/** Deterministic tab identifier for a library document. */
export function bookTabId(documentId: number): string {
  return `doc:${documentId}`;
}

/** Deterministic tab identifier for a standalone ephemeral file. */
export function ephemeralTabId(ephemeralId: string): string {
  return `eph:${ephemeralId}`;
}

/** Whether `tab` represents a standalone ephemeral file rather than a watched library book. */
export function isEphemeralTab(tab: BookTab): boolean {
  return tab.ephemeralId !== undefined;
}

/** Builds a synthetic `BookRow` so `ReaderView` can render an ephemeral standalone file cleanly. */
export function ephemeralToBookRow(info: EphemeralBookInfo): BookRow {
  return {
    documentId: info.documentId,
    workId: 0,
    title: info.title,
    creators: info.creators,
    layout: info.layout,
    format: info.format,
    instanceId: 0,
    revisionId: 0,
    folderId: 0,
    path: info.fileName,
    state: 'present',
    blake3: null,
    size: info.size,
    progress: null,
    lastReadAt: null,
  };
}

/** Creates the initial tab state with only the immutable Home tab active. */
export function createInitialTabsState(): TabsState {
  return {
    home: HOME_TAB,
    bookTabs: [],
    activeTabId: HOME_TAB_ID,
  };
}

/** Ordered list of all open tab identifiers, always starting with `'home'`. */
export function orderedTabIds(state: TabsState): TabId[] {
  return [HOME_TAB_ID, ...state.bookTabs.map((tab) => tab.id)];
}

/** Returns the active `BookTab`, or `null` when the Home tab is active. */
export function activeBookTab(state: TabsState): BookTab | null {
  if (state.activeTabId === HOME_TAB_ID) {
    return null;
  }
  return state.bookTabs.find((tab) => tab.id === state.activeTabId) ?? null;
}

function asBookRow(input: OpenBookTabInput | BookRow): BookRow | undefined {
  if ('book' in input && input.book !== undefined) {
    return input.book;
  }
  if ('layout' in input && 'path' in input) {
    return input;
  }
  return undefined;
}

/**
 * Opens a book tab or activates its existing tab if already open (updating `title`, `workId`,
 * `format`, `book`, and `target` without duplicating or reordering existing tabs).
 */
export function openBookTab(
  state: TabsState,
  input: OpenBookTabInput | BookRow,
  target?: ReaderTarget | null,
): TabsState {
  const row = asBookRow(input);
  const nextBook =
    row !== undefined && (row.title !== input.title || row.workId !== input.workId)
      ? { ...row, title: input.title, workId: input.workId }
      : row;
  const existingIndex = state.bookTabs.findIndex(
    (tab) => tab.ephemeralId === undefined && tab.documentId === input.documentId,
  );

  if (existingIndex >= 0) {
    const current = state.bookTabs[existingIndex];
    const nextFormat = input.format ?? current.format;
    const mergedBook =
      nextBook ??
      (current.book !== undefined && (current.book.title !== input.title || current.book.workId !== input.workId)
        ? { ...current.book, title: input.title, workId: input.workId }
        : current.book);
    const nextTarget = target !== undefined ? target : current.target;
    const nextTargetSeq = target !== undefined && target !== null ? current.targetSeq + 1 : current.targetSeq;

    const tabChanged =
      current.title !== input.title ||
      current.workId !== input.workId ||
      current.format !== nextFormat ||
      current.book !== mergedBook ||
      current.target !== nextTarget ||
      current.targetSeq !== nextTargetSeq;

    if (!tabChanged && state.activeTabId === current.id) {
      return state;
    }

    const nextTabs = tabChanged
      ? state.bookTabs.map((tab, idx) =>
          idx === existingIndex
            ? {
                ...tab,
                workId: input.workId,
                title: input.title,
                format: nextFormat,
                book: mergedBook,
                target: nextTarget,
                targetSeq: nextTargetSeq,
              }
            : tab,
        )
      : state.bookTabs;

    return {
      ...state,
      bookTabs: nextTabs,
      activeTabId: current.id,
    };
  }

  const id = bookTabId(input.documentId);
  const created: BookTab = {
    id,
    documentId: input.documentId,
    workId: input.workId,
    title: input.title,
    format: input.format,
    book: nextBook,
    target: target ?? null,
    targetSeq: target != null ? 1 : 0,
  };

  return {
    ...state,
    bookTabs: [...state.bookTabs, created],
    activeTabId: id,
  };
}

/**
 * Opens or focuses an ephemeral standalone book tab keyed by its host-minted `ephemeralId`.
 */
export function openEphemeralTab(state: TabsState, info: EphemeralBookInfo): TabsState {
  const existingIndex = state.bookTabs.findIndex((tab) => tab.ephemeralId === info.ephemeralId);
  if (existingIndex >= 0) {
    const current = state.bookTabs[existingIndex];
    const nextProgress = current.book?.progress ?? null;
    const nextBook: BookRow = {
      ...ephemeralToBookRow(info),
      progress: nextProgress,
    };
    const changed =
      current.title !== info.title ||
      current.format !== info.format ||
      current.ephemeral !== info;
    const nextTabs = changed
      ? state.bookTabs.map((tab, idx) =>
          idx === existingIndex
            ? {
                ...tab,
                title: info.title,
                format: info.format,
                ephemeral: info,
                book: nextBook,
              }
            : tab,
        )
      : state.bookTabs;
    if (!changed && state.activeTabId === current.id) {
      return state;
    }
    return {
      ...state,
      bookTabs: nextTabs,
      activeTabId: current.id,
    };
  }

  const id = ephemeralTabId(info.ephemeralId);
  const created: BookTab = {
    id,
    documentId: info.documentId,
    workId: 0,
    title: info.title,
    format: info.format,
    ephemeralId: info.ephemeralId,
    ephemeral: info,
    book: ephemeralToBookRow(info),
    target: null,
    targetSeq: 0,
  };
  return {
    ...state,
    bookTabs: [...state.bookTabs, created],
    activeTabId: id,
  };
}

/**
 * Opens one or more standalone outcomes (library deduplications and/or ephemeral tabs) while
 * activating only the first item so at most 1 reader session starts.
 */
export function openStandaloneOutcomes(
  state: TabsState,
  outcomes: readonly StandaloneOpenOutcome[],
): TabsState {
  if (outcomes.length === 0) {
    return state;
  }
  let next = state;
  let firstTabId: TabId | null = null;
  for (const outcome of outcomes) {
    if (outcome.kind === 'library_book') {
      next = openBookTab(next, outcome.book, null);
      if (firstTabId === null) {
        firstTabId = bookTabId(outcome.book.documentId);
      }
    } else {
      next = openEphemeralTab(next, outcome.book);
      if (firstTabId === null) {
        firstTabId = ephemeralTabId(outcome.book.ephemeralId);
      }
    }
  }
  return firstTabId !== null ? activateTab(next, firstTabId) : next;
}

/** Returns any `ephemeralId`s that were open in `before` and closed in `after`. */
export function closedEphemeralIds(before: TabsState, after: TabsState): string[] {
  if (before.bookTabs.length === 0) {
    return [];
  }
  const surviving = new Set<string>();
  for (const tab of after.bookTabs) {
    if (tab.ephemeralId !== undefined) {
      surviving.add(tab.ephemeralId);
    }
  }
  const closed: string[] = [];
  for (const tab of before.bookTabs) {
    if (tab.ephemeralId !== undefined && !surviving.has(tab.ephemeralId)) {
      closed.push(tab.ephemeralId);
    }
  }
  return closed;
}

/**
 * Opens multiple books in tabs while preserving the hard ceiling of 1 active session:
 * - Deduplicates `inputs` both internally and against already-open tabs (preserving order).
 * - Refreshes metadata on already-open tabs without discarding their saved `snapshot`.
 * - Appends new tabs in suspended state (`snapshot: undefined`) and activates ONLY the first book.
 */
export function openBooksInTabs(
  state: TabsState,
  inputs: readonly (OpenBookTabInput | BookRow)[],
): TabsState {
  if (inputs.length === 0) {
    return state;
  }

  const seen = new Set<number>();
  const uniqueInputs: (OpenBookTabInput | BookRow)[] = [];
  for (const item of inputs) {
    if (!seen.has(item.documentId)) {
      seen.add(item.documentId);
      uniqueInputs.push(item);
    }
  }

  const byDocId = new Map<number, OpenBookTabInput | BookRow>();
  for (const item of uniqueInputs) {
    byDocId.set(item.documentId, item);
  }

  let anyExistingChanged = false;
  const updatedExisting = state.bookTabs.map((current) => {
    const incoming = byDocId.get(current.documentId);
    if (incoming === undefined) {
      return current;
    }
    const row = asBookRow(incoming);
    const nextBook =
      row !== undefined && (row.title !== incoming.title || row.workId !== incoming.workId)
        ? { ...row, title: incoming.title, workId: incoming.workId }
        : row;
    const nextFormat = incoming.format ?? current.format;
    const mergedBook =
      nextBook ??
      (current.book !== undefined &&
      (current.book.title !== incoming.title || current.book.workId !== incoming.workId)
        ? { ...current.book, title: incoming.title, workId: incoming.workId }
        : current.book);

    if (
      current.title === incoming.title &&
      current.workId === incoming.workId &&
      current.format === nextFormat &&
      current.book === mergedBook
    ) {
      return current;
    }
    anyExistingChanged = true;
    return {
      ...current,
      workId: incoming.workId,
      title: incoming.title,
      format: nextFormat,
      book: mergedBook,
    };
  });

  const existingIds = new Set(state.bookTabs.map((tab) => tab.documentId));
  const appended: BookTab[] = [];
  for (const incoming of uniqueInputs) {
    if (existingIds.has(incoming.documentId)) {
      continue;
    }
    const row = asBookRow(incoming);
    const nextBook =
      row !== undefined && (row.title !== incoming.title || row.workId !== incoming.workId)
        ? { ...row, title: incoming.title, workId: incoming.workId }
        : row;
    appended.push({
      id: bookTabId(incoming.documentId),
      documentId: incoming.documentId,
      workId: incoming.workId,
      title: incoming.title,
      format: incoming.format,
      book: nextBook,
      target: null,
      targetSeq: 0,
    });
  }

  const firstActiveId = bookTabId(uniqueInputs[0].documentId);
  if (!anyExistingChanged && appended.length === 0 && state.activeTabId === firstActiveId) {
    return state;
  }

  return {
    ...state,
    bookTabs: appended.length > 0 ? [...updatedExisting, ...appended] : updatedExisting,
    activeTabId: firstActiveId,
  };
}

/** Activates an existing tab (`'home'` or a `BookTab.id`). Unknown IDs are safe no-ops. */
export function activateTab(state: TabsState, tabId: TabId): TabsState {
  if (tabId === state.activeTabId) {
    return state;
  }
  if (tabId === HOME_TAB_ID) {
    return { ...state, activeTabId: HOME_TAB_ID };
  }
  if (!state.bookTabs.some((tab) => tab.id === tabId)) {
    return state;
  }
  return { ...state, activeTabId: tabId };
}

/**
 * Removes all book tabs matching `shouldClose`, preserving `'home'` and selecting the nearest
 * surviving neighbor (right first, then left, then `'home'`) when the active tab is closed.
 */
function closeTabsWhere(state: TabsState, shouldClose: (tab: BookTab) => boolean): TabsState {
  const removedIndices = new Set<number>();
  state.bookTabs.forEach((tab, idx) => {
    if (shouldClose(tab)) {
      removedIndices.add(idx);
    }
  });
  if (removedIndices.size === 0) {
    return state;
  }

  const nextBookTabs = state.bookTabs.filter((_, idx) => !removedIndices.has(idx));
  const activeIdx = state.bookTabs.findIndex((tab) => tab.id === state.activeTabId);

  if (activeIdx < 0 || !removedIndices.has(activeIdx)) {
    return {
      ...state,
      bookTabs: nextBookTabs,
    };
  }

  let nextActiveId: TabId = HOME_TAB_ID;
  for (let right = activeIdx + 1; right < state.bookTabs.length; right++) {
    if (!removedIndices.has(right)) {
      nextActiveId = state.bookTabs[right].id;
      break;
    }
  }
  if (nextActiveId === HOME_TAB_ID) {
    for (let left = activeIdx - 1; left >= 0; left--) {
      if (!removedIndices.has(left)) {
        nextActiveId = state.bookTabs[left].id;
        break;
      }
    }
  }

  return {
    ...state,
    bookTabs: nextBookTabs,
    activeTabId: nextActiveId,
  };
}

/**
 * Closes a book tab by `tabId`.
 * - Attempting to close `'home'` is always a safe no-op.
 * - Closing a background tab preserves `activeTabId`.
 * - Closing the active tab selects the tab immediately to the right, or else immediately to the
 *   left, or `'home'` when closing the last book tab.
 */
export function closeTab(state: TabsState, tabId: TabId): TabsState {
  if (tabId === HOME_TAB_ID) {
    return state;
  }
  return closeTabsWhere(state, (tab) => tab.id === tabId);
}

/** Closes whichever book tab is currently active (`Ctrl+W` / `Ctrl+F4`); no-op on `'home'`. */
export function closeActiveBookTab(state: TabsState): TabsState {
  return closeTab(state, state.activeTabId);
}

/** Cycles forward (`Ctrl+Tab`) circularly through `['home', ...bookTabs]`. */
export function nextTab(state: TabsState): TabsState {
  const ids = orderedTabIds(state);
  if (ids.length <= 1) {
    return state;
  }
  const current = ids.indexOf(state.activeTabId);
  const nextIndex = ((current >= 0 ? current : 0) + 1) % ids.length;
  return activateTab(state, ids[nextIndex]);
}

/** Cycles backward (`Ctrl+Shift+Tab`) circularly through `['home', ...bookTabs]`. */
export function prevTab(state: TabsState): TabsState {
  const ids = orderedTabIds(state);
  if (ids.length <= 1) {
    return state;
  }
  const current = ids.indexOf(state.activeTabId);
  const prevIndex = ((current >= 0 ? current : 0) - 1 + ids.length) % ids.length;
  return activateTab(state, ids[prevIndex]);
}

/**
 * Selects a tab by 1-based shortcut digit (`Ctrl+1`..`Ctrl+9`):
 * - `1` -> `'home'`
 * - `2..8` -> `bookTabs[0..6]` when open (no-op if out of range)
 * - `9` -> last open tab (`bookTabs.at(-1)` when any book is open, otherwise `'home'`)
 */
export function selectTabByIndex(state: TabsState, shortcutDigit: number): TabsState {
  if (!Number.isInteger(shortcutDigit) || shortcutDigit < 1 || shortcutDigit > 9) {
    return state;
  }
  if (shortcutDigit === 1) {
    return activateTab(state, HOME_TAB_ID);
  }
  if (shortcutDigit === 9) {
    const last = state.bookTabs[state.bookTabs.length - 1];
    return activateTab(state, last !== undefined ? last.id : HOME_TAB_ID);
  }
  const target = state.bookTabs[shortcutDigit - 2];
  return target !== undefined ? activateTab(state, target.id) : state;
}

/** Closes any open tabs belonging to a deleted/removed `workId`. */
export function closeTabsForWork(state: TabsState, workId: number): TabsState {
  return closeTabsWhere(state, (tab) => tab.ephemeralId === undefined && tab.workId === workId);
}

/** Closes any open tabs belonging to any `workId` in `workIds`. */
export function closeTabsForWorks(state: TabsState, workIds: ReadonlySet<number>): TabsState {
  if (workIds.size === 0) {
    return state;
  }
  return closeTabsWhere(state, (tab) => tab.ephemeralId === undefined && workIds.has(tab.workId));
}

/** Closes an open tab for a specific `documentId`. */
export function closeTabForDocument(state: TabsState, documentId: number): TabsState {
  return closeTabsWhere(
    state,
    (tab) => tab.ephemeralId === undefined && tab.documentId === documentId,
  );
}

/** Closes all open book tabs and returns focus to the permanent Home tab (e.g. when switching libraries). */
export function closeAllBookTabs(state: TabsState): TabsState {
  if (state.bookTabs.length === 0 && state.activeTabId === HOME_TAB_ID) {
    return state;
  }
  return {
    ...state,
    bookTabs: [],
    activeTabId: HOME_TAB_ID,
  };
}

/**
 * Closes every book tab except `keepTabId` (`'home'` is always preserved).
 * Unknown `keepTabId` values are safe no-ops.
 */
export function closeOtherTabs(state: TabsState, keepTabId: TabId): TabsState {
  if (keepTabId === HOME_TAB_ID) {
    return closeAllBookTabs(state);
  }
  if (!state.bookTabs.some((tab) => tab.id === keepTabId)) {
    return state;
  }
  return closeTabsWhere(state, (tab) => tab.id !== keepTabId);
}

/**
 * Closes every book tab located to the right of `fromTabId`.
 * Passing `'home'` closes all book tabs; passing the rightmost tab or an unknown ID is a safe no-op.
 */
export function closeTabsToRight(state: TabsState, fromTabId: TabId): TabsState {
  if (fromTabId === HOME_TAB_ID) {
    return closeAllBookTabs(state);
  }
  const fromIdx = state.bookTabs.findIndex((tab) => tab.id === fromTabId);
  if (fromIdx < 0 || fromIdx >= state.bookTabs.length - 1) {
    return state;
  }
  const rightIds = new Set(state.bookTabs.slice(fromIdx + 1).map((tab) => tab.id));
  return closeTabsWhere(state, (tab) => rightIds.has(tab.id));
}

/** Closes any open tabs whose `book.folderId` belongs to a removed root folder tree. */
export function closeTabsForFolders(state: TabsState, folderIds: ReadonlySet<number>): TabsState {
  if (folderIds.size === 0) {
    return state;
  }
  return closeTabsWhere(
    state,
    (tab) =>
      tab.ephemeralId === undefined && tab.book !== undefined && folderIds.has(tab.book.folderId),
  );
}

/** Synchronizes open tab titles when a work's title is edited in the Library Inspector. */
export function updateWorkTitleInTabs(state: TabsState, workId: number, nextTitle: string): TabsState {
  const trimmed = nextTitle.trim();
  if (trimmed === '') {
    return state;
  }
  let changed = false;
  const nextBookTabs = state.bookTabs.map((tab) => {
    if (tab.ephemeralId !== undefined || tab.workId !== workId) {
      return tab;
    }
    const nextBook = tab.book !== undefined && tab.book.title !== trimmed ? { ...tab.book, title: trimmed } : tab.book;
    if (tab.title === trimmed && nextBook === tab.book) {
      return tab;
    }
    changed = true;
    return {
      ...tab,
      title: trimmed,
      book: nextBook,
    };
  });
  return changed ? { ...state, bookTabs: nextBookTabs } : state;
}

/** Updates `workId` (and optionally `title`) on open tabs when works are merged in the library. */
export function mergeWorksInTabs(
  state: TabsState,
  keepWorkId: number,
  mergedWorkIds: readonly number[],
  keptTitle?: string,
): TabsState {
  const merged = new Set(mergedWorkIds.filter((id) => id !== keepWorkId));
  if (merged.size === 0) {
    return keptTitle !== undefined ? updateWorkTitleInTabs(state, keepWorkId, keptTitle) : state;
  }
  const title = keptTitle?.trim();
  let changed = false;
  const nextBookTabs = state.bookTabs.map((tab) => {
    if (tab.ephemeralId !== undefined) {
      return tab;
    }
    const affected = tab.workId === keepWorkId || merged.has(tab.workId);
    if (!affected) {
      return tab;
    }
    const nextTitle = title !== undefined && title !== '' ? title : tab.title;
    const nextBook =
      tab.book !== undefined && (tab.book.workId !== keepWorkId || tab.book.title !== nextTitle)
        ? { ...tab.book, workId: keepWorkId, title: nextTitle }
        : tab.book;
    if (tab.workId === keepWorkId && tab.title === nextTitle && nextBook === tab.book) {
      return tab;
    }
    changed = true;
    return {
      ...tab,
      workId: keepWorkId,
      title: nextTitle,
      book: nextBook,
    };
  });
  return changed ? { ...state, bookTabs: nextBookTabs } : state;
}

/**
 * Moves a book tab from `fromIndex` to `toIndex` within `state.bookTabs`, preserving `'home'`
 * immutably at position 0, `activeTabId`, and every `ReaderTabSnapshot`.
 * Out-of-bounds, non-integer, or equal indices return `state` unchanged without mutation.
 */
export function reorderBookTab(state: TabsState, fromIndex: number, toIndex: number): TabsState {
  const count = state.bookTabs.length;
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    fromIndex >= count ||
    toIndex < 0 ||
    toIndex >= count ||
    fromIndex === toIndex
  ) {
    return state;
  }
  const nextBookTabs = [...state.bookTabs];
  const [moved] = nextBookTabs.splice(fromIndex, 1);
  nextBookTabs.splice(toIndex, 0, moved);
  return {
    ...state,
    bookTabs: nextBookTabs,
  };
}

/** Clears a one-shot navigation target once the reader has jumped to it. */
export function clearTabTarget(state: TabsState, tabId: string): TabsState {
  const idx = state.bookTabs.findIndex((tab) => tab.id === tabId);
  if (idx < 0 || state.bookTabs[idx].target === null) {
    return state;
  }
  return {
    ...state,
    bookTabs: state.bookTabs.map((tab, i) => (i === idx ? { ...tab, target: null } : tab)),
  };
}

/** Stores or clears an Etapa 2B reader snapshot on an open book tab. */
export function setTabSnapshot(
  state: TabsState,
  tabId: string,
  snapshot: ReaderTabSnapshot | undefined,
): TabsState {
  const idx = state.bookTabs.findIndex((tab) => tab.id === tabId);
  if (idx < 0) {
    return state;
  }
  const current = state.bookTabs[idx];
  const nextProgress =
    snapshot?.progress !== undefined && snapshot.progress !== null ? snapshot.progress : undefined;
  const nextBook =
    current.book !== undefined && nextProgress !== undefined && current.book.progress !== nextProgress
      ? { ...current.book, progress: nextProgress }
      : current.book;
  if (current.snapshot === snapshot && nextBook === current.book) {
    return state;
  }
  return {
    ...state,
    bookTabs: state.bookTabs.map((tab, i) => (i === idx ? { ...tab, snapshot, book: nextBook } : tab)),
  };
}

/**
 * Updates or clears per-tab reading color filter overrides inside a tab's `ReaderTabSnapshot`
 * (creating a minimal layout snapshot if the tab was not yet snapshotted) without losing any
 * existing position, zoom, or panel fields.
 */
export function setTabColorOverrides(
  state: TabsState,
  tabId: string,
  overrides: PageColorOverrides | null,
  globals?: Partial<PageColorSettings>,
): TabsState {
  const idx = state.bookTabs.findIndex((tab) => tab.id === tabId);
  if (idx < 0) {
    return state;
  }
  const current = state.bookTabs[idx];
  const layout = current.snapshot?.layout ?? current.book?.layout ?? 'fixed';
  const resolved = deriveTabColorSettings({
    globalFilter: globals?.pageColorFilter ?? current.snapshot?.pageColorFilter ?? 'none',
    globalContrast: globals?.pageContrast ?? current.snapshot?.pageContrast ?? PAGE_CONTRAST_DEFAULT,
    globalGamma: globals?.scanGamma ?? current.snapshot?.scanGamma ?? SCAN_GAMMA_DEFAULT,
    filterOverride: overrides?.pageColorFilter ?? null,
    contrastOverride: overrides?.pageContrast ?? null,
    gammaOverride: overrides?.scanGamma ?? null,
  });

  const baseSnap = current.snapshot ?? { layout };
  const {
    pageColorFilterOverride: _prevF,
    pageContrastOverride: _prevC,
    scanGammaOverride: _prevG,
    ...restSnap
  } = baseSnap;

  const nextSnapshot: ReaderTabSnapshot = {
    ...restSnap,
    pageColorFilter: resolved.pageColorFilter,
    pageContrast: resolved.pageContrast,
    scanGamma: resolved.scanGamma,
    ...(resolved.overrides.pageColorFilter !== undefined
      ? { pageColorFilterOverride: resolved.overrides.pageColorFilter }
      : {}),
    ...(resolved.overrides.pageContrast !== undefined
      ? { pageContrastOverride: resolved.overrides.pageContrast }
      : {}),
    ...(resolved.overrides.scanGamma !== undefined
      ? { scanGammaOverride: resolved.overrides.scanGamma }
      : {}),
  };

  return setTabSnapshot(state, tabId, nextSnapshot);
}

/**
 * Updates or clears a per-tab `autoCrop` override inside a tab's `ReaderTabSnapshot` (creating a
 * minimal layout snapshot if the tab was not yet snapshotted) without losing any existing fields.
 */
export function setTabAutoCropOverride(
  state: TabsState,
  tabId: string,
  override: boolean | null,
  globalAutoCrop?: boolean,
): TabsState {
  const idx = state.bookTabs.findIndex((tab) => tab.id === tabId);
  if (idx < 0) {
    return state;
  }
  const current = state.bookTabs[idx];
  const layout = current.snapshot?.layout ?? current.book?.layout ?? 'fixed';
  const resolved = deriveTabAutoCrop({
    globalAutoCrop: globalAutoCrop ?? current.snapshot?.autoCrop ?? false,
    tabOverride: override,
  });

  const baseSnap = current.snapshot ?? { layout };
  const { autoCropOverride: _prevOverride, ...restSnap } = baseSnap;

  const nextSnapshot: ReaderTabSnapshot = {
    ...restSnap,
    autoCrop: resolved.autoCrop,
    ...(resolved.override !== undefined ? { autoCropOverride: resolved.override } : {}),
  };

  return setTabSnapshot(state, tabId, nextSnapshot);
}
