import { describe, expect, it } from 'vitest';

import type { BookRow, EphemeralBookInfo, ReaderTarget } from './api';
import {
  activateTab,
  activeBookTab,
  bookTabId,
  clearTabTarget,
  closeActiveBookTab,
  closeAllBookTabs,
  closedEphemeralIds,
  closeOtherTabs,
  closeTab,
  closeTabForDocument,
  closeTabsForFolders,
  closeTabsForWork,
  closeTabsForWorks,
  closeTabsToRight,
  createInitialTabsState,
  deriveFixedFitMode,
  deriveTabAutoCrop,
  deriveTabColorSettings,
  deriveTabPageTurn,
  ephemeralTabId,
  HOME_TAB_ID,
  isEphemeralTab,
  MAX_UNCONFIRMED_BULK_TABS,
  mergeWorksInTabs,
  nextTab,
  openBooksInTabs,
  openBookTab,
  openEphemeralTab,
  openStandaloneOutcomes,
  orderedTabIds,
  prevTab,
  type ReaderTabSnapshot,
  reorderBookTab,
  resolveFixedSnapshotZoom,
  resolveRestoredTurnStyle,
  selectTabByIndex,
  setTabAutoCropOverride,
  setTabColorOverrides,
  setTabSnapshot,
  updateWorkTitleInTabs,
} from './tabs-model';

function sampleBook(id: number, title: string, format = 'pdf', workId = id * 10, folderId = 1): BookRow {
  return {
    documentId: id,
    workId,
    title,
    creators: 'Author',
    layout: format === 'epub' ? 'flow' : 'fixed',
    format,
    instanceId: id,
    revisionId: id,
    folderId,
    path: `C:\\Books\\${title}.${format}`,
    state: 'ok',
    blake3: null,
    size: 1024,
    progress: null,
    lastReadAt: null,
  };
}

