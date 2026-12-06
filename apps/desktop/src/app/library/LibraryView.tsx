/**
 * The library: every book in the folders it follows, as covers or as a table, found by a search
 * as it is typed, in the titles or in the books' text, or by what the side chooses: a folder, a
 * category, a tag, a collection, a smart collection, or what waits for review. A click chooses a
 * book and shows its details beside the books, to edit; Ctrl+click, Shift+click and Ctrl+A choose
 * several, and the details then change all of them at once. A double click or Enter opens a book.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Cell,
  Collection,
  Column,
  GridList,
  GridListItem,
  GridListLoadMoreItem,
  GridLayout,
  Input,
  Row,
  SearchField,
  Size,
  Table,
  TableBody,
  TableHeader,
  TableLayout,
  TableLoadMoreItem,
  ToggleButton,
  ToggleButtonGroup,
  Virtualizer,
  type Key,
  type Selection,
} from 'react-aria-components';

import { type BookRow, coverUrl, type FolderEntry, type LibraryInfo, type ReaderTarget, type SelectedBook, api } from '../api';
import { type ContextMenuEntry, findEditableTarget, useContextMenu } from '../ContextMenu';
import { tn, useLocale, useT } from '../i18n';
import { type ExchangeAction, reasonText, runExchange } from '../exchange';
import { useExchange } from '../ExchangeSection';
import { focusIsLost, useFocusReturn } from '../focus';
import { OverlayScrollbar } from '../OverlayScrollbar';
import { isMotionReduced, updatePreferences, usePreferences } from '../preferences/store';
import { expDamp } from '../scrollbar';
import { BatchPanel } from './BatchPanel';
import { CalibreDialog } from './CalibreDialog';
import { FieldsDialog, FoldersDialog, reasonOf } from './dialogs';
import { type CollectionPlace, Inspector } from './Inspector';
import { MergeDialog, ReviewView } from './Review';
import { Sidebar, SidebarShell } from './Sidebar';
import {
  cardHeightForCoverWidth,
  clampCoverWidth,
  clampSidebarWidth,
  COVER_DEFAULT_WIDTH,
  formatAddRootsNotice,
  isEditableTarget,
  resizeSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_STEP,
  stepCoverWidth,
} from './sidebar-model';
import { type Filter, filterArgs } from './taxonomy-model';
import { TextResults } from './TextResults';
import { type Shown, useBooks, useCoverVersions, useTaxonomy } from './use-books';

/** How long typing has to pause before the search runs. Short: the search answers in milliseconds. */
const SEARCH_AFTER_MS = 90;
const RESIZE_DAMPING_K = 20;
const RESIZE_SETTLE_EPSILON = 0.5;
const GRID_REFLOW_MS = 340;

const TABLE_LAYOUT_OPTIONS = { rowHeight: 36, headingHeight: 34 };

const FORMAT_NAMES: Record<string, string> = {
  pdf: 'PDF',
  epub: 'EPUB',
  mobi: 'MOBI',
  azw: 'AZW',
  azw3: 'AZW3',
  fb2: 'FB2',
  cbz: 'CBZ',
  cbr: 'CBR',
  djvu: 'DjVu',
  djv: 'DjVu',
  txt: 'TXT',
  md: 'Markdown',
  markdown: 'Markdown',
};

export function formatName(format: string): string {
  return FORMAT_NAMES[format] ?? format.toUpperCase();
}

function hueOf(text: string): number {
  let hash = 0;
  for (const character of text) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return hash % 360;
}

/** A cover the host drew, or, until there is one, a plain one with the title. */
const Cover = memo(function Cover({ book, version }: { book: BookRow; version: number }): React.JSX.Element {
  const [missing, setMissing] = useState(false);
  useEffect(() => setMissing(false), [version]);
  if (book.blake3 !== null && !missing) {
    return (
      <img
        className="cover"
        src={coverUrl(book.blake3, version)}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setMissing(true)}
      />
    );
  }
  return (
    <div className="cover cover-plain" style={{ '--hue': hueOf(book.title) } as React.CSSProperties} aria-hidden="true">
      <span className="cover-plain-title">{book.title}</span>
      <span className="cover-plain-format">{formatName(book.format)}</span>
    </div>
  );
});

const Progress = memo(function Progress({ value }: { value: number | null }): React.JSX.Element | null {
  const t = useT();
  if (value === null || value <= 0) {
    return null;
  }
  return (
    <div className="progress" aria-label={t('library.progress', { percent: Math.round(value * 100) })}>
      <div className="progress-fill" style={{ width: `${Math.max(2, value * 100)}%` }} />
    </div>
  );
});

interface BookShelfProps {
  rows: BookRow[];
  loading: boolean;
  view: 'grid' | 'table';
  coverWidth: number;
  selection: Selection;
  versions: Map<string, number>;
  locale: string;
  onSelect(keys: Selection): void;
  onOpenBook(key: Key): void;
  onLoadMore(): void;
}

const BookShelf = memo(function BookShelf({
  rows,
  loading,
  view,
  coverWidth,
  selection,
  versions,
  locale,
  onSelect,
  onOpenBook,
  onLoadMore,
}: BookShelfProps): React.JSX.Element {
  const t = useT();
  const collectionDeps = useMemo(() => [versions, locale], [versions, locale]);
  const gridLayoutOptions = useMemo(() => {
    const width = clampCoverWidth(coverWidth);
    const size = new Size(width, cardHeightForCoverWidth(width));
    return {
      minItemSize: size,
      maxItemSize: size,
      minSpace: new Size(20, 22),
      preserveAspectRatio: true,
    };
  }, [coverWidth]);

  return view === 'grid' ? (
    <Virtualizer key="grid" layout={GridLayout} layoutOptions={gridLayoutOptions}>
      <GridList
        aria-label={t('library.books.label')}
        className="book-grid"
        layout="grid"
        selectionMode="multiple"
        selectionBehavior="replace"
        disallowEmptySelection
        selectedKeys={selection}
        onSelectionChange={onSelect}
        onAction={onOpenBook}
      >
        <Collection items={rows} dependencies={collectionDeps}>
          {(book) => (
            <GridListItem id={book.documentId} textValue={book.title} className="book-card" data-document={book.documentId}>
              <Cover book={book} version={book.blake3 !== null ? (versions.get(book.blake3) ?? 0) : 0} />
              <div className="book-meta">
                <span className="book-title" title={book.title}>
                  {book.title}
                </span>
                <span className="book-creators">{book.creators ?? formatName(book.format)}</span>
              </div>
              <Progress value={book.progress} />
            </GridListItem>
          )}
        </Collection>
        <GridListLoadMoreItem onLoadMore={onLoadMore} isLoading={loading}>
          <span className="loading-more">{t('common.loading')}</span>
        </GridListLoadMoreItem>
      </GridList>
    </Virtualizer>
  ) : (
    <Virtualizer key="table" layout={TableLayout} layoutOptions={TABLE_LAYOUT_OPTIONS}>
      <Table
        aria-label={t('library.books.label')}
        className="book-table"
        selectionMode="multiple"
        selectionBehavior="replace"
        disallowEmptySelection
        selectedKeys={selection}
        onSelectionChange={onSelect}
        onRowAction={onOpenBook}
      >
        <TableHeader>
          <Column isRowHeader id="title" width="2fr">
            {t('library.column.title')}
          </Column>
          <Column id="creators" width="1.2fr">
            {t('library.column.creators')}
          </Column>
          <Column id="format" width={96}>
            {t('library.column.format')}
          </Column>
          <Column id="progress" width={90}>
            {t('library.column.progress')}
          </Column>
          <Column id="path" width="2fr">
            {t('library.column.path')}
          </Column>
        </TableHeader>
        <TableBody>
          <Collection items={rows}>
            {(book) => (
              <Row id={book.documentId} className="book-row" data-document={book.documentId}>
                <Cell>{book.title}</Cell>
                <Cell>{book.creators ?? ''}</Cell>
                <Cell>{formatName(book.format)}</Cell>
                <Cell>{book.progress !== null ? `${Math.round(book.progress * 100)}%` : ''}</Cell>
                <Cell>
                  <span className="path" title={book.path}>
                    {book.path}
                  </span>
                </Cell>
              </Row>
            )}
          </Collection>
          <TableLoadMoreItem onLoadMore={onLoadMore} isLoading={loading}>
            <span className="loading-more">{t('common.loading')}</span>
          </TableLoadMoreItem>
        </TableBody>
      </Table>
    </Virtualizer>
  );
});

