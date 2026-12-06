/**
 * The app: unified Acrobat-style tab strip at the top of the Win32 window, the Library permanently
 * mounted in memory (`'home'`) so scroll position, filters, search, selection and Details return in
 * 0ms, and open book tabs managed by `tabs-model.ts`.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { StartupOptions } from '../protocol';
import type { Shortcut } from '../reader/messages';
import {
  api,
  type BookRow,
  type ReaderTarget,
  type SelectedBook,
  type StandaloneOpenOutcome,
} from './api';
import { ContextMenuProvider } from './ContextMenu';
import { exchangeHooks } from './ExchangeSection';
import type { ExchangeAction } from './exchange';
import { tn, useT } from './i18n';
import { ConfirmDialog, reasonOf } from './library/dialogs';
import { FRESH_LIBRARY, type LibraryMemory, type LibraryMenuAction, LibraryView } from './library/LibraryView';
import { formatAddRootsNotice } from './library/sidebar-model';
import { useLibrary } from './library/use-books';
import { PreferencesDialog } from './preferences/PreferencesDialog';
import { currentPreferences, updatePreferences } from './preferences/store';
import type { PdfAction } from './reader/annotations/AnnotationUi';
import { type ReaderProbe, ReaderView } from './reader/ReaderView';
import {
  activateTab,
  activeBookTab,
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
  HOME_TAB_ID,
  MAX_UNCONFIRMED_BULK_TABS,
  mergeWorksInTabs,
  nextTab,
  openBooksInTabs,
  openBookTab,
  openStandaloneOutcomes,
  prevTab,
  type BookTab,
  type ReaderTabSnapshot,
  reorderBookTab,
  selectTabByIndex,
  setTabSnapshot,
  type TabId,
  type TabsState,
  updateWorkTitleInTabs,
} from './tabs-model';
import { TitleBar, type TitleBarMenuAction, useWindowChrome } from './TitleBar';

const WINDOW_CLOSE_FLUSH_MS = 750;
const WORK_GONE_RE = /(?:a obra \d+ não existe|there is no work \d+)/i;

function isWorkGoneError(reason: unknown): boolean {
  const message = String(reason instanceof Error ? reason.message : reason);
  return WORK_GONE_RE.test(message);
}

function shortcutDigitOf(event: KeyboardEvent): number | null {
  if (/^[1-9]$/.test(event.key)) {
    return Number(event.key);
  }
  const match = /^Digit([1-9])$/.exec(event.code ?? '');
  return match !== null ? Number(match[1]) : null;
}

export function App({ options }: { options: StartupOptions }): React.JSX.Element {
  const t = useT();
  const library = useLibrary();
  const [tabs, setTabs] = useState<TabsState>(createInitialTabsState);
  const consumedTargets = useRef(new Map<string, number>());
  const memory = useRef<LibraryMemory>(FRESH_LIBRARY);
  const chosen = useRef<SelectedBook[]>([]);
  const [calibreRequest, setCalibreRequest] = useState<{ folder: string; at: number } | null>(null);
  const rows = useRef<{ rows: BookRow[]; total: number; text: string; folder: number | null }>({
    rows: [],
    total: 0,
    text: '',
    folder: null,
  });
  const probe = useRef<ReaderProbe | null>(null);
  const snapshotGetterRef = useRef<(() => ReaderTabSnapshot | undefined) | null>(null);
  const readerFlushRef = useRef<(() => Promise<void>) | null>(null);
  const windowClosingRef = useRef(false);
  const lastLibraryLocationRef = useRef<string | null>(null);
  const opened = useRef(0);
  const libraryActionsRef = useRef<((action: LibraryMenuAction) => void) | null>(null);
  const openBookDetailsRef = useRef<((book: BookRow, restoreFocusTo?: HTMLElement | null) => void) | null>(null);
  const [exchangeBusy, setExchangeBusy] = useState(false);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [pendingBulkOpen, setPendingBulkOpen] = useState<BookRow[] | null>(null);
  const [dragOverStandalone, setDragOverStandalone] = useState(false);
  const [toast, setToast] = useState<{ text: string; failed: boolean } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const openPreferences = useCallback(() => setPreferencesOpen(true), []);

  const showToast = useCallback((text: string, failed = false) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ text, failed });
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3200);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    },
    [],
  );

  const activeTab = activeBookTab(tabs);
  const activeBook = activeTab?.book ?? null;
  const isHomeActive = activeTab === null;
  const windowTitle = activeTab === null ? 'Musaeum' : t('common.window.bookTitle', { title: activeTab.title });
  const chrome = useWindowChrome(windowTitle);
  const chromeRef = useRef(chrome);
  chromeRef.current = chrome;

  const transitionTabs = useCallback(
    (updater: (prev: TabsState) => TabsState) => {
      const capturedOutgoing = snapshotGetterRef.current?.();
      setTabs((prev) => {
        const base =
          prev.activeTabId !== HOME_TAB_ID && capturedOutgoing !== undefined
            ? setTabSnapshot(prev, prev.activeTabId, capturedOutgoing)
            : prev;
        const next = updater(base);
        if (next === prev) {
          return prev;
        }
        const closedEph = closedEphemeralIds(prev, next);
        for (const ephId of closedEph) {
          void api.closeEphemeral(ephId).catch(() => {});
        }
        if (next.activeTabId !== prev.activeTabId) {
          probe.current = null;
          if (next.activeTabId === HOME_TAB_ID) {
            if (chromeRef.current.fullscreen) {
              void chromeRef.current.setFullscreen(false);
            }
            setCalibreRequest(null);
            library.refresh();
          }
        }
        return next;
      });
    },
    [library],
  );

  const selectTab = useCallback(
    (tabId: TabId) => {
      transitionTabs((prev) => activateTab(prev, tabId));
    },
    [transitionTabs],
  );

  const closeTabById = useCallback(
    (tabId: string) => {
      consumedTargets.current.delete(tabId);
      transitionTabs((prev) => closeTab(prev, tabId));
    },
    [transitionTabs],
  );

  const handleCloseOtherTabs = useCallback(
    (keepTabId: string) => {
      for (const key of consumedTargets.current.keys()) {
        if (key !== keepTabId) {
          consumedTargets.current.delete(key);
        }
      }
      transitionTabs((prev) => closeOtherTabs(prev, keepTabId));
    },
    [transitionTabs],
  );

  const handleCloseTabsToRight = useCallback(
    (fromTabId: string) => {
      transitionTabs((prev) => {
        const next = closeTabsToRight(prev, fromTabId);
        const kept = new Set(next.bookTabs.map((tab) => tab.id));
        for (const key of consumedTargets.current.keys()) {
          if (!kept.has(key)) {
            consumedTargets.current.delete(key);
          }
        }
        return next;
      });
    },
    [transitionTabs],
  );

  const handleCloseAllTabs = useCallback(() => {
    consumedTargets.current.clear();
    transitionTabs(closeAllBookTabs);
  }, [transitionTabs]);

  const handleReorderTab = useCallback((fromIndex: number, toIndex: number) => {
    setTabs((prev) => reorderBookTab(prev, fromIndex, toIndex));
  }, []);

  const handleOpenTabDetails = useCallback((tab: BookTab, triggerEl: HTMLElement | null) => {
    if (tab.ephemeralId !== undefined) {
      return;
    }
    const row = tab.book ?? rows.current.rows.find((candidate) => candidate.documentId === tab.documentId);
    if (row !== undefined) {
      openBookDetailsRef.current?.(row, triggerEl);
    }
  }, []);

  const handleOpenReaderDetails = useCallback((book: BookRow, restoreFocusTo?: HTMLElement | null) => {
    openBookDetailsRef.current?.(book, restoreFocusTo);
  }, []);

  const copyBookFiles = useCallback(
    (documentIds: number[]) => {
      if (documentIds.length === 0) {
        return;
      }
      void api
        .copyBooksToClipboard(documentIds)
        .then((result) => {
          if (result.missing > 0) {
            showToast(
              tn('common.file.copiedWithMissing', result.copied, {
                copied: result.copied,
                missing: result.missing,
              }),
            );
          } else {
            showToast(tn('common.file.copied', result.copied));
          }
        })
        .catch((reason: unknown) => showToast(reasonOf(reason), true));
    },
    [showToast],
  );

  const revealBookFile = useCallback(
    (documentId: number) => {
      void api
        .revealBookInExplorer(documentId)
        .catch((reason: unknown) => showToast(reasonOf(reason), true));
    },
    [showToast],
  );

  const applyStandaloneOutcome = useCallback(
    (outcome: StandaloneOpenOutcome) => {
      opened.current++;
      transitionTabs((prev) => openStandaloneOutcomes(prev, [outcome]));
    },
    [transitionTabs],
  );

  const handleOpenStandaloneDialog = useCallback(() => {
    void api
      .openStandaloneFile()
      .then((outcome) => {
        if (outcome !== null) {
          applyStandaloneOutcome(outcome);
        }
      })
      .catch((reason: unknown) => showToast(reasonOf(reason), true));
  }, [applyStandaloneOutcome, showToast]);

  const copyEphemeralFile = useCallback(
    (ephemeralId: string) => {
      void api
        .copyEphemeralToClipboard(ephemeralId)
        .then((result) => showToast(tn('common.file.copied', result.copied)))
        .catch((reason: unknown) => showToast(reasonOf(reason), true));
    },
    [showToast],
  );

  const revealEphemeralFile = useCallback(
    (ephemeralId: string) => {
      void api
        .revealEphemeralInExplorer(ephemeralId)
        .catch((reason: unknown) => showToast(reasonOf(reason), true));
    },
    [showToast],
  );

  const addEphemeralFolder = useCallback(
    (ephemeralId: string) => {
      void api
        .addEphemeralFolderToLibrary(ephemeralId)
        .then((result) => {
          if (result.added.length > 0) {
            library.refresh();
            showToast(t('reader.ephemeral.folderAdded'));
          }
          const problem = formatAddRootsNotice(result);
          if (problem !== null) {
            showToast(problem, result.added.length === 0);
          }
        })
        .catch((reason: unknown) => showToast(reasonOf(reason), true));
    },
    [library, showToast, t],
  );

  const drainPendingStandalone = useCallback(() => {
    void api
      .drainPendingStandaloneFiles()
      .then((batch) => {
        if (batch !== null && typeof batch === 'object') {
          if (Array.isArray(batch.items) && batch.items.length > 0) {
            opened.current += batch.items.length;
            transitionTabs((prev) => openStandaloneOutcomes(prev, batch.items));
          }
          if (Array.isArray(batch.errors) && batch.errors.length > 0) {
            showToast(batch.errors[0], true);
          }
        }
      })
      .catch(() => {});
  }, [transitionTabs, showToast]);

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !('__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>))
    ) {
      return;
    }
    drainPendingStandalone();
    const stopReady = listen('standalone-files-ready', () => {
      drainPendingStandalone();
    });
    const stopDrag = listen<boolean>('standalone-drag-state', (event) => {
      setDragOverStandalone(Boolean(event.payload));
    });
    return () => {
      void stopReady.then((unlisten) => unlisten());
      void stopDrag.then((unlisten) => unlisten());
    };
  }, [drainPendingStandalone]);

  /** Switches back to the Library (`'home'`) tab while keeping the open book's tab in the strip. */
  const goHome = useCallback(() => {
    transitionTabs((prev) => activateTab(prev, HOME_TAB_ID));
  }, [transitionTabs]);

  const handleTitleBarMenuAction = useCallback(
    (action: TitleBarMenuAction) => {
      if (action === 'open-file') {
        handleOpenStandaloneDialog();
        return;
      }
      if (action === 'preferences') {
        setPreferencesOpen(true);
        return;
      }
      if (action === 'manage-folders' || action === 'calibre' || action === 'fields') {
        transitionTabs((prev) => activateTab(prev, HOME_TAB_ID));
      }
      libraryActionsRef.current?.(action);
    },
    [handleOpenStandaloneDialog, transitionTabs],
  );

  const open = useCallback(
    (next: BookRow, at?: ReaderTarget) => {
      opened.current++;
      transitionTabs((prev) => openBookTab(prev, next, at ?? null));
    },
    [transitionTabs],
  );

  const openMany = useCallback(
    (booksToOpen: BookRow[]) => {
      if (booksToOpen.length === 0) {
        return;
      }
      if (booksToOpen.length > MAX_UNCONFIRMED_BULK_TABS) {
        setPendingBulkOpen(booksToOpen);
        return;
      }
      opened.current++;
      transitionTabs((prev) => openBooksInTabs(prev, booksToOpen));
    },
    [transitionTabs],
  );

  const openDocumentIds = useMemo(
    () =>
      new Set(
        tabs.bookTabs
          .filter((tab) => tab.ephemeralId === undefined && tab.documentId > 0)
          .map((tab) => tab.documentId),
      ),
    [tabs.bookTabs],
  );

  const handleWorkSaved = useCallback((workId: number, nextTitle: string) => {
    setTabs((prev) => updateWorkTitleInTabs(prev, workId, nextTitle));
  }, []);

  const handleRootRemoved = useCallback(
    (removedFolderIds: ReadonlySet<number>) => {
      transitionTabs((prev) => closeTabsForFolders(prev, removedFolderIds));
    },
    [transitionTabs],
  );

  const handleWorkRemoved = useCallback(
    (workId: number) => {
      transitionTabs((prev) => closeTabsForWork(prev, workId));
    },
    [transitionTabs],
  );

  const handleWorksMerged = useCallback((keepWorkId: number, mergedWorkIds: readonly number[]) => {
    setTabs((prev) => mergeWorksInTabs(prev, keepWorkId, mergedWorkIds));
    void api
      .workMetadata(keepWorkId)
      .then((work) => setTabs((prev) => updateWorkTitleInTabs(prev, keepWorkId, work.title)))
      .catch(() => {});
  }, []);

  const handleSuggestionAccepted = useCallback(
    (keepWorkId: number, candidateWorkId: number, candidateDocumentId: number) => {
      transitionTabs((prev) => {
        const afterDoc = closeTabForDocument(prev, candidateDocumentId);
        return candidateWorkId !== keepWorkId
          ? mergeWorksInTabs(afterDoc, keepWorkId, [candidateWorkId])
          : afterDoc;
      });
    },
    [transitionTabs],
  );

  // Close open tabs from a previous library when switching library databases.
  useEffect(() => {
    const location = library.info?.location ?? null;
    if (
      lastLibraryLocationRef.current !== null &&
      location !== null &&
      location !== lastLibraryLocationRef.current
    ) {
      transitionTabs(closeAllBookTabs);
    }
    if (location !== null) {
      lastLibraryLocationRef.current = location;
    }
  }, [library.info?.location, transitionTabs]);

  // If any open tab's work was deleted in the library database while open in the background,
  // close its tab cleanly (note: files moved/deleted on disk keep their `work` row and instead
  // display the localized missing-file error inside the tab when reactivated).
  const openWorkIdsKey = [
    ...new Set(
      tabs.bookTabs
        .filter((tab) => tab.ephemeralId === undefined && tab.workId > 0)
        .map((tab) => tab.workId),
    ),
  ]
    .sort((a, b) => a - b)
    .join(',');
  useEffect(() => {
    if (library.info?.open !== true || openWorkIdsKey === '') {
      return;
    }
    let active = true;
    const workIds = openWorkIdsKey.split(',').map(Number);
    void Promise.all(
      workIds.map((workId) =>
        api.workMetadata(workId).then(
          () => null,
          (reason: unknown) => (isWorkGoneError(reason) ? workId : null),
        ),
      ),
    ).then((results) => {
      if (!active) {
        return;
      }
      const deleted = new Set(results.filter((id): id is number => id !== null));
      if (deleted.size > 0) {
        transitionTabs((prev) => closeTabsForWorks(prev, deleted));
      }
    });
    return () => {
      active = false;
    };
  }, [library.generation, library.info?.open, openWorkIdsKey, transitionTabs]);

  const handleWindowClose = useCallback(async () => {
    if (windowClosingRef.current) {
      return;
    }
    windowClosingRef.current = true;
    try {
      const flush = readerFlushRef.current?.();
      if (flush !== undefined) {
        await Promise.race([
          flush,
          new Promise<void>((resolve) => setTimeout(resolve, WINDOW_CLOSE_FLUSH_MS)),
        ]);
      }
    } catch {
      // Proceed with shutdown even if saving failed.
    }
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>)) {
      await invoke('confirm_window_close').catch(() => {
        chromeRef.current.close();
      });
    } else {
      chromeRef.current.close();
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>))) {
      return;
    }
    const stop = listen('app-close-requested', () => {
      void handleWindowClose();
    });
    return () => {
      void stop.then((unlisten) => unlisten());
    };
  }, [handleWindowClose]);

  const handleReaderShortcut = useCallback(
    (key: Shortcut) => {
      if (preferencesOpen || document.querySelector('.modal-overlay') !== null) {
        return;
      }
      if (key === 'preferences') {
        setPreferencesOpen(true);
      } else if (key === 'open-file') {
        handleOpenStandaloneDialog();
      } else if (key === 'next-tab') {
        transitionTabs(nextTab);
      } else if (key === 'prev-tab') {
        transitionTabs(prevTab);
      } else if (key === 'close-tab') {
        transitionTabs((prev) => {
          if (prev.activeTabId !== HOME_TAB_ID) {
            consumedTargets.current.delete(prev.activeTabId);
          }
          return closeActiveBookTab(prev);
        });
      } else if (key.startsWith('tab-')) {
        const digit = Number(key.slice(4));
        transitionTabs((prev) => selectTabByIndex(prev, digit));
      }
    },
    [preferencesOpen, handleOpenStandaloneDialog, transitionTabs],
  );

  // Global shortcuts: Ctrl+, (Preferences), F11 (reader fullscreen), Ctrl+Tab / Ctrl+Shift+Tab,
  // Ctrl+W / Ctrl+F4, and Ctrl+1..Ctrl+9.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === ',' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        setPreferencesOpen(true);
        return;
      }
      if (event.key === 'F11' && !event.ctrlKey && !event.altKey && !event.metaKey && (!isHomeActive || chrome.fullscreen)) {
        event.preventDefault();
        void chrome.toggleFullscreen();
        return;
      }
      if (preferencesOpen || document.querySelector('.modal-overlay') !== null) {
        return;
      }
      if (
        (event.key === 'o' || event.key === 'O') &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        handleOpenStandaloneDialog();
        return;
      }
      if (event.ctrlKey && !event.altKey && !event.metaKey) {
        if (event.key === 'Tab') {
          event.preventDefault();
          transitionTabs(event.shiftKey ? prevTab : nextTab);
          return;
        }
        if (!event.shiftKey && (event.key === 'w' || event.key === 'W' || event.key === 'F4')) {
          event.preventDefault();
          transitionTabs((prev) => {
            if (prev.activeTabId !== HOME_TAB_ID) {
              consumedTargets.current.delete(prev.activeTabId);
            }
            return closeActiveBookTab(prev);
          });
          return;
        }
        if (!event.shiftKey) {
          const digit = shortcutDigitOf(event);
          if (digit !== null) {
            event.preventDefault();
            transitionTabs((prev) => selectTabByIndex(prev, digit));
          }
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isHomeActive, chrome, preferencesOpen, handleOpenStandaloneDialog, transitionTabs]);

  const onRows = useCallback(
    (list: BookRow[], total: number, shown: { text: string; folder: number | null; filter: unknown }) => {
      rows.current = { rows: list, total, ...shown };
    },
    [],
  );

  const onSelection = useCallback((books: SelectedBook[]) => {
    chosen.current = books;
  }, []);

  const currentTarget = activeTab?.target ?? null;

  useEffect(() => {
    if (!options.e2e) {
      return;
    }
    // For tests that drive this window from outside, through the WebView's debugging protocol:
    // what the app shows, read exactly; what they do, they do with the input a person would give,
    // except adding a folder, which goes through the system's own dialog.
    (window as unknown as { musaeumApp: unknown }).musaeumApp = {
      view: () => (activeBook === null ? 'library' : 'reader'),
      library: () => library.info,
      rows: () => rows.current,
      folders: () => library.folders,
      opened: () => opened.current,
      addRoot: (path: string) => api.addRoot(path).then((info) => (library.refresh(), info)),
      reader: () => {
        const current = probe.current;
        if (activeBook === null || current === null) {
          return null;
        }
        return {
          kind: current.kind,
          documentId: current.documentId,
          ready: current.ready,
          error: current.error,
          status: current.fixed?.status() ?? null,
          outline: current.outline,
          saved: current.fixed?.saved() ?? null,
          bookmarks: current.bookmarks,
          ephemeralId: activeTab?.ephemeralId ?? null,
          exchangeReport: current.exchangeReport,
          selection: current.selection,
          annotations: current.annotations.map((entry) => ({
            uuid: entry.annotation.uuid,
            kind: entry.annotation.kind,
            color: entry.annotation.color,
            note: entry.annotation.note,
            quote: entry.annotation.quote,
            quoteSource: entry.annotation.quoteSource,
            anchorState: entry.annotation.anchorState,
            progression: entry.annotation.progression,
            pending: entry.pending,
            marks: entry.marks.map((mark) => ({ page: mark.page, start: mark.start, end: mark.end, quads: mark.quads.length })),
            ranges: entry.ranges,
          })),
          flow:
            current.flow === null
              ? null
              : {
                  origin: current.flow.info.origin,
                  mode: current.flow.currentMode,
                  animated: current.flow.isAnimated,
                  relocation: current.flow.relocation,
                  saved: current.flow.savedPosition,
                  restored: current.flow.info.saved,
                  layouts: current.flow.layouts.slice(),
                  sections: current.flow.info.sections.length,
                  cached: current.flow.info.cached,
                  openMs: current.flow.info.openMs,
                },
        };
      },
      inspectFixed: () => probe.current?.fixed?.inspect() ?? null,
      /** The categories, tags, collections, smart collections and custom fields, as the side has them. */
      taxonomy: () => api.taxonomy(),
      /** A work as the editor reads it. */
      workMetadata: (work: number) => api.workMetadata(work),
      /** The books chosen in the library, as the details panel edits them. */
      selection: () => chosen.current,
      /** Opens the Calibre import for this folder, as the folder dialog would have given it. */
      openCalibre: (path: string) => setCalibreRequest({ folder: path, at: Date.now() }),
      /** What waits for review: suggestions and works that may be one. */
      review: () => api.review(),
      fulltextStatus: () => api.fulltextStatus(),
      fulltextSearch: (query: string) => api.fulltextSearch(query),
      /** Where the book open now was asked to be shown, if at a match. */
      target: () => currentTarget,
      /** Where a match of the text search is, as the flowing reader names places. */
      flowPlace: (document: number, unit: number, position: number, length: number) => api.fulltextFlowPlace(document, unit, position, length),
      /** Marks a range of the flowing book open now with a note, as the selection toolbar would. */
      annotateFlow: (start: string, end: string, note: string) =>
        activeBook === null ? Promise.reject(new Error('no book is open')) : api.createFlowAnnotation(activeBook.documentId, start, end, { kind: 'highlight', color: 'yellow', note }),
      /** Shows a page of the open fixed document, as an entry of its outline does. */
      goToPage: (page: number) => probe.current?.fixed?.send({ type: 'go-to-page', page }),
      /** The open fixed document's annotations, whole, with their segments and selectors. */
      fixedAnnotations: () => {
        const session = probe.current?.fixed?.session;
        return session === null || session === undefined ? null : api.fixedAnnotations(session.id);
      },
      /** One of a PDF's actions, with the path the dialog would have given. */
      pdf: (action: string, path?: string) => probe.current?.pdf?.(action as PdfAction, path) ?? null,
      /** What PDFium reads in a file. */
      pdfAnnotations: (path: string) => api.e2ePdfAnnotations(path),
      /**
       * JSON-LD and the reports, run as a button of `surface` runs them (`reader`, `details`, `batch`,
       * `library`), with the path the dialog would have given and, for a report, a fixed time.
       */
      exchange: (surface: string, action: string, path?: string, generatedAt?: number) => {
        const run = exchangeHooks.get(surface);
        // i18n: not for people (only the end-to-end test reads it)
        return run === undefined ? Promise.resolve({ ok: false, error: `no ${surface} here` }) : run(action as ExchangeAction, path, generatedAt);
      },
      /** Each page's text of a PDF, as PDFium reads it. */
      pdfText: (path: string) => api.e2ePdfText(path),
      resizeWindow: (width: number, height: number) => invoke('e2e_resize_window', { width, height }),
      openedLinks: () => invoke<string[]>('e2e_opened_links'),
      /** A page's characters as the compositor gets them, as bytes, for a test to aim a drag with. */
      pageChars: async (page: number) => {
        const session = probe.current?.fixed?.session;
        if (session === null || session === undefined) {
          return null;
        }
        const bytes = await invoke<ArrayBuffer>('page_chars', { session: session.id, page });
        return Array.from(new Uint8Array(bytes));
      },
      /** A page's line model as the host has it now: empty while it is being traced. */
      lineModel: async (page: number) => {
        const session = probe.current?.fixed?.session;
        if (session === null || session === undefined) {
          return null;
        }
        const bytes = await invoke<ArrayBuffer>('line_model', { session: session.id, page });
        return Array.from(new Uint8Array(bytes));
      },
      /** Every preference, as the interface applies them. */
      preferences: () => currentPreferences(),
      /** Changes preferences as the Preferences dialog would. */
      setPreferences: (patch: Record<string, unknown>) => updatePreferences(patch),
      /** Opens the Preferences, as Ctrl+, does. */
      openPreferences: () => setPreferencesOpen(true),
      /** What the open library's cache holds. */
      cacheReport: () => api.cacheReport(),
      /** Open tabs and active tab id, for end-to-end verification of tab lifecycle. */
      tabs: () => ({
        activeTabId: tabs.activeTabId,
        bookTabs: tabs.bookTabs.map((tab) => ({
          id: tab.id,
          documentId: tab.documentId,
          workId: tab.workId,
          ephemeralId: tab.ephemeralId ?? null,
          title: tab.title,
          snapshot: tab.snapshot ?? null,
        })),
      }),
      openStandalone: (path: string) =>
        api.e2eOpenStandaloneFile(path).then((out) => (applyStandaloneOutcome(out), out)),
      removeWorkTabs: (workId: number) => handleWorkRemoved(workId),
      rects: () => ({
        canvas: document.querySelector('.reader-canvas')?.getBoundingClientRect().toJSON() ?? null,
        frame: document.querySelector('.reader-frame')?.getBoundingClientRect().toJSON() ?? null,
        dpr: devicePixelRatio,
      }),
    };
  }, [options.e2e, activeBook, activeTab, library, currentTarget, tabs, applyStandaloneOutcome, handleWorkRemoved]);

  const unconsumedTarget =
    activeTab !== null &&
    activeTab.target !== null &&
    consumedTargets.current.get(activeTab.id) !== activeTab.targetSeq
      ? activeTab.target
      : null;

  return (
    <ContextMenuProvider>
      <div className="app">
        <TitleBar
          tabs={tabs.bookTabs}
          activeTabId={tabs.activeTabId}
          libraryOpen={library.info?.open === true}
          exchangeBusy={exchangeBusy}
          maximized={chrome.maximized}
          hidden={chrome.fullscreen}
          onSelectTab={selectTab}
          onCloseTab={closeTabById}
          onCloseOtherTabs={handleCloseOtherTabs}
          onCloseTabsToRight={handleCloseTabsToRight}
          onCloseAllTabs={handleCloseAllTabs}
          onReorderTab={handleReorderTab}
          onTabDetails={handleOpenTabDetails}
          onCopyTabFile={(docId) => copyBookFiles([docId])}
          onRevealTabFile={revealBookFile}
          onCopyEphemeralFile={copyEphemeralFile}
          onRevealEphemeralFile={revealEphemeralFile}
          onAddEphemeralFolder={addEphemeralFolder}
          onMenuAction={handleTitleBarMenuAction}
          onOpenPreferences={openPreferences}
          onMinimize={chrome.minimize}
          onToggleMaximize={chrome.toggleMaximize}
          onClose={() => void handleWindowClose()}
        />
        <div className="app-stage">
          <div
            className="library-host"
            hidden={!isHomeActive}
            inert={!isHomeActive || undefined}
            aria-hidden={!isHomeActive || undefined}
          >
            <LibraryView
              active={isHomeActive}
              info={library.info}
              folders={library.folders}
              generation={library.generation}
              onChanged={library.refresh}
              onOpen={open}
              memory={memory}
              onRows={onRows}
              onSelection={onSelection}
              calibreRequest={calibreRequest}
              onPreferences={openPreferences}
              onOpenStandaloneFile={handleOpenStandaloneDialog}
              actionsRef={libraryActionsRef}
              openBookDetailsRef={openBookDetailsRef}
              onExchangeBusyChange={setExchangeBusy}
              onWorkSaved={handleWorkSaved}
              onRootRemoved={handleRootRemoved}
              onWorksMerged={handleWorksMerged}
              onSuggestionAccepted={handleSuggestionAccepted}
              openDocumentIds={openDocumentIds}
              onOpenMany={openMany}
              onCopyFiles={copyBookFiles}
              onRevealFile={revealBookFile}
              onToast={showToast}
            />
          </div>
          {activeTab !== null && activeBook !== null ? (
            <ReaderView
              key={activeTab.id}
              book={activeBook}
              ephemeral={activeTab.ephemeral}
              options={options}
              onBack={goHome}
              onCloseTab={() => closeTabById(activeTab.id)}
              onSessionClosed={library.refresh}
              snapshot={activeTab.snapshot}
              snapshotGetterRef={snapshotGetterRef}
              onSnapshotCapture={(captured) => {
                const tabId = activeTab.id;
                setTabs((prev) => setTabSnapshot(prev, tabId, captured));
              }}
              flushRef={readerFlushRef}
              probe={probe}
              target={unconsumedTarget}
              targetSeq={activeTab.targetSeq}
              onTargetReached={() => {
                consumedTargets.current.set(activeTab.id, activeTab.targetSeq);
              }}
              onPreferences={openPreferences}
              onOpenBookDetails={handleOpenReaderDetails}
              isFullscreen={chrome.fullscreen}
              onToggleFullscreen={() => void chrome.toggleFullscreen()}
              onReaderShortcut={handleReaderShortcut}
              onRevealEphemeral={revealEphemeralFile}
              onAddEphemeralFolder={addEphemeralFolder}
            />
          ) : null}
        </div>
        {pendingBulkOpen !== null ? (
          <ConfirmDialog
            title={t('common.tabs.confirmBulkTitle', { count: pendingBulkOpen.length })}
            message={t('common.tabs.confirmBulkMessage')}
            confirmLabel={t('common.tabs.confirmBulkSubmit')}
            onConfirm={async () => {
              const batch = pendingBulkOpen;
              setPendingBulkOpen(null);
              opened.current++;
              transitionTabs((prev) => openBooksInTabs(prev, batch));
            }}
            onClose={() => setPendingBulkOpen(null)}
          />
        ) : null}
        {preferencesOpen ? <PreferencesDialog onClose={() => setPreferencesOpen(false)} /> : null}
        {dragOverStandalone ? (
          <div className="standalone-drop-overlay" aria-hidden="true">
            <div className="standalone-drop-card">{t('reader.dropOverlay')}</div>
          </div>
        ) : null}
        {toast !== null ? (
          <div
            className={toast.failed ? 'app-toast failed' : 'app-toast'}
            role="status"
            aria-live="polite"
          >
            {toast.text}
          </div>
        ) : null}
      </div>
    </ContextMenuProvider>
  );
}