describe('tabs-model pure state machine', () => {
  it('starts on the immutable non-closable Home tab', () => {
    const initial = createInitialTabsState();
    expect(initial.home).toEqual({ id: 'home', kind: 'home', closable: false });
    expect(Object.isFrozen(initial.home)).toBe(true);
    expect(initial.activeTabId).toBe(HOME_TAB_ID);
    expect(initial.bookTabs).toEqual([]);
    expect(activeBookTab(initial)).toBeNull();
    expect(orderedTabIds(initial)).toEqual(['home']);
  });

  it('opens books in order and deduplicates reopening an already-open book while refreshing its title and target', () => {
    const dune = sampleBook(1, 'Dune', 'epub', 100);
    const solaris = sampleBook(2, 'Solaris', 'pdf', 200);

    let state = createInitialTabsState();
    state = openBookTab(state, dune);
    expect(state.bookTabs).toHaveLength(1);
    expect(state.activeTabId).toBe(bookTabId(1));
    expect(activeBookTab(state)?.title).toBe('Dune');

    state = openBookTab(state, solaris);
    expect(state.bookTabs.map((t) => t.documentId)).toEqual([1, 2]);
    expect(state.activeTabId).toBe(bookTabId(2));

    // Reopening Dune activates existing first tab without duplicating or reordering
    const hit: ReaderTarget = { kind: 'flow', document: 1, unit: 2, position: 15, length: 4 };
    const renamedDune = { ...dune, title: 'Dune (Edição Definitiva)' };
    state = openBookTab(state, renamedDune, hit);
    expect(state.bookTabs).toHaveLength(2);
    expect(state.bookTabs.map((t) => t.documentId)).toEqual([1, 2]);
    expect(state.activeTabId).toBe(bookTabId(1));
    expect(state.bookTabs[0].title).toBe('Dune (Edição Definitiva)');
    expect(state.bookTabs[0].book?.title).toBe('Dune (Edição Definitiva)');
    expect(state.bookTabs[0].target).toEqual(hit);
    expect(state.bookTabs[0].targetSeq).toBe(1);

    // Clearing consumed target leaves tab open at current active position
    state = clearTabTarget(state, bookTabId(1));
    expect(state.bookTabs[0].target).toBeNull();
  });

  it('protects Home from closing and handles active vs background tab closing with neighbor focus', () => {
    let state = createInitialTabsState();
    expect(closeTab(state, HOME_TAB_ID)).toBe(state);
    expect(closeActiveBookTab(state)).toBe(state);

    state = openBookTab(state, sampleBook(1, 'Book A'));
    state = openBookTab(state, sampleBook(2, 'Book B'));
    state = openBookTab(state, sampleBook(3, 'Book C'));
    state = openBookTab(state, sampleBook(4, 'Book D'));

    // Activate Book B (`doc:2`), then close background tab Book D (`doc:4`) -> active stays `doc:2`
    state = activateTab(state, bookTabId(2));
    const afterBgClose = closeTab(state, bookTabId(4));
    expect(afterBgClose.activeTabId).toBe(bookTabId(2));
    expect(afterBgClose.bookTabs.map((t) => t.documentId)).toEqual([1, 2, 3]);

    // Close active middle tab Book B (`doc:2`) -> selects immediate right neighbor Book C (`doc:3`)
    const afterMiddleClose = closeActiveBookTab(afterBgClose);
    expect(afterMiddleClose.activeTabId).toBe(bookTabId(3));
    expect(afterMiddleClose.bookTabs.map((t) => t.documentId)).toEqual([1, 3]);

    // Close active rightmost tab Book C (`doc:3`) -> no right neighbor, selects immediate left Book A (`doc:1`)
    const afterRightmostClose = closeActiveBookTab(afterMiddleClose);
    expect(afterRightmostClose.activeTabId).toBe(bookTabId(1));
    expect(afterRightmostClose.bookTabs.map((t) => t.documentId)).toEqual([1]);

    // Attempt to close Home while a book is open -> safe no-op
    expect(closeTab(afterRightmostClose, HOME_TAB_ID)).toBe(afterRightmostClose);

    // Close the last open book tab -> returns to `'home'`
    const afterLastClose = closeActiveBookTab(afterRightmostClose);
    expect(afterLastClose.activeTabId).toBe(HOME_TAB_ID);
    expect(afterLastClose.bookTabs).toEqual([]);
  });

  it('cycles circularly with nextTab (Ctrl+Tab) and prevTab (Ctrl+Shift+Tab)', () => {
    const empty = createInitialTabsState();
    expect(nextTab(empty)).toBe(empty);
    expect(prevTab(empty)).toBe(empty);

    let state = empty;
    state = openBookTab(state, sampleBook(10, 'Alpha'));
    state = openBookTab(state, sampleBook(20, 'Beta'));
    state = activateTab(state, HOME_TAB_ID);

    // Forward: home -> doc:10 -> doc:20 -> home
    state = nextTab(state);
    expect(state.activeTabId).toBe(bookTabId(10));
    state = nextTab(state);
    expect(state.activeTabId).toBe(bookTabId(20));
    state = nextTab(state);
    expect(state.activeTabId).toBe(HOME_TAB_ID);

    // Backward: home -> doc:20 -> doc:10 -> home
    state = prevTab(state);
    expect(state.activeTabId).toBe(bookTabId(20));
    state = prevTab(state);
    expect(state.activeTabId).toBe(bookTabId(10));
    state = prevTab(state);
    expect(state.activeTabId).toBe(HOME_TAB_ID);
  });

  it('selects tabs directly via Ctrl+1..Ctrl+9 rules', () => {
    let state = createInitialTabsState();
    expect(selectTabByIndex(state, 9).activeTabId).toBe(HOME_TAB_ID);
    expect(selectTabByIndex(state, 2)).toBe(state);

    for (let i = 1; i <= 10; i++) {
      state = openBookTab(state, sampleBook(i, `Volume ${i}`));
    }
    expect(state.activeTabId).toBe(bookTabId(10));

    // Ctrl+1 -> Home
    state = selectTabByIndex(state, 1);
    expect(state.activeTabId).toBe(HOME_TAB_ID);

    // Ctrl+2..Ctrl+8 -> bookTabs[0..6]
    for (let digit = 2; digit <= 8; digit++) {
      state = selectTabByIndex(state, digit);
      expect(state.activeTabId).toBe(bookTabId(digit - 1));
    }

    // Ctrl+9 -> always the last open tab (Volume 10, even with 10 books open)
    state = selectTabByIndex(state, 9);
    expect(state.activeTabId).toBe(bookTabId(10));

    // Invalid digits are safe no-ops
    expect(selectTabByIndex(state, 0)).toBe(state);
    expect(selectTabByIndex(state, 10)).toBe(state);
  });

  it('synchronizes open tabs with work title edits, work deletions/merges, folder removals, and Etapa 2B snapshots', () => {
    let state = createInitialTabsState();
    // Work 500 has two open formats (PDF + EPUB), Work 600 has one
    state = openBookTab(state, sampleBook(1, 'Ficciones', 'pdf', 500, 10));
    state = openBookTab(state, sampleBook(2, 'Ficciones', 'epub', 500, 10));
    state = openBookTab(state, sampleBook(3, 'El Aleph', 'pdf', 600, 20));

    // Title edit in Library Inspector updates all tabs of work 500
    state = updateWorkTitleInTabs(state, 500, 'Ficções');
    expect(state.bookTabs[0].title).toBe('Ficções');
    expect(state.bookTabs[1].title).toBe('Ficções');
    expect(state.bookTabs[1].book?.title).toBe('Ficções');
    expect(state.bookTabs[2].title).toBe('El Aleph');

    // Snapshot field reserved for Etapa 2B
    const snap: ReaderTabSnapshot = {
      layout: 'fixed',
      mode: 'continuous',
      page: 12,
      pageCount: 240,
      u: 0.25,
      v: 0.6,
      scrollOffset: 0.6,
      zoom: 1.25,
      fitMode: deriveFixedFitMode('continuous', 1.25),
      spreads: 'double',
      progress: 0.05,
      tocOpen: true,
      annotationsOpen: true,
      annotationSearch: 'labirinto',
    };
    expect(snap.fitMode).toBe('manual');
    expect(deriveFixedFitMode('paginated', 1)).toBe('page');
    expect(deriveFixedFitMode('continuous', 1)).toBe('width');
    expect(resolveFixedSnapshotZoom(snap)).toBe(1.25);
    expect(resolveFixedSnapshotZoom({ layout: 'fixed', fitMode: 'width' })).toBe(1);

    state = setTabSnapshot(state, bookTabId(1), snap);
    expect(state.bookTabs[0].snapshot).toEqual(snap);
    expect(state.bookTabs[0].book?.progress).toBe(0.05);

    // Multi-work batch deletion closes matching background/active tabs cleanly
    const afterBatchDelete = closeTabsForWorks(state, new Set([500]));
    expect(afterBatchDelete.bookTabs.map((t) => t.documentId)).toEqual([3]);

    // Switching library databases closes all open book tabs and returns to Home
    const resetAll = closeAllBookTabs(state);
    expect(resetAll.bookTabs).toEqual([]);
    expect(resetAll.activeTabId).toBe(HOME_TAB_ID);

    // Activate `doc:2` (middle tab, work 500) and delete work 500 -> both `doc:1` and `doc:2` close, active moves right to `doc:3`
    state = activateTab(state, bookTabId(2));
    const afterWorkDelete = closeTabsForWork(state, 500);
    expect(afterWorkDelete.bookTabs.map((t) => t.documentId)).toEqual([3]);
    expect(afterWorkDelete.activeTabId).toBe(bookTabId(3));

    // Removing folder 20 closes `doc:3` and returns to `'home'`
    const afterFolderRemove = closeTabsForFolders(afterWorkDelete, new Set([20]));
    expect(afterFolderRemove.bookTabs).toEqual([]);
    expect(afterFolderRemove.activeTabId).toBe(HOME_TAB_ID);

    // Merging works updates workId and title on open tabs
    let merged = mergeWorksInTabs(state, 500, [500, 600], 'Obras Completas');
    expect(merged.bookTabs.every((t) => t.workId === 500 && t.title === 'Obras Completas')).toBe(true);
    merged = closeTabForDocument(merged, 2);
    expect(merged.bookTabs.map((t) => t.documentId)).toEqual([1, 3]);
  });

  it('opens multiple books deduplicated activating only the first while keeping others suspended', () => {
    expect(MAX_UNCONFIRMED_BULK_TABS).toBe(15);
    let state = createInitialTabsState();
    expect(openBooksInTabs(state, [])).toBe(state);

    // Pre-open Book 2 with an existing snapshot to verify deduplication preserves its position
    state = openBookTab(state, sampleBook(2, 'Existing Two'));
    const savedSnap: ReaderTabSnapshot = { layout: 'fixed', page: 42, zoom: 1.5, fitMode: 'manual' };
    state = setTabSnapshot(state, bookTabId(2), savedSnap);
    state = activateTab(state, HOME_TAB_ID);

    // Bulk-open [Book 3, Book 2 (updated title), Book 4, Book 3 (duplicate in input)]
    const next = openBooksInTabs(state, [
      sampleBook(3, 'Book Three', 'pdf'),
      sampleBook(2, 'Existing Two (Renamed)', 'pdf'),
      sampleBook(4, 'Book Four', 'epub'),
      sampleBook(3, 'Book Three', 'pdf'),
    ]);

    // Existing tab order kept (`doc:2` first), new tabs (`doc:3`, `doc:4`) appended in order without duplicates
    expect(next.bookTabs.map((t) => t.documentId)).toEqual([2, 3, 4]);
    // ONLY the first book in the selection (`doc:3`) becomes active; others stay background/suspended
    expect(next.activeTabId).toBe(bookTabId(3));
    expect(next.bookTabs[0].title).toBe('Existing Two (Renamed)');
    expect(next.bookTabs[0].snapshot).toEqual(savedSnap);
    expect(next.bookTabs[1].snapshot).toBeUndefined();
    expect(next.bookTabs[2].snapshot).toBeUndefined();
  });

  it('supports closeOtherTabs and closeTabsToRight while always keeping Home intact', () => {
    let state = createInitialTabsState();
    for (let id = 1; id <= 4; id++) {
      state = openBookTab(state, sampleBook(id, `Book ${id}`));
    }
    // Active tab is `doc:4`
    expect(state.activeTabId).toBe(bookTabId(4));

    // Unknown IDs are safe no-ops
    expect(closeOtherTabs(state, 'doc:999')).toBe(state);
    expect(closeTabsToRight(state, 'doc:999')).toBe(state);
    expect(closeTabsToRight(state, bookTabId(4))).toBe(state);

    // Close tabs to the right of `doc:2` while `doc:4` is active -> removes `doc:3` & `doc:4`, active moves to `doc:2`
    const trimmedRight = closeTabsToRight(state, bookTabId(2));
    expect(trimmedRight.bookTabs.map((t) => t.documentId)).toEqual([1, 2]);
    expect(trimmedRight.activeTabId).toBe(bookTabId(2));

    // Close tabs to the right of `doc:2` while `doc:1` is active -> preserves `doc:1` as active
    const fromFirst = activateTab(state, bookTabId(1));
    const trimmedKeepFirst = closeTabsToRight(fromFirst, bookTabId(2));
    expect(trimmedKeepFirst.bookTabs.map((t) => t.documentId)).toEqual([1, 2]);
    expect(trimmedKeepFirst.activeTabId).toBe(bookTabId(1));

    // Close other tabs keeping `doc:3` while `doc:4` is active -> keeps only `home` + `doc:3` and activates `doc:3`
    const onlyThree = closeOtherTabs(state, bookTabId(3));
    expect(orderedTabIds(onlyThree)).toEqual(['home', bookTabId(3)]);
    expect(onlyThree.activeTabId).toBe(bookTabId(3));

    // Close other tabs / tabs to right from `'home'` closes all book tabs
    expect(closeOtherTabs(state, HOME_TAB_ID).bookTabs).toEqual([]);
    expect(closeTabsToRight(state, HOME_TAB_ID).bookTabs).toEqual([]);
  });

  it('reorders book tabs immutably while keeping Home at index 0, activeTabId, and snapshots intact', () => {
    let state = createInitialTabsState();
    expect(reorderBookTab(state, 0, 1)).toBe(state);

    for (let id = 1; id <= 4; id++) {
      state = openBookTab(state, sampleBook(id, `Book ${id}`));
    }
    const snap2: ReaderTabSnapshot = { layout: 'fixed', page: 7, zoom: 1.5, fitMode: 'manual' };
    const snap4: ReaderTabSnapshot = { layout: 'flow', readerCfi: 'epubcfi(/6/4!/4/2)', progress: 0.42 };
    state = setTabSnapshot(state, bookTabId(2), snap2);
    state = setTabSnapshot(state, bookTabId(4), snap4);
    state = activateTab(state, bookTabId(2));

    const originalOrder = state.bookTabs.map((t) => t.documentId);
    expect(originalOrder).toEqual([1, 2, 3, 4]);

    // Out-of-bounds, non-integer, or equal indices return exact same state without mutating bookTabs
    expect(reorderBookTab(state, 1, 1)).toBe(state);
    expect(reorderBookTab(state, -1, 2)).toBe(state);
    expect(reorderBookTab(state, 0, 4)).toBe(state);
    expect(reorderBookTab(state, 4, 0)).toBe(state);
    expect(reorderBookTab(state, 1.5, 2)).toBe(state);
    expect(reorderBookTab(state, Number.NaN, 1)).toBe(state);
    expect(state.bookTabs.map((t) => t.documentId)).toEqual([1, 2, 3, 4]);

    // Move index 0 (`doc:1`) forward to index 2 -> [2, 3, 1, 4]
    const movedForward = reorderBookTab(state, 0, 2);
    expect(movedForward.bookTabs.map((t) => t.documentId)).toEqual([2, 3, 1, 4]);
    expect(orderedTabIds(movedForward)).toEqual(['home', 'doc:2', 'doc:3', 'doc:1', 'doc:4']);
    expect(movedForward.activeTabId).toBe(bookTabId(2));
    expect(movedForward.bookTabs[0].snapshot).toEqual(snap2);
    expect(movedForward.bookTabs[3].snapshot).toEqual(snap4);

    // Move index 3 (`doc:4`) backward to index 0 -> [4, 2, 3, 1]; Home still stays at index 0 in orderedTabIds
    const movedBackward = reorderBookTab(movedForward, 3, 0);
    expect(movedBackward.bookTabs.map((t) => t.documentId)).toEqual([4, 2, 3, 1]);
    expect(orderedTabIds(movedBackward)[0]).toBe(HOME_TAB_ID);
    expect(movedBackward.activeTabId).toBe(bookTabId(2));
    expect(movedBackward.bookTabs[0].snapshot).toEqual(snap4);
    expect(movedBackward.bookTabs[1].snapshot).toEqual(snap2);
  });

  it('derives effective pageTurnStyle from global preference, reduced motion, and per-tab A shortcut override', () => {
    expect(resolveRestoredTurnStyle('curl')).toBe('curl');
    expect(resolveRestoredTurnStyle('slide')).toBe('slide');
    expect(resolveRestoredTurnStyle('none')).toBe('curl');

    // Default global 'curl' with full motion -> effective 'curl'
    expect(deriveTabPageTurn({ globalStyle: 'curl', reducedMotion: false })).toEqual({
      chosenStyle: 'curl',
      effectiveStyle: 'curl',
      animationPreference: true,
    });

    // Global 'slide' under reduced motion -> effective 'none' while preserving chosenStyle & animationPreference
    expect(deriveTabPageTurn({ globalStyle: 'slide', reducedMotion: true })).toEqual({
      chosenStyle: 'slide',
      effectiveStyle: 'none',
      animationPreference: true,
    });

    // Per-tab `A` turns off animation -> 'none'; turning `A` back on restores 'slide' (or 'curl' when global is 'none')
    expect(
      deriveTabPageTurn({ globalStyle: 'slide', reducedMotion: false, tabOverride: false }),
    ).toEqual({
      chosenStyle: 'none',
      effectiveStyle: 'none',
      animationPreference: false,
    });
    expect(
      deriveTabPageTurn({ globalStyle: 'slide', reducedMotion: false, tabOverride: true }),
    ).toEqual({
      chosenStyle: 'slide',
      effectiveStyle: 'slide',
      animationPreference: true,
    });
    expect(
      deriveTabPageTurn({ globalStyle: 'none', reducedMotion: false, tabOverride: true }),
    ).toEqual({
      chosenStyle: 'curl',
      effectiveStyle: 'curl',
      animationPreference: true,
    });
    // Even with per-tab `A` override ON, reduced motion still wins for effectiveStyle while keeping animationPreference
    expect(
      deriveTabPageTurn({ globalStyle: 'none', reducedMotion: true, tabOverride: true }),
    ).toEqual({
      chosenStyle: 'curl',
      effectiveStyle: 'none',
      animationPreference: true,
    });
  });

  it('manages standalone ephemeral tabs cleanly: deduplication, library isolation, snapshots, and close tracking', () => {
    const ephA: EphemeralBookInfo = {
      ephemeralId: 'eph_0123456789abcdef0123456789abcdef',
      documentId: -1,
      title: 'Standalone Paper',
      creators: null,
      fileName: 'Standalone Paper.pdf',
      layout: 'fixed',
      format: 'pdf',
      size: 12000,
      hasParentFolder: true,
    };
    const ephB: EphemeralBookInfo = {
      ephemeralId: 'eph_fedcba9876543210fedcba9876543210',
      documentId: -2,
      title: 'Ad-hoc Essay',
      creators: 'M. Author',
      fileName: 'Ad-hoc Essay.epub',
      layout: 'flow',
      format: 'epub',
      size: 48000,
      hasParentFolder: true,
    };
    const libBook = sampleBook(10, 'Library Classic', 'pdf', 100, 5);

    // Multi-file standalone outcome batch activates ONLY the first item while appending all deduplicated tabs
    let state = createInitialTabsState();
    state = openStandaloneOutcomes(state, [
      { kind: 'ephemeral', book: ephA },
      { kind: 'library_book', book: libBook },
      { kind: 'ephemeral', book: ephB },
      { kind: 'ephemeral', book: ephA }, // duplicate in same batch
    ]);
    expect(orderedTabIds(state)).toEqual([
      HOME_TAB_ID,
      ephemeralTabId(ephA.ephemeralId),
      bookTabId(10),
      ephemeralTabId(ephB.ephemeralId),
    ]);
    expect(state.activeTabId).toBe(ephemeralTabId(ephA.ephemeralId));
    expect(isEphemeralTab(state.bookTabs[0])).toBe(true);
    expect(isEphemeralTab(state.bookTabs[1])).toBe(false);

    // Save snapshot on ephemeral tab A, then re-open same ephemeralId -> focuses without losing snapshot
    const snapA: ReaderTabSnapshot = { layout: 'fixed', page: 12, zoom: 1.25, bookmarksOpen: true };
    state = setTabSnapshot(state, ephemeralTabId(ephA.ephemeralId), snapA);
    state = activateTab(state, bookTabId(10));
    state = openEphemeralTab(state, { ...ephA, title: 'Updated Paper Title' });
    expect(state.activeTabId).toBe(ephemeralTabId(ephA.ephemeralId));
    expect(state.bookTabs[0].title).toBe('Updated Paper Title');
    expect(state.bookTabs[0].snapshot).toEqual(snapA);

    // Library work/folder mutations ignore ephemeral tabs completely (even if workId === 0 or folderId === 0 passed)
    expect(closeTabsForWork(state, 0)).toBe(state);
    expect(closeTabsForWorks(state, new Set([0]))).toBe(state);
    expect(closeTabsForFolders(state, new Set([0]))).toBe(state);
    expect(updateWorkTitleInTabs(state, 0, 'Should Not Touch Ephemeral')).toBe(state);
    expect(mergeWorksInTabs(state, 999999, [0], 'Merged')).toBe(state);

    // Closing ephemeral tab A reports its exact ephemeralId in closedEphemeralIds and focuses right neighbor (`doc:10`)
    const afterCloseA = closeActiveBookTab(state);
    expect(closedEphemeralIds(state, afterCloseA)).toEqual([ephA.ephemeralId]);
    expect(afterCloseA.activeTabId).toBe(bookTabId(10));

    // Closing all tabs reports surviving ephemeralId B for cleanup
    const afterCloseAll = closeAllBookTabs(afterCloseA);
    expect(closedEphemeralIds(afterCloseA, afterCloseAll)).toEqual([ephB.ephemeralId]);
  });

  it('resolves and preserves per-tab pageColorFilter, pageContrast, and scanGamma overrides in ReaderTabSnapshot', () => {
    // Pure resolution layering overrides over global preferences with clamping
    const defaults = deriveTabColorSettings({});
    expect(defaults).toEqual({
      pageColorFilter: 'none',
      pageContrast: 1.0,
      scanGamma: 1.0,
      overrides: {},
    });

    const layered = deriveTabColorSettings({
      globalFilter: 'sepia',
      globalContrast: 1.15,
      globalGamma: 1.1,
      filterOverride: 'dark',
      contrastOverride: 2.5, // clamped to 1.8
      gammaOverride: null, // inherits global 1.1
    });
    expect(layered).toEqual({
      pageColorFilter: 'dark',
      pageContrast: 1.8,
      scanGamma: 1.1,
      overrides: {
        pageColorFilter: 'dark',
        pageContrast: 1.8,
      },
    });

    let state = createInitialTabsState();
    state = openBookTab(state, sampleBook(7, 'Principia', 'pdf', 70));
    state = setTabSnapshot(state, bookTabId(7), {
      layout: 'fixed',
      page: 88,
      zoom: 1.5,
      fitMode: 'manual',
    });

    // Apply per-tab color overrides without losing page / zoom / fitMode
    state = setTabColorOverrides(
      state,
      bookTabId(7),
      { pageColorFilter: 'dark', pageContrast: 1.35, scanGamma: 0.85 },
      { pageColorFilter: 'none', pageContrast: 1.0, scanGamma: 1.0 },
    );
    expect(state.bookTabs[0].snapshot).toMatchObject({
      layout: 'fixed',
      page: 88,
      zoom: 1.5,
      fitMode: 'manual',
      pageColorFilter: 'dark',
      pageContrast: 1.35,
      scanGamma: 0.85,
      pageColorFilterOverride: 'dark',
      pageContrastOverride: 1.35,
      scanGammaOverride: 0.85,
    });

    // Work title updates and tab reordering keep color overrides intact
    state = openBookTab(state, sampleBook(8, 'Opticks', 'epub', 80));
    state = updateWorkTitleInTabs(state, 70, 'Principia Mathematica');
    state = reorderBookTab(state, 0, 1);
    expect(state.bookTabs[1].snapshot?.pageColorFilterOverride).toBe('dark');
    expect(state.bookTabs[1].snapshot?.pageContrastOverride).toBe(1.35);
    expect(state.bookTabs[1].snapshot?.scanGammaOverride).toBe(0.85);

    // Clearing overrides falls back cleanly to global preferences while retaining reading position
    state = setTabColorOverrides(state, bookTabId(7), null, {
      pageColorFilter: 'sepia',
      pageContrast: 1.2,
      scanGamma: 1.1,
    });
    expect(state.bookTabs[1].snapshot).toMatchObject({
      page: 88,
      zoom: 1.5,
      pageColorFilter: 'sepia',
      pageContrast: 1.2,
      scanGamma: 1.1,
    });
    expect(state.bookTabs[1].snapshot?.pageColorFilterOverride).toBeUndefined();
    expect(state.bookTabs[1].snapshot?.pageContrastOverride).toBeUndefined();
    expect(state.bookTabs[1].snapshot?.scanGammaOverride).toBeUndefined();
  });

  it('resolves and preserves per-tab autoCrop and autoCropOverride in ReaderTabSnapshot across tab operations', () => {
    expect(deriveTabAutoCrop({})).toEqual({ autoCrop: false });
    expect(deriveTabAutoCrop({ globalAutoCrop: true })).toEqual({ autoCrop: true });
    expect(deriveTabAutoCrop({ globalAutoCrop: false, tabOverride: true })).toEqual({
      autoCrop: true,
      override: true,
    });
    expect(deriveTabAutoCrop({ globalAutoCrop: true, tabOverride: false })).toEqual({
      autoCrop: false,
      override: false,
    });

    let state = createInitialTabsState();
    state = openBookTab(state, sampleBook(15, 'Scanned Treatise', 'pdf', 150));
    state = setTabSnapshot(state, bookTabId(15), {
      layout: 'fixed',
      page: 34,
      u: 0.2,
      v: 0.45,
      zoom: 1.3,
      fitMode: 'manual',
    });

    // Enable per-tab autoCrop override while global default is false
    state = setTabAutoCropOverride(state, bookTabId(15), true, false);
    expect(state.bookTabs[0].snapshot).toMatchObject({
      layout: 'fixed',
      page: 34,
      u: 0.2,
      v: 0.45,
      zoom: 1.3,
      fitMode: 'manual',
      autoCrop: true,
      autoCropOverride: true,
    });

    // Preserved across title edits and tab reordering
    state = openBookTab(state, sampleBook(16, 'Modern Monograph', 'pdf', 160));
    state = updateWorkTitleInTabs(state, 150, 'Scanned Treatise (2nd Ed.)');
    state = reorderBookTab(state, 0, 1);
    expect(state.bookTabs[1].snapshot?.autoCrop).toBe(true);
    expect(state.bookTabs[1].snapshot?.autoCropOverride).toBe(true);
    expect(state.bookTabs[1].snapshot?.page).toBe(34);

    // Clearing override inherits global `autoCrop: true` and removes `autoCropOverride`
    state = setTabAutoCropOverride(state, bookTabId(15), null, true);
    expect(state.bookTabs[1].snapshot?.autoCrop).toBe(true);
    expect(state.bookTabs[1].snapshot?.autoCropOverride).toBeUndefined();

    // Clearing override when global `autoCrop: false` falls back to `false`
    state = setTabAutoCropOverride(state, bookTabId(15), null, false);
    expect(state.bookTabs[1].snapshot?.autoCrop).toBe(false);
    expect(state.bookTabs[1].snapshot?.autoCropOverride).toBeUndefined();
  });
});