function Welcome({
  info,
  onChanged,
  onPreferences,
  onOpenStandaloneFile,
}: {
  info: LibraryInfo | null;
  onChanged(): void;
  onPreferences?(): void;
  onOpenStandaloneFile?(): void;
}): React.JSX.Element {
  const t = useT();
  const [error, setError] = useState<string | null>(info?.error ?? null);
  const chooseFolders = (): void => {
    setError(null);
    api
      .chooseRoot()
      .then((result) => {
        if (result !== null) {
          if (result.added.length > 0) {
            onChanged();
          }
          const problem = formatAddRootsNotice(result);
          if (problem !== null) {
            setError(problem);
          }
        }
      })
      .catch((reason: unknown) => setError(reasonOf(reason)));
  };
  const openExisting = (): void => {
    setError(null);
    api
      .chooseExisting()
      .then(onChanged)
      .catch((reason: unknown) => setError(reasonOf(reason)));
  };
  return (
    <div className="welcome">
      <h1>Musaeum</h1>
      <p>{t('library.welcome.text')}</p>
      <div className="welcome-actions">
        <Button className="button primary" onPress={chooseFolders}>
          {t('library.welcome.choose')}
        </Button>
        <Button className="button" onPress={openExisting}>
          {t('library.welcome.existing')}
        </Button>
        {onOpenStandaloneFile !== undefined ? (
          <Button
            id="welcome-open-file"
            className="button"
            onPress={onOpenStandaloneFile}
            aria-keyshortcuts="Control+O"
          >
            {t('library.welcome.openFile')}
          </Button>
        ) : null}
        <Button id="open-preferences" className="button" onPress={onPreferences} aria-keyshortcuts="Control+Comma">
          {t('prefs.open')}
        </Button>
      </div>
      {error !== null ? <p className="error">{error}</p> : null}
    </div>
  );
}

/** A book chosen: kept by itself, since a choice of all the books holds many not read yet. */
interface Chosen {
  documentId: number;
  workId: number;
  /** The row, when it was read; a book chosen with Ctrl+A further down has none yet. */
  row: BookRow | null;
}

export type SearchIn = 'titles' | 'text';

type DetailsModalTarget =
  | { readonly kind: 'selection'; readonly restoreFocusTo: HTMLElement | null }
  | { readonly kind: 'book'; readonly book: BookRow; readonly restoreFocusTo: HTMLElement | null };

/** What the library keeps while a book is open, so it comes back as it was left. */
export interface LibraryMemory {
  typed: string;
  searchIn: SearchIn;
  filter: Filter;
  view: 'grid' | 'table';
}

export const FRESH_LIBRARY: LibraryMemory = { typed: '', searchIn: 'titles', filter: { kind: 'all' }, view: 'grid' };

export type LibraryMenuAction = 'add-folder' | 'manage-folders' | 'calibre' | 'export-jsonld' | 'import-jsonld' | 'fields';

export interface LibraryViewProps {
  /** Whether the Library (`'home'`) tab is currently visible and interactive. */
  active?: boolean;
  info: LibraryInfo | null;
  folders: FolderEntry[];
  generation: number;
  onChanged(): void;
  /** Opens a book, where its reading stopped or at a match found in its text. */
  onOpen(book: BookRow, target?: ReaderTarget): void;
  /** Where the library was left, read when it shows and written as it changes. */
  memory?: React.MutableRefObject<LibraryMemory>;
  /** For tests: the books shown, as they are listed. */
  onRows?(rows: BookRow[], total: number, shown: Shown): void;
  /** For tests: the books chosen. */
  onSelection?(books: SelectedBook[]): void;
  /** For tests: a Calibre library to bring in, without the system's folder dialog. */
  calibreRequest?: { folder: string; at: number } | null;
  /** Opens the Preferences. */
  onPreferences?(): void;
  /** Opens a standalone book file via the native OS file picker (`Ctrl+O`). */
  onOpenStandaloneFile?(): void;
  /** Exposes library menu actions to the unified top-left gear menu in `TitleBar`. */
  actionsRef?: React.MutableRefObject<((action: LibraryMenuAction) => void) | null>;
  /** Exposes opening the centered `Details` modal for an arbitrary book (e.g. from `TitleBar` or `ReaderView`). */
  openBookDetailsRef?: React.MutableRefObject<((book: BookRow, restoreFocusTo?: HTMLElement | null) => void) | null>;
  /** Reports whether library-wide JSON-LD export/import is currently busy. */
  onExchangeBusyChange?(busy: boolean): void;
  /** Synchronizes open book tabs when a work's title is edited in the Inspector. */
  onWorkSaved?(workId: number, title: string): void;
  /** Closes open book tabs belonging to an unfollowed root folder tree. */
  onRootRemoved?(removedFolderIds: ReadonlySet<number>): void;
  /** Synchronizes open book tabs when duplicate works are merged. */
  onWorksMerged?(keepWorkId: number, mergedWorkIds: readonly number[]): void;
  /** Synchronizes open book tabs when a duplicate suggestion is accepted. */
  onSuggestionAccepted?(keepWorkId: number, candidateWorkId: number, candidateDocumentId: number): void;
  /** Document IDs currently open in the tab strip (distinguishes "Open" vs "Go to open tab"). */
  openDocumentIds?: ReadonlySet<number>;
  /** Opens multiple selected books in tabs (with confirmation when above threshold). */
  onOpenMany?(books: BookRow[]): void;
  /** Copies book files to the OS clipboard as `CF_HDROP` and shows discrete toast feedback. */
  onCopyFiles?(documentIds: number[]): void;
  /** Reveals a book file pre-selected in Windows File Explorer. */
  onRevealFile?(documentId: number): void;
  /** Displays a discrete polite toast notification without shifting layout or stealing focus. */
  onToast?(message: string, failed?: boolean): void;
}

export function LibraryView({
  active = true,
  info,
  folders,
  generation,
  onChanged,
  onOpen,
  memory,
  onRows,
  onSelection,
  calibreRequest = null,
  onPreferences,
  onOpenStandaloneFile,
  actionsRef,
  openBookDetailsRef,
  onExchangeBusyChange,
  onWorkSaved,
  onRootRemoved,
  onWorksMerged,
  onSuggestionAccepted,
  openDocumentIds,
  onOpenMany,
  onCopyFiles,
  onRevealFile,
  onToast,
}: LibraryViewProps): React.JSX.Element {
  const t = useT();
  const locale = useLocale();
  const { openContextMenu } = useContextMenu();
  const prefs = usePreferences();
  const prefWidth = clampSidebarWidth(prefs?.preferences.sidebarWidth);
  const prefCollapsed = prefs?.preferences.sidebarCollapsed ?? false;
  const showEmptySections = prefs?.preferences.showEmptySidebarSections ?? false;
  const showSidebarCounts = prefs?.preferences.showSidebarCounts ?? false;
  const prefCoverWidth = clampCoverWidth(prefs?.preferences.coverWidth ?? COVER_DEFAULT_WIDTH);
  const [sidebarWidth, setSidebarWidth] = useState(prefWidth);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(prefCollapsed);
  const [coverWidth, setCoverWidth] = useState(prefCoverWidth);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [detailsModal, setDetailsModal] = useState<DetailsModalTarget | null>(null);

  const zoomSaveTimerRef = useRef<number | null>(null);
  const reflowTimerRef = useRef<number | null>(null);
  const prevReflowRef = useRef<{ collapsed: boolean; coverWidth: number } | null>(null);

  const bodyRef = useRef<HTMLDivElement>(null);
  const resizerRef = useRef<HTMLDivElement>(null);
  const sidebarScrollRef = useRef<HTMLElement>(null);
  const toggleButtonRef = useRef<HTMLButtonElement>(null);

  const currentWidthRef = useRef(prefWidth);
  const targetWidthRef = useRef(prefWidth);
  const resizeRafRef = useRef<number | null>(null);
  const resizeLastTimeRef = useRef(0);
  const isDraggingRef = useRef(false);
  const persistPendingRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const remembered = memory?.current ?? FRESH_LIBRARY;
  const [typed, setTyped] = useState(remembered.typed);
  const [query, setQuery] = useState(remembered.typed);
  const [searchIn, setSearchIn] = useState<SearchIn>(remembered.searchIn);
  const [filter, setFilter] = useState<Filter>(remembered.filter);
  const [view, setView] = useState<'grid' | 'table'>(remembered.view);
  // Raised by every change made here, so the books and the side are read again.
  const [version, setVersion] = useState(0);
  const inText = searchIn === 'text' && query !== '';
  // Searching the text, the listing behind is the side's books, not the titles that match.
  const books = useBooks(inText ? '' : query, filter, generation + version);
  const { taxonomy, refresh: refreshTaxonomy } = useTaxonomy(generation);
  const versions = useCoverVersions();
  // The chosen books are kept by themselves, not looked up in the rows: a list read again after a
  // save brings back only its first page, and the books being edited may be further down.
  const [chosen, setChosen] = useState<ReadonlyMap<number, Chosen>>(() => new Map());
  const [notice, setNotice] = useState<string | null>(null);
  const [merging, setMerging] = useState<number[] | null>(null);
  const [calibre, setCalibre] = useState<{ folder: string | null } | null>(null);
  const [waiting, setWaiting] = useState(0);
  const byId = useMemo(() => new Map(books.rows.map((row) => [row.documentId, row])), [books.rows]);
  // A choice of all the books answers after the host listed them; a click since then wins.
  const allAsked = useRef(0);
  // The selection as React Aria last gave it: it also knows where a Shift+click extends from (its
  // anchor), which a set made again from the chosen books would forget.
  const given = useRef<Set<Key> | null>(null);
  const changed = useCallback(() => {
    refreshTaxonomy();
    setVersion((value) => value + 1);
  }, [refreshTaxonomy]);
  // The whole library's annotations, out and in, from the unified top-left menu.
  const everything = useExchange({ kind: 'library' }, () => changed(), 'library');
  useEffect(() => {
    if (everything.report !== null) {
      setNotice(everything.report.text);
    }
  }, [everything.report]);
  const exchangeBusy = everything.busy !== null;
  useEffect(() => {
    onExchangeBusyChange?.(exchangeBusy);
  }, [exchangeBusy, onExchangeBusyChange]);

  const applyWidthDom = useCallback((width: number) => {
    bodyRef.current?.style.setProperty('--sidebar-width', `${width}px`);
    resizerRef.current?.setAttribute('aria-valuenow', String(Math.round(width)));
  }, []);

  const cancelResizeRaf = useCallback(() => {
    if (resizeRafRef.current !== null) {
      cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
    }
    resizeLastTimeRef.current = 0;
  }, []);

  const finishWidthSettled = useCallback(() => {
    const finalWidth = clampSidebarWidth(targetWidthRef.current);
    currentWidthRef.current = finalWidth;
    targetWidthRef.current = finalWidth;
    applyWidthDom(finalWidth);
    bodyRef.current?.classList.remove('is-resizing');
    cancelResizeRaf();
    setSidebarWidth(finalWidth);
    if (persistPendingRef.current) {
      persistPendingRef.current = false;
      void updatePreferences({ sidebarWidth: finalWidth }).catch(() => { });
    }
  }, [applyWidthDom, cancelResizeRaf]);

  const stepResizeRaf = useCallback(
    (now: number) => {
      resizeRafRef.current = null;
      const dt = resizeLastTimeRef.current === 0 ? 1 / 60 : (now - resizeLastTimeRef.current) / 1000;
      resizeLastTimeRef.current = now;

      const target = targetWidthRef.current;
      const next = expDamp(currentWidthRef.current, target, dt, RESIZE_DAMPING_K, RESIZE_SETTLE_EPSILON);
      currentWidthRef.current = next;
      applyWidthDom(next);

      if (Math.abs(target - next) >= RESIZE_SETTLE_EPSILON) {
        resizeRafRef.current = requestAnimationFrame(stepResizeRaf);
      } else if (!isDraggingRef.current) {
        finishWidthSettled();
      } else {
        resizeLastTimeRef.current = 0;
      }
    },
    [applyWidthDom, finishWidthSettled],
  );

  const animateWidthTo = useCallback(
    (target: number, persist: boolean) => {
      const clamped = clampSidebarWidth(target);
      targetWidthRef.current = clamped;
      persistPendingRef.current ||= persist;

      if (isMotionReduced()) {
        cancelResizeRaf();
        currentWidthRef.current = clamped;
        applyWidthDom(clamped);
        if (!isDraggingRef.current) {
          bodyRef.current?.classList.remove('is-resizing');
          setSidebarWidth(clamped);
          if (persistPendingRef.current) {
            persistPendingRef.current = false;
            void updatePreferences({ sidebarWidth: clamped }).catch(() => { });
          }
        }
        return;
      }

      bodyRef.current?.classList.add('is-resizing');
      if (Math.abs(clamped - currentWidthRef.current) < RESIZE_SETTLE_EPSILON) {
        if (!isDraggingRef.current) {
          finishWidthSettled();
        }
        return;
      }

      if (resizeRafRef.current === null) {
        resizeLastTimeRef.current = 0;
        resizeRafRef.current = requestAnimationFrame(stepResizeRaf);
      }
    },
    [applyWidthDom, cancelResizeRaf, finishWidthSettled, stepResizeRaf],
  );

  useEffect(() => {
    if (!isDraggingRef.current && resizeRafRef.current === null) {
      currentWidthRef.current = prefWidth;
      targetWidthRef.current = prefWidth;
      setSidebarWidth(prefWidth);
      applyWidthDom(prefWidth);
    }
  }, [prefWidth, applyWidthDom]);

  useEffect(() => {
    setSidebarCollapsed(prefCollapsed);
  }, [prefCollapsed]);

  useEffect(() => {
    if (zoomSaveTimerRef.current === null) {
      setCoverWidth(prefCoverWidth);
    }
  }, [prefCoverWidth]);

  useEffect(
    () => () => {
      if (zoomSaveTimerRef.current !== null) {
        window.clearTimeout(zoomSaveTimerRef.current);
        zoomSaveTimerRef.current = null;
      }
      if (reflowTimerRef.current !== null) {
        window.clearTimeout(reflowTimerRef.current);
        reflowTimerRef.current = null;
      }
    },
    [],
  );

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      cancelResizeRaf();
    },
    [cancelResizeRaf],
  );

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((current) => {
      const next = !current;
      if (next && document.activeElement?.closest('.sidebar-shell') != null) {
        toggleButtonRef.current?.focus();
      }
      void updatePreferences({ sidebarCollapsed: next }).catch(() => { });
      return next;
    });
  }, []);

  useEffect(() => {
    if (!active) {
      const focused = document.activeElement as HTMLElement | null;
      if (focused !== null && bodyRef.current?.closest('.library')?.contains(focused)) {
        focused.blur?.();
      }
      return;
    }
    if (info?.open !== true) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || document.querySelector('.modal-overlay') !== null) {
        return;
      }
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        event.key === 'Enter' &&
        chosenRef.current.size >= 1 &&
        filterRef.current.kind !== 'review'
      ) {
        event.preventDefault();
        event.stopPropagation();
        openSelectionDetailsRef.current();
        return;
      }
      if (event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) {
        return;
      }
      const lower = event.key.toLowerCase();
      if (lower === 'b') {
        if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) {
          return;
        }
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (
        lower === 'c' &&
        !event.metaKey &&
        chosenRef.current.size >= 1 &&
        filterRef.current.kind !== 'review' &&
        !isEditableTarget(event.target) &&
        !isEditableTarget(document.activeElement) &&
        (window.getSelection()?.toString() ?? '') === ''
      ) {
        event.preventDefault();
        onCopyFilesRef.current?.([...chosenRef.current.keys()]);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, info?.open, toggleSidebar]);

  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || sidebarCollapsed) {
        return;
      }
      event.preventDefault();
      dragCleanupRef.current?.();

      const startX = event.clientX;
      const startWidth = currentWidthRef.current;
      isDraggingRef.current = true;
      bodyRef.current?.classList.add('is-resizing');
      resizerRef.current?.classList.add('dragging');

      const onMove = (moveEvent: PointerEvent): void => {
        const next = resizeSidebarWidth(startWidth, moveEvent.clientX - startX);
        animateWidthTo(next, false);
      };

      const finish = (): void => {
        cleanup();
        isDraggingRef.current = false;
        resizerRef.current?.classList.remove('dragging');
        const changedWidth = Math.round(targetWidthRef.current) !== Math.round(startWidth);
        if (changedWidth) {
          persistPendingRef.current = true;
        }
        if (resizeRafRef.current === null) {
          finishWidthSettled();
        }
      };

      const cleanup = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        dragCleanupRef.current = null;
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    [animateWidthTo, finishWidthSettled, sidebarCollapsed],
  );

  const onResizerDoubleClick = useCallback(() => {
    if (!sidebarCollapsed) {
      animateWidthTo(SIDEBAR_DEFAULT_WIDTH, true);
    }
  }, [animateWidthTo, sidebarCollapsed]);

  const onResizerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (sidebarCollapsed) {
        return;
      }
      let next: number | null = null;
      if (event.key === 'ArrowLeft') {
        next = clampSidebarWidth(targetWidthRef.current - SIDEBAR_STEP);
      } else if (event.key === 'ArrowRight') {
        next = clampSidebarWidth(targetWidthRef.current + SIDEBAR_STEP);
      } else if (event.key === 'Home') {
        next = SIDEBAR_MIN_WIDTH;
      } else if (event.key === 'End') {
        next = SIDEBAR_MAX_WIDTH;
      }
      if (next !== null) {
        event.preventDefault();
        animateWidthTo(next, true);
      }
    },
    [animateWidthTo, sidebarCollapsed],
  );

  const addFolders = useCallback(async () => {
    try {
      const result = await api.chooseRoot();
      if (result === null) {
        return;
      }
      if (result.added.length > 0) {
        onChanged();
      }
      const message = formatAddRootsNotice(result);
      if (message !== null) {
        setNotice(message);
      }
    } catch (reason: unknown) {
      setNotice(reasonOf(reason));
    }
  }, [onChanged]);

  const removeRoot = useCallback(
    async (id: number) => {
      const removedFolderIds = new Set(folders.filter((entry) => entry.rootId === id).map((entry) => entry.id));
      await api.removeRoot(id);
      if (filter.kind === 'folder') {
        const activeFolder = folders.find((entry) => entry.id === filter.id);
        if (activeFolder?.rootId === id) {
          setFilter({ kind: 'all' });
        }
      }
      onRootRemoved?.(removedFolderIds);
      onChanged();
      changed();
    },
    [changed, filter, folders, onChanged, onRootRemoved],
  );

  useEffect(() => {
    if (memory !== undefined) {
      memory.current = { typed, searchIn, filter, view };
    }
  }, [memory, typed, searchIn, filter, view]);

  // Gone to another filter or search, only the chosen books listed there stay chosen, so the
  // others do not come back by themselves on returning. The same list read again keeps them all.
  const shownKey = JSON.stringify([books.shown.text, books.shown.filter]);
  const lastShown = useRef(shownKey);
  useEffect(() => {
    if (lastShown.current === shownKey) {
      return;
    }
    lastShown.current = shownKey;
    allAsked.current++;
    setChosen((current) => {
      if (current.size === 0) {
        return current;
      }
      const listed = new Set(books.rows.map((row) => row.documentId));
      const kept = [...current.values()].filter((book) => listed.has(book.documentId));
      return kept.length === current.size ? current : new Map(kept.map((book) => [book.documentId, book]));
    });
  }, [shownKey, books.rows]);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(typed), SEARCH_AFTER_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  useEffect(() => onRows?.(books.rows, books.total, books.shown), [books.rows, books.total, books.shown, onRows]);
  useEffect(() => {
    if (notice === null) {
      return;
    }
    const timer = window.setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  // How much waits for review, beside its entry on the side.
  const open = info?.open === true;
  useEffect(() => {
    if (!open) {
      return;
    }
    let current = true;
    api
      .review()
      .then((review) => current && setWaiting(review.suggestions.length + review.duplicates.length))
      .catch(() => { });
    return () => {
      current = false;
    };
  }, [open, generation, version]);
  useEffect(() => {
    if (calibreRequest !== null) {
      setCalibre({ folder: calibreRequest.folder });
    }
  }, [calibreRequest]);

  // The chosen books with what was read of them last: a merge moves a book to another work.
  const current = useMemo(
    () =>
      [...chosen.values()].map((book): Chosen => {
        const row = byId.get(book.documentId);
        return row === undefined ? book : { documentId: book.documentId, workId: row.workId, row };
      }),
    [chosen, byId],
  );
  useEffect(() => onSelection?.(current.map(({ documentId, workId }) => ({ documentId, workId }))), [current, onSelection]);
  // The details beside the books: when they close with the focus in them, it goes back to the books.
  const shelf = useRef<HTMLElement>(null);
  const focusShelf = useCallback(() => {
    const root = shelf.current;
    (root?.querySelector<HTMLElement>('[aria-selected="true"]') ?? root?.querySelector<HTMLElement>('[role="grid"], [role="treegrid"]'))?.focus();
  }, []);
  useFocusReturn(active && current.length > 0 && filter.kind !== 'review', focusShelf);

  const byIdRef = useRef(byId);
  byIdRef.current = byId;
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const searchQueryRef = useRef(inText ? '' : query);
  searchQueryRef.current = inText ? '' : query;
  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;
  const onCopyFilesRef = useRef(onCopyFiles);
  onCopyFilesRef.current = onCopyFiles;

  const openSelectionDetails = useCallback((explicitRestore?: HTMLElement | null) => {
    const activeEl = document.activeElement as HTMLElement | null;
    const restoreFocusTo =
      explicitRestore ??
      (activeEl !== null && shelf.current?.contains(activeEl) ? activeEl : null);
    setDetailsModal({ kind: 'selection', restoreFocusTo });
  }, []);
  const openSelectionDetailsRef = useRef(openSelectionDetails);
  openSelectionDetailsRef.current = openSelectionDetails;

  const openExternalBookDetails = useCallback((book: BookRow, restoreFocusTo?: HTMLElement | null) => {
    setDetailsModal({
      kind: 'book',
      book,
      restoreFocusTo: restoreFocusTo ?? (document.activeElement as HTMLElement | null),
    });
  }, []);

  useEffect(() => {
    if (openBookDetailsRef === undefined) {
      return;
    }
    openBookDetailsRef.current = openExternalBookDetails;
    return () => {
      if (openBookDetailsRef.current === openExternalBookDetails) {
        openBookDetailsRef.current = null;
      }
    };
  }, [openBookDetailsRef, openExternalBookDetails]);

  const closeDetailsModal = useCallback(() => {
    setDetailsModal((prev) => {
      if (prev === null) {
        return null;
      }
      const target = prev.restoreFocusTo;
      const returnToShelf = prev.kind === 'selection';
      const restore = (): void => {
        if (target !== null && target.isConnected && target.closest('[hidden], [inert]') === null) {
          target.focus();
          return;
        }
        if (returnToShelf) {
          focusShelf();
        }
      };
      restore();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(restore);
      }
      return null;
    });
  }, [focusShelf]);

  const openBook = useCallback((key: Key) => {
    const book = byIdRef.current.get(Number(key));
    if (book !== undefined) {
      onOpenRef.current(book);
    }
  }, []);

  const select = useCallback((keys: Selection) => {
    const asked = ++allAsked.current;
    given.current = keys === 'all' ? null : keys;
    if (keys === 'all') {
      // Every book the list holds, not only those read so far: the host lists them.
      const listed = byIdRef.current;
      api
        .selectAll({ ...filterArgs(filterRef.current), text: searchQueryRef.current })
        .then((all) => {
          if (asked === allAsked.current) {
            setChosen(new Map(all.map((book) => [book.documentId, { ...book, row: listed.get(book.documentId) ?? null }])));
          }
        })
        .catch((reason: unknown) => setNotice(reasonOf(reason)));
      return;
    }
    const listed = byIdRef.current;
    setChosen((before) => {
      const next = new Map<number, Chosen>();
      for (const key of keys) {
        const id = Number(key);
        const row = listed.get(id);
        const known = before.get(id);
        if (row !== undefined) {
          next.set(id, { documentId: id, workId: row.workId, row });
        } else if (known !== undefined) {
          next.set(id, known);
        }
      }
      return next;
    });
  }, []);

  const openFolders = useCallback(() => setFoldersOpen(true), []);
  const openFields = useCallback(() => setFieldsOpen(true), []);

  const works = [...new Set(current.map((book) => book.workId))];
  // One work chosen (one book, or its formats) is edited as itself; more, all at once.
  const single = works.length === 1 ? (current.find((book) => book.row !== null)?.row ?? null) : null;
  const reviewing = filter.kind === 'review';

  useEffect(() => {
    if (detailsModal?.kind === 'selection' && (reviewing || (works.length < 2 && single === null))) {
      setDetailsModal(null);
    }
  }, [detailsModal, reviewing, single, works.length]);

  useEffect(() => {
    const host = shelf.current;
    if (host === null || info?.open !== true || reviewing || inText || view !== 'grid') {
      return;
    }
    const onWheel = (event: WheelEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) {
        return;
      }
      event.preventDefault();
      const deltaSteps = event.deltaY < 0 ? 1 : -1;
      setCoverWidth((currentWidth) => {
        const next = stepCoverWidth(currentWidth, deltaSteps);
        if (next === currentWidth) {
          return currentWidth;
        }
        if (zoomSaveTimerRef.current !== null) {
          window.clearTimeout(zoomSaveTimerRef.current);
        }
        zoomSaveTimerRef.current = window.setTimeout(() => {
          zoomSaveTimerRef.current = null;
          void updatePreferences({ coverWidth: next }).catch(() => { });
        }, 300);
        return next;
      });
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => host.removeEventListener('wheel', onWheel);
  }, [info?.open, reviewing, inText, view]);

  useEffect(() => {
    const grid = shelf.current?.querySelector<HTMLElement>('.book-grid') ?? null;
    if (info?.open !== true || reviewing || inText || view !== 'grid' || grid === null) {
      prevReflowRef.current = null;
      return;
    }
    const stopReflow = (): void => {
      grid.classList.remove('is-reflowing');
      if (reflowTimerRef.current !== null) {
        window.clearTimeout(reflowTimerRef.current);
        reflowTimerRef.current = null;
      }
    };
    grid.addEventListener('scroll', stopReflow, { passive: true });
    const prev = prevReflowRef.current;
    prevReflowRef.current = { collapsed: sidebarCollapsed, coverWidth };
    if (
      prev !== null &&
      !isMotionReduced() &&
      (prev.collapsed !== sidebarCollapsed || prev.coverWidth !== coverWidth)
    ) {
      grid.classList.add('is-reflowing');
      if (reflowTimerRef.current !== null) {
        window.clearTimeout(reflowTimerRef.current);
      }
      reflowTimerRef.current = window.setTimeout(() => {
        reflowTimerRef.current = null;
        grid.classList.remove('is-reflowing');
      }, GRID_REFLOW_MS);
    }
    return () => {
      grid.removeEventListener('scroll', stopReflow);
    };
  }, [info?.open, reviewing, inText, view, sidebarCollapsed, coverWidth]);

  const runLibraryAction = useCallback(
    (action: LibraryMenuAction): void => {
      switch (action) {
        case 'add-folder':
          void addFolders();
          break;
        case 'manage-folders':
          setFoldersOpen(true);
          break;
        case 'calibre':
          setCalibre({ folder: null });
          break;
        case 'export-jsonld':
        case 'import-jsonld':
          void everything.run(action as ExchangeAction);
          break;
        case 'fields':
          setFieldsOpen(true);
          break;
      }
    },
    [addFolders, everything],
  );

  const notifyToast = useCallback(
    (message: string, failed = false) => {
      if (onToast !== undefined) {
        onToast(message, failed);
      } else {
        setNotice(message);
      }
    },
    [onToast],
  );

  const runWorksExchange = useCallback(
    (action: ExchangeAction, targetWorkIds: number[]) => {
      if (targetWorkIds.length === 0) {
        return;
      }
      void runExchange(action, { kind: 'works', works: targetWorkIds })
        .then((done) => {
          if (done !== null) {
            setNotice(done.text);
          }
        })
        .catch((reason: unknown) => {
          const message = t('common.couldNot', { reason: reasonText(reason) });
          notifyToast(message, true);
        });
    },
    [notifyToast, t],
  );

  const buildAddToSubmenu = useCallback(
    (targetWorkIds: number[]): ContextMenuEntry | null => {
      const subItems: ContextMenuEntry[] = [];
      if (taxonomy.categories.length > 0) {
        subItems.push({
          kind: 'submenu',
          id: 'add-to-categories',
          label: t('details.categories'),
          items: taxonomy.categories.map((cat) => ({
            id: `add-cat-${cat.id}`,
            label: cat.depth > 0 ? `${'  '.repeat(cat.depth)}${cat.name}` : cat.name,
            onSelect: () => {
              void api
                .setCategoryWorks(targetWorkIds, cat.id, true)
                .then(() => {
                  changed();
                  notifyToast(t('library.menu.addedTo', { name: cat.name }));
                })
                .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
            },
          })),
        });
      }
      if (taxonomy.tags.length > 0) {
        subItems.push({
          kind: 'submenu',
          id: 'add-to-tags',
          label: t('details.tags'),
          items: taxonomy.tags.map((tag) => ({
            id: `add-tag-${tag.id}`,
            label: tag.name,
            onSelect: () => {
              void api
                .setTagWorks(targetWorkIds, tag.id, true)
                .then(() => {
                  changed();
                  notifyToast(t('library.menu.addedTo', { name: tag.name }));
                })
                .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
            },
          })),
        });
      }
      if (taxonomy.collections.length > 0) {
        subItems.push({
          kind: 'submenu',
          id: 'add-to-collections',
          label: t('details.collections'),
          items: taxonomy.collections.map((col) => ({
            id: `add-col-${col.id}`,
            label: col.name,
            onSelect: () => {
              void api
                .addToCollection(col.id, targetWorkIds, { at: 'last' })
                .then(() => {
                  changed();
                  notifyToast(t('library.menu.addedTo', { name: col.name }));
                })
                .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
            },
          })),
        });
      }
      if (subItems.length === 0) {
        return null;
      }
      return {
        kind: 'submenu',
        id: 'book-add-to',
        label: t('library.menu.addTo'),
        items: subItems,
      };
    },
    [changed, notifyToast, t, taxonomy.categories, taxonomy.collections, taxonomy.tags],
  );

  const handleShelfContextMenu = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (findEditableTarget(event.target) !== null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();

      const itemEl = (event.target as Element | null)?.closest<HTMLElement>('[data-document]') ?? null;
      if (itemEl !== null && !reviewing && !inText) {
        const clickedDocId = Number(itemEl.getAttribute('data-document'));
        const clickedRow = byId.get(clickedDocId);
        let activeEntries: Chosen[];
        if (chosen.has(clickedDocId)) {
          activeEntries = current;
        } else if (clickedRow !== undefined) {
          allAsked.current++;
          given.current = new Set<Key>([clickedDocId]);
          const singleEntry: Chosen = {
            documentId: clickedDocId,
            workId: clickedRow.workId,
            row: clickedRow,
          };
          setChosen(new Map([[clickedDocId, singleEntry]]));
          activeEntries = [singleEntry];
        } else {
          activeEntries = [];
        }

        if (activeEntries.length === 1) {
          const targetEntry = activeEntries[0];
          const book = targetEntry.row ?? clickedRow;
          if (book === undefined) {
            return;
          }
          const alreadyOpen = openDocumentIds?.has(book.documentId) === true;
          const addToItem = buildAddToSubmenu([book.workId]);
          const statuses: readonly ('unread' | 'reading' | 'read')[] = ['unread', 'reading', 'read'];

          openContextMenu({
            x: event.clientX,
            y: event.clientY,
            label: t('library.menu.bookLabel'),
            restoreFocusTo: itemEl,
            items: [
              {
                id: 'book-open',
                label: alreadyOpen ? t('library.menu.goToOpenTab') : t('library.menu.open'),
                shortcut: 'Enter',
                onSelect: () => onOpen(book),
              },
              { kind: 'separator', id: 'book-sep-meta' },
              {
                id: 'book-details',
                label: t('library.menu.details'),
                shortcut: 'Alt+Enter',
                onSelect: () => openSelectionDetails(itemEl),
              },
              {
                kind: 'submenu',
                id: 'book-status',
                label: t('details.statusGroup'),
                items: statuses.map((st) => ({
                  id: `status-${st}`,
                  label: t(`taxonomy.status.${st}`),
                  onSelect: () => {
                    void api
                      .editWork(book.workId, { status: st })
                      .then(() => changed())
                      .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
                  },
                })),
              },
              {
                kind: 'submenu',
                id: 'book-rating',
                label: t('details.rating'),
                items: [
                  ...[1, 2, 3, 4, 5].map((stars) => ({
                    id: `rating-${stars}`,
                    label: tn('details.stars', stars),
                    onSelect: () => {
                      void api
                        .editWork(book.workId, { rating: stars })
                        .then(() => changed())
                        .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
                    },
                  })),
                  { kind: 'separator' as const, id: 'rating-sep-clear' },
                  {
                    id: 'rating-clear',
                    label: t('library.menu.clearRating'),
                    onSelect: () => {
                      void api
                        .editWork(book.workId, { rating: null })
                        .then(() => changed())
                        .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
                    },
                  },
                ],
              },
              ...(addToItem !== null ? [addToItem] : []),
              { kind: 'separator', id: 'book-sep-file' },
              {
                id: 'book-copy-file',
                label: t('common.file.copy'),
                shortcut: 'Ctrl+C',
                onSelect: () => onCopyFiles?.([book.documentId]),
              },
              {
                id: 'book-copy-title',
                label: t('library.menu.copyTitle'),
                onSelect: () => {
                  void navigator.clipboard
                    .writeText(book.title)
                    .then(() => notifyToast(t('library.menu.titleCopied')))
                    .catch(() => {});
                },
              },
              {
                id: 'book-reveal',
                label: t('common.file.reveal'),
                onSelect: () => onRevealFile?.(book.documentId),
              },
              { kind: 'separator', id: 'book-sep-annot' },
              {
                kind: 'submenu',
                id: 'book-annotations',
                label: t('details.annotations'),
                items: [
                  {
                    id: 'book-annot-jsonld',
                    label: t('exchange.export'),
                    onSelect: () => runWorksExchange('export-jsonld', [book.workId]),
                  },
                  {
                    id: 'book-annot-md',
                    label: t('exchange.reportMd'),
                    onSelect: () => runWorksExchange('report-md', [book.workId]),
                  },
                  {
                    id: 'book-annot-pdf',
                    label: t('exchange.reportPdf'),
                    onSelect: () => runWorksExchange('report-pdf', [book.workId]),
                  },
                ],
              },
            ],
          });
          return;
        }

        if (activeEntries.length > 1) {
          const count = activeEntries.length;
          const docIds = activeEntries.map((entry) => entry.documentId);
          const workIds = [...new Set(activeEntries.map((entry) => entry.workId))];
          const openableRows = activeEntries
            .map((entry) => entry.row ?? byId.get(entry.documentId))
            .filter((row): row is BookRow => row !== undefined);
          const addToItem = buildAddToSubmenu(workIds);
          const statuses: readonly ('unread' | 'reading' | 'read')[] = ['unread', 'reading', 'read'];

          openContextMenu({
            x: event.clientX,
            y: event.clientY,
            label: t('library.menu.selectionLabel'),
            restoreFocusTo: itemEl,
            items: [
              {
                id: 'multi-open',
                label: tn('library.menu.openMany', count),
                disabled: openableRows.length === 0,
                onSelect: () => onOpenMany?.(openableRows),
              },
              { kind: 'separator', id: 'multi-sep-meta' },
              {
                id: 'multi-details',
                label: tn('library.menu.batchDetails', count),
                shortcut: 'Alt+Enter',
                onSelect: () => openSelectionDetails(itemEl),
              },
              {
                kind: 'submenu',
                id: 'multi-status',
                label: t('details.statusGroup'),
                items: statuses.map((st) => ({
                  id: `multi-status-${st}`,
                  label: t(`taxonomy.status.${st}`),
                  onSelect: () => {
                    void api
                      .editWorks(workIds, { status: st })
                      .then(() => changed())
                      .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
                  },
                })),
              },
              {
                kind: 'submenu',
                id: 'multi-rating',
                label: t('details.rating'),
                items: [
                  ...[1, 2, 3, 4, 5].map((stars) => ({
                    id: `multi-rating-${stars}`,
                    label: tn('details.stars', stars),
                    onSelect: () => {
                      void api
                        .editWorks(workIds, { rating: stars })
                        .then(() => changed())
                        .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
                    },
                  })),
                  { kind: 'separator' as const, id: 'multi-rating-sep-clear' },
                  {
                    id: 'multi-rating-clear',
                    label: t('library.menu.clearRating'),
                    onSelect: () => {
                      void api
                        .editWorks(workIds, { rating: null })
                        .then(() => changed())
                        .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
                    },
                  },
                ],
              },
              ...(addToItem !== null ? [addToItem] : []),
              { kind: 'separator', id: 'multi-sep-file' },
              {
                id: 'multi-copy-files',
                label: tn('common.file.copyMany', count),
                shortcut: 'Ctrl+C',
                onSelect: () => onCopyFiles?.(docIds),
              },
              {
                kind: 'submenu',
                id: 'multi-annotations',
                label: t('details.annotations'),
                items: [
                  {
                    id: 'multi-annot-jsonld',
                    label: tn('library.menu.exportManyJsonLd', count),
                    onSelect: () => runWorksExchange('export-jsonld', workIds),
                  },
                  {
                    id: 'multi-annot-md',
                    label: t('library.menu.combinedReportMd'),
                    onSelect: () => runWorksExchange('report-md', workIds),
                  },
                  {
                    id: 'multi-annot-pdf',
                    label: t('library.menu.combinedReportPdf'),
                    onSelect: () => runWorksExchange('report-pdf', workIds),
                  },
                ],
              },
              { kind: 'separator', id: 'multi-sep-clear' },
              {
                id: 'multi-clear',
                label: t('library.menu.clearSelection'),
                shortcut: 'Esc',
                onSelect: () => {
                  allAsked.current++;
                  setChosen(new Map());
                },
              },
            ],
          });
          return;
        }
      }

      // Empty shelf surface context menu
      openContextMenu({
        x: event.clientX,
        y: event.clientY,
        label: t('library.menu.surfaceLabel'),
        restoreFocusTo: shelf.current,
        items: [
          {
            id: 'shelf-add-folders',
            label: t('library.addFolder'),
            onSelect: () => void addFolders(),
          },
          {
            kind: 'submenu',
            id: 'shelf-view',
            label: t('library.view.label'),
            items: [
              {
                id: 'shelf-view-grid',
                label: t('library.view.grid'),
                checked: view === 'grid',
                onSelect: () => setView('grid'),
              },
              {
                id: 'shelf-view-table',
                label: t('library.view.table'),
                checked: view === 'table',
                onSelect: () => setView('table'),
              },
            ],
          },
          {
            id: 'shelf-toggle-sidebar',
            label: sidebarCollapsed ? t('sidebar.show') : t('sidebar.hide'),
            shortcut: 'Ctrl+B',
            onSelect: () => toggleSidebar(),
          },
          {
            id: 'shelf-select-all',
            label: t('library.menu.selectAll'),
            shortcut: 'Ctrl+A',
            disabled: reviewing || inText || books.total === 0,
            onSelect: () => select('all'),
          },
          {
            id: 'shelf-reconcile',
            label: t('library.menu.reconcile'),
            onSelect: () => {
              void api
                .reconcileLibrary()
                .then(() => {
                  notifyToast(t('library.menu.reconciling'));
                  onChanged();
                })
                .catch((reason: unknown) => notifyToast(reasonOf(reason), true));
            },
          },
          ...(onOpenStandaloneFile !== undefined
            ? [
                {
                  id: 'shelf-open-file',
                  label: t('library.openFile'),
                  shortcut: 'Ctrl+O',
                  onSelect: () => onOpenStandaloneFile(),
                },
              ]
            : []),
          { kind: 'separator', id: 'shelf-sep-prefs' },
          {
            id: 'shelf-preferences',
            label: t('prefs.open'),
            shortcut: 'Ctrl+,',
            onSelect: () => onPreferences?.(),
          },
        ],
      });
    },
    [
      addFolders,
      books.total,
      buildAddToSubmenu,
      byId,
      changed,
      chosen,
      current,
      inText,
      notifyToast,
      onChanged,
      onCopyFiles,
      onOpen,
      onOpenMany,
      onOpenStandaloneFile,
      onPreferences,
      onRevealFile,
      openContextMenu,
      openDocumentIds,
      openSelectionDetails,
      reviewing,
      runWorksExchange,
      select,
      sidebarCollapsed,
      t,
      toggleSidebar,
      view,
    ],
  );

  useEffect(() => {
    if (actionsRef === undefined) {
      return;
    }
    actionsRef.current = runLibraryAction;
    return () => {
      if (actionsRef.current === runLibraryAction) {
        actionsRef.current = null;
      }
    };
  }, [actionsRef, runLibraryAction]);

  if (info === null) {
    return <div className="loading">{t('library.loading')}</div>;
  }
  if (!info.open) {
    return (
      <Welcome
        info={info}
        onChanged={onChanged}
        onPreferences={onPreferences}
        onOpenStandaloneFile={onOpenStandaloneFile}
      />
    );
  }

  const last = given.current;
  const selection: Selection = last !== null && last.size === chosen.size && [...last].every((key) => chosen.has(Number(key))) ? last : new Set<Key>(chosen.keys());
  const forget = (): void => {
    allAsked.current++;
    given.current = null;
    setChosen(new Map());
  };
  // Escape on the shelf (when no modal or context menu is open) clears selection while keeping focus on the shelf.
  const putAway = (event: React.KeyboardEvent): void => {
    if (
      event.key === 'Escape' &&
      chosen.size > 0 &&
      detailsModal === null &&
      document.querySelector('.modal-overlay, .context-menu') === null
    ) {
      event.preventDefault();
      forget();
      if (focusIsLost() || !shelf.current?.contains(document.activeElement)) {
        focusShelf();
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (focusIsLost() || !shelf.current?.contains(document.activeElement)) {
            focusShelf();
          }
        });
      }
    }
  };
  const filtered = query !== '' || filter.kind !== 'all';
  // In a collection, the books just before and after the chosen one, for moving it there.
  let place: CollectionPlace | null = null;
  if (single !== null && chosen.size === 1 && filter.kind === 'collection' && query === '') {
    const at = books.rows.findIndex((row) => row.documentId === single.documentId);
    const collection = taxonomy.collections.find((candidate) => candidate.id === filter.id);
    if (at >= 0 && collection !== undefined) {
      place = {
        collection: collection.id,
        name: collection.name,
        before: books.rows[at - 1]?.workId ?? null,
        after: books.rows[at + 1]?.workId ?? null,
      };
    }
  }
  const detailsDialog =
    detailsModal === null ? null : detailsModal.kind === 'book' ? (
      <Inspector
        key={`ext-${detailsModal.book.workId}`}
        book={detailsModal.book}
        taxonomy={taxonomy}
        place={null}
        onSaved={(saved) => {
          changed();
          if (saved !== undefined) {
            onWorkSaved?.(saved.id, saved.title);
            setDetailsModal((prev) =>
              prev?.kind === 'book' && prev.book.workId === saved.id
                ? { ...prev, book: { ...prev.book, title: saved.title } }
                : prev,
            );
          }
        }}
        onClose={closeDetailsModal}
      />
    ) : reviewing ? null : works.length >= 2 ? (
      <BatchPanel
        works={works}
        books={current.length}
        taxonomy={taxonomy}
        onSaved={changed}
        onClose={closeDetailsModal}
        onMerge={(toMerge) => {
          setDetailsModal(null);
          setMerging(toMerge);
        }}
      />
    ) : single !== null ? (
      <Inspector
        key={single.workId}
        book={single}
        taxonomy={taxonomy}
        place={place}
        onSaved={(saved) => {
          changed();
          if (saved !== undefined) {
            onWorkSaved?.(saved.id, saved.title);
          }
        }}
        onClose={closeDetailsModal}
      />
    ) : null;
  const merged = (keep: number): void => {
    const mergedIds = merging ?? [];
    setMerging(null);
    // The merged books are one work now: it is what stays chosen, to see it whole.
    const kept = current.find((book) => book.workId === keep) ?? current[0];
    allAsked.current++;
    setChosen(kept === undefined ? new Map() : new Map([[kept.documentId, { ...kept, workId: keep }]]));
    setNotice(t('library.merged'));
    onWorksMerged?.(keep, mergedIds);
    changed();
  };
  const status = [
    ...(chosen.size > 1 ? [t('library.chosen', { count: chosen.size })] : []),
    books.total === info.books || filtered ? tn('library.books', books.total) : t('library.booksOf', { shown: books.total, total: info.books }),
    ...(info.indexing ? [t('library.indexing')] : []),
    ...(everything.busy !== null ? [t('library.exchanging')] : []),
  ].join(' · ');

  const bodyClasses = ['library-body'];
  if (sidebarCollapsed) {
    bodyClasses.push('sidebar-collapsed');
  }
  const shelfWatchKey = reviewing ? 'review' : inText ? 'text' : view;

  return (
    <div className="library">
      <header className="toolbar">
        <h1 className="sr-only">{t('library.title')}</h1>
        <Button
          ref={toggleButtonRef}
          id="toggle-sidebar"
          className="button icon-button"
          aria-label={sidebarCollapsed ? t('sidebar.show') : t('sidebar.hide')}
          aria-pressed={!sidebarCollapsed}
          aria-keyshortcuts="Control+B"
          onPress={toggleSidebar}
        >
          <span className="icon-box" title={sidebarCollapsed ? t('sidebar.show') : t('sidebar.hide')}>
            <svg className="icon" viewBox="0 0 16 16" width={16} height={16} fill="none" stroke="currentColor" aria-hidden="true">
              <rect x={2} y={2.5} width={12} height={11} rx={1.5} />
              <line x1={6} y1={2.5} x2={6} y2={13.5} />
            </svg>
          </span>
        </Button>
        <SearchField className="search" aria-label={t('library.search.label')} value={typed} onChange={setTyped} onSubmit={setQuery}>
          <Input placeholder={searchIn === 'text' ? t('library.search.text') : t('library.search.titles')} />
          <Button className="search-clear" aria-label={t('library.search.clear')}>
            ×
          </Button>
        </SearchField>
        {typed !== '' || searchIn === 'text' ? (
          <ToggleButtonGroup
            className="segmented"
            aria-label={t('library.search.in')}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[searchIn]}
            onSelectionChange={(keys) => setSearchIn([...keys][0] as SearchIn)}
          >
            <ToggleButton id="titles" className="segment">
              {t('library.search.inTitles')}
            </ToggleButton>
            <ToggleButton id="text" className="segment">
              {t('library.search.inText')}
            </ToggleButton>
          </ToggleButtonGroup>
        ) : null}
        <div className="toolbar-end">
          <span className="toolbar-status" aria-live="polite" aria-busy={info.indexing || everything.busy !== null}>
            {status}
          </span>
          <ToggleButtonGroup
            className="segmented icon-segmented"
            aria-label={t('library.view.label')}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[view]}
            onSelectionChange={(keys) => setView([...keys][0] as 'grid' | 'table')}
          >
            <ToggleButton id="grid" className="segment icon-segment" aria-label={t('library.view.grid')}>
              <span className="icon-box" title={t('library.view.grid')}>
                <svg className="icon" viewBox="0 0 16 16" width={15} height={15} fill="none" stroke="currentColor" aria-hidden="true">
                  <rect x={2.5} y={2.5} width={4.5} height={4.5} rx={0.75} />
                  <rect x={9} y={2.5} width={4.5} height={4.5} rx={0.75} />
                  <rect x={2.5} y={9} width={4.5} height={4.5} rx={0.75} />
                  <rect x={9} y={9} width={4.5} height={4.5} rx={0.75} />
                </svg>
              </span>
            </ToggleButton>
            <ToggleButton id="table" className="segment icon-segment" aria-label={t('library.view.table')}>
              <span className="icon-box" title={t('library.view.table')}>
                <svg className="icon" viewBox="0 0 16 16" width={15} height={15} fill="none" stroke="currentColor" aria-hidden="true">
                  <line x1={3} y1={4} x2={13} y2={4} />
                  <line x1={3} y1={8} x2={13} y2={8} />
                  <line x1={3} y1={12} x2={13} y2={12} />
                </svg>
              </span>
            </ToggleButton>
          </ToggleButtonGroup>
        </div>
      </header>
      {notice !== null ? (
        <p className="library-notice" role="alert">
          {notice}
        </p>
      ) : null}
      <div ref={bodyRef} className={bodyClasses.join(' ')} style={{ '--sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}>
        <SidebarShell
          collapsed={sidebarCollapsed}
          width={sidebarWidth}
          resizeLabel={t('sidebar.resize')}
          scrollRef={sidebarScrollRef}
          resizerRef={resizerRef}
          onPointerDown={startResize}
          onDoubleClick={onResizerDoubleClick}
          onKeyDown={onResizerKeyDown}
        >
          <Sidebar
            info={info}
            folders={folders}
            taxonomy={taxonomy}
            filter={filter}
            showEmptySections={showEmptySections}
            showCounts={showSidebarCounts}
            onFilter={setFilter}
            onChanged={changed}
            notice={setNotice}
            waiting={waiting}
            onManageFolders={openFolders}
            onOpenFields={openFields}
            scrollRef={sidebarScrollRef}
          />
        </SidebarShell>
        {/* Caught on the way down: the items of a grid stop some keys before they reach the shelf. */}
        <main ref={shelf} className="shelf" onKeyDownCapture={putAway} onContextMenu={handleShelfContextMenu}>
          {reviewing ? (
            <ReviewView
              generation={generation + version}
              onChanged={changed}
              onWorksMerged={onWorksMerged}
              onSuggestionAccepted={onSuggestionAccepted}
            />
          ) : inText ? (
            <TextResults query={query} filter={filterArgs(filter)} generation={generation + version} onOpenAt={(row, target) => onOpen(row, target)} />
          ) : books.rows.length === 0 && !books.loading ? (
            <p className="empty">
              {books.error !== null
                ? t('library.smartFailed', { reason: books.error.replace(/^Error:\s*/, '') })
                : query !== ''
                  ? t('library.nothingFound', { query })
                  : info.indexing
                    ? t('library.readingFolder')
                    : t('library.empty')}
            </p>
          ) : (
            <BookShelf
              rows={books.rows}
              loading={books.loading}
              view={view}
              coverWidth={coverWidth}
              selection={selection}
              versions={versions}
              locale={locale}
              onSelect={select}
              onOpenBook={openBook}
              onLoadMore={books.loadMore}
            />
          )}
          <OverlayScrollbar hostRef={shelf} target=".book-grid, .book-table, .review, .text-results" watchKey={shelfWatchKey} />
        </main>
      </div>
      {detailsDialog}
      {merging !== null ? <MergeDialog works={merging} onClose={() => setMerging(null)} onMerged={merged} /> : null}
      {fieldsOpen ? <FieldsDialog fields={taxonomy.fields} onClose={() => setFieldsOpen(false)} onChanged={changed} /> : null}
      {foldersOpen ? <FoldersDialog roots={info.roots} onClose={() => setFoldersOpen(false)} onAddFolders={addFolders} onRemoveRoot={removeRoot} /> : null}
      {calibre !== null ? (
        <CalibreDialog
          folder={calibre.folder}
          onClose={() => setCalibre(null)}
          onImported={(report) => {
            setNotice(t('library.calibreDone', { imported: report.imported, books: report.books }));
            changed();
            onChanged();
          }}
        />
      ) : null}
    </div>
  );
}
