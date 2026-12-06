/**
 * What the reader sees of annotations: the bar that comes up over a selection or a mark, the note
 * editor, and the inspector, which lists the book's annotations by where they are, filters and
 * searches them, and takes the reader to one.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Dialog,
  Heading,
  Input,
  Modal,
  ModalOverlay,
  SearchField,
  Switch,
  TextArea,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
} from 'react-aria-components';

import { type AnchorState, type AnnotationKind, api } from '../../api';
import { type ExchangeControls, ExchangeSection } from '../../ExchangeSection';
import { getLocale, type MessageKey, t, useT } from '../../i18n';
import { onEscape } from '../../focus';
import { ScrollFrame } from '../../OverlayScrollbar';
import { type LinkHandler, Markdown } from './markdown';
import type { Entry } from './store';

/** The palette, in the order the bar shows it. */
export const COLORS: { id: string; label: MessageKey; swatch: string }[] = [
  { id: 'yellow', label: 'annot.color.yellow', swatch: '#ffe36b' },
  { id: 'green', label: 'annot.color.green', swatch: '#a8e6a1' },
  { id: 'blue', label: 'annot.color.blue', swatch: '#99c9fc' },
  { id: 'pink', label: 'annot.color.pink', swatch: '#faadd6' },
  { id: 'purple', label: 'annot.color.purple', swatch: '#c7b5fc' },
];

const KIND_LABEL: Record<AnnotationKind, MessageKey> = {
  highlight: 'annot.kind.highlight',
  underline: 'annot.kind.underline',
  note: 'annot.kind.note',
};

const STATE_LABEL: Record<AnchorState, MessageKey | null> = {
  exact: null,
  approximate: 'annot.state.approximate',
  orphan: 'annot.state.orphan',
};

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ToolbarProps {
  rect: ScreenRect;
  /** The mark this bar is for, or null for a new selection. */
  current: { color: string; kind: AnnotationKind } | null;
  /** When true (standalone ephemeral files), offers Copy without persistent library mark actions. */
  copyOnly?: boolean;
  onColor(color: string): void;
  onUnderline(): void;
  onNote(): void;
  onCopy(): void;
  onRemove?(): void;
  onClose(): void;
}

const BAR_WIDTH = 320;
const BAR_HEIGHT = 44;

/** The bar over a selection or a mark: colors, underline, a note, copy, and remove for a mark. */
export function SelectionToolbar(props: ToolbarProps): React.JSX.Element {
  const t = useT();
  const { rect, current, copyOnly = false } = props;
  const width = copyOnly ? 56 : BAR_WIDTH;
  const above = rect.y - BAR_HEIGHT - 8;
  const top = above >= 56 ? above : rect.y + rect.height + 8;
  const left = Math.min(Math.max(8, rect.x + rect.width / 2 - width / 2), window.innerWidth - width - 8);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        props.onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props]);
  return (
    <div
      ref={bar}
      className="selection-toolbar"
      role="toolbar"
      aria-label={current === null ? t('annot.bar.new') : t('annot.bar.edit')}
      style={{ top, left }}
    >
      {!copyOnly ? (
        <>
          {COLORS.map((color) => (
            <Button
              key={color.id}
              id={`mark-color-${color.id}`}
              className={`swatch${current?.color === color.id ? ' current' : ''}`}
              aria-label={t(current === null ? 'annot.bar.highlightIn' : 'annot.bar.changeTo', { color: t(color.label).toLocaleLowerCase(getLocale()) })}
              aria-pressed={current?.color === color.id}
              style={{ background: color.swatch }}
              onPress={() => props.onColor(color.id)}
            />
          ))}
          <span className="toolbar-gap" />
          <Button
            id="mark-underline"
            className={`button tool${current?.kind === 'underline' ? ' current' : ''}`}
            aria-label={current?.kind === 'underline' ? t('annot.bar.unhighlight') : t('annot.bar.underline')}
            onPress={props.onUnderline}
          >
            <span style={{ textDecoration: 'underline' }} aria-hidden="true">
              {t('annot.bar.underlineGlyph')}
            </span>
          </Button>
          <Button id="mark-note" className="button tool" aria-label={t('annot.note')} onPress={props.onNote}>
            ✎
          </Button>
        </>
      ) : null}
      <Button id="mark-copy" className="button tool" aria-label={t('annot.bar.copy')} onPress={props.onCopy}>
        ⧉
      </Button>
      {props.onRemove !== undefined ? (
        <Button id="mark-remove" className="button tool danger" aria-label={t('annot.bar.remove')} onPress={props.onRemove}>
          ✕
        </Button>
      ) : null}
    </div>
  );
}

/** Writing a note, in Markdown, with a preview. */
export function NoteEditor({
  quote,
  note,
  onSave,
  onCancel,
  onLink,
}: {
  quote: string | null;
  note: string;
  onSave(note: string): void;
  onCancel(): void;
  onLink?: LinkHandler;
}): React.JSX.Element {
  const t = useT();
  const [text, setText] = useState(note);
  const [preview, setPreview] = useState(false);
  return (
    <ModalOverlay isOpen isDismissable onOpenChange={(open) => !open && onCancel()} className="modal-overlay">
      <Modal className="modal note-modal">
        <Dialog aria-label={t('annot.note')}>
          <Heading slot="title">{t('annot.note')}</Heading>
          {quote !== null && quote !== '' ? <blockquote className="note-quote">{quote}</blockquote> : null}
          {preview ? (
            <div className="note-preview">{text.trim() === '' ? <p className="muted">{t('annot.note.empty')}</p> : <Markdown source={text} onLink={onLink} />}</div>
          ) : (
            <TextField className="note-field" value={text} onChange={setText} autoFocus aria-label={t('annot.note.text')}>
              <TextArea id="note-text" rows={8} placeholder={t('annot.note.placeholder')} />
            </TextField>
          )}
          <div className="modal-actions">
            <Switch className="switch" isSelected={preview} onChange={setPreview}>
              <span className="switch-track" aria-hidden="true" />
              {t('annot.note.preview')}
            </Switch>
            <span className="toolbar-gap" />
            <Button className="button" onPress={onCancel}>
              {t('common.cancel')}
            </Button>
            <Button id="note-save" className="button primary" onPress={() => onSave(text)}>
              {t('annot.note.save')}
            </Button>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

/** Where an annotation is, as the inspector says it. */
function placeOf(entry: Entry): string {
  const page = entry.marks[0]?.page;
  if (page !== undefined) {
    return t('annot.page', { page: page + 1 });
  }
  const progression = entry.annotation.progression;
  return progression !== null ? `${Math.round(progression * 100)}%` : '';
}

/** What the panel offers for a PDF: its own annotations, in and out. */
export interface PdfActions {
  /** The action running, if one is. */
  busy: PdfAction | null;
  /** What the last one did. */
  report: { text: string; failed: boolean } | null;
  run(action: PdfAction): void;
}

export type PdfAction = 'export-pdf' | 'import-pdf' | 'export-xfdf' | 'import-xfdf';

const PDF_ACTIONS: { id: PdfAction; label: MessageKey; busy: MessageKey }[] = [
  { id: 'export-pdf', label: 'annot.pdf.export', busy: 'annot.pdf.export.busy' },
  { id: 'import-pdf', label: 'annot.pdf.import', busy: 'annot.pdf.import.busy' },
  { id: 'export-xfdf', label: 'annot.pdf.exportXfdf', busy: 'annot.pdf.exportXfdf.busy' },
  { id: 'import-xfdf', label: 'annot.pdf.importXfdf', busy: 'annot.pdf.importXfdf.busy' },
];

/** A color as the reader keeps it, as CSS: a palette name's swatch, or the color given. */
export function swatchOf(color: string): string {
  if (color.startsWith('#')) {
    return color;
  }
  return COLORS.find((known) => known.id === color)?.swatch ?? '#ffe36b';
}

export interface InspectorFilterState {
  query: string;
  colors: string[];
  kind: 'all' | AnnotationKind;
  orphans: boolean;
}

export interface InspectorProps {
  documentId: number;
  entries: Entry[];
  pageCount: number | null;
  onJump(entry: Entry): void;
  onEdit(entry: Entry): void;
  onRemove(entry: Entry): void;
  onClose(): void;
  /** A click on a web link in a note. */
  onLink?: LinkHandler;
  /** For a PDF: its own annotations, in and out. */
  pdf?: PdfActions;
  /** The book's annotations as JSON-LD, both ways, and its study reports. */
  exchange?: ExchangeControls;
  /** Restored search & filter state from the tab's snapshot. */
  initialState?: Partial<InspectorFilterState>;
  /** Reports search & filter changes so the tab snapshot keeps them across switches. */
  onStateChange?(state: InspectorFilterState): void;
}

/** The book's annotations, by where they are: filtered, searched, and each a way back to its place. */
export function Inspector({
  documentId,
  entries,
  onJump,
  onEdit,
  onRemove,
  onClose,
  onLink,
  pdf,
  exchange,
  initialState,
  onStateChange,
}: InspectorProps): React.JSX.Element {
  const t = useT();
  const [query, setQuery] = useState(() => initialState?.query ?? '');
  const [found, setFound] = useState<Set<string> | null>(null);
  const [colors, setColors] = useState<Set<string>>(() => new Set(initialState?.colors ?? []));
  const [kind, setKind] = useState<'all' | AnnotationKind>(() => initialState?.kind ?? 'all');
  const [orphans, setOrphans] = useState(() => initialState?.orphans ?? false);
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;

  useEffect(() => {
    onStateChangeRef.current?.({
      query,
      colors: [...colors],
      kind,
      orphans,
    });
  }, [query, colors, kind, orphans]);

  // The search is the library's, through FTS5: quotes and notes, any accent, inside words.
  useEffect(() => {
    const text = query.trim();
    if (text === '') {
      setFound(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .searchAnnotations(documentId, text)
        .then((hits) => {
          if (!cancelled) {
            setFound(new Set(hits.map((hit) => hit.annotation.uuid)));
          }
        })
        .catch(() => {
          if (!cancelled) {
            setFound(new Set());
          }
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [documentId, query, entries]);

  const shown = useMemo(
    () =>
      entries.filter(
        (entry) =>
          (found === null || found.has(entry.annotation.uuid)) &&
          (colors.size === 0 || colors.has(entry.annotation.color)) &&
          (kind === 'all' || entry.annotation.kind === kind) &&
          (!orphans || entry.annotation.anchorState === 'orphan'),
      ),
    [entries, found, colors, kind, orphans],
  );
  const orphanCount = entries.filter((entry) => entry.annotation.anchorState === 'orphan').length;

  return (
    <aside className="annotation-panel" aria-label={t('annot.panel')} onKeyDown={onEscape(onClose)}>
      <div className="panel-head">
        <Heading level={2} className="toc-heading">
          {t('annot.panel')} <span className="count">{entries.length}</span>
        </Heading>
        <Button className="button" aria-label={t('annot.panel.close')} onPress={onClose}>
          ✕
        </Button>
      </div>
      <SearchField className="search panel-search" aria-label={t('annot.search')} value={query} onChange={setQuery}>
        <Input id="annotation-search" placeholder={t('annot.search.placeholder')} />
      </SearchField>
      <div className="panel-filters">
        <ToggleButtonGroup
          aria-label={t('annot.filter.colors')}
          selectionMode="multiple"
          selectedKeys={colors}
          onSelectionChange={(keys) => setColors(new Set([...keys].map(String)))}
          className="filter-colors"
        >
          {COLORS.map((color) => (
            <ToggleButton key={color.id} id={color.id} className="swatch small" aria-label={t(color.label)} style={{ background: color.swatch }} />
          ))}
        </ToggleButtonGroup>
        <ToggleButtonGroup
          aria-label={t('annot.filter.kind')}
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={[kind]}
          onSelectionChange={(keys) => setKind([...keys][0] as 'all' | AnnotationKind)}
          className="segmented small"
        >
          <ToggleButton id="all" className="segment">
            {t('annot.filter.all')}
          </ToggleButton>
          <ToggleButton id="highlight" className="segment">
            {t('annot.filter.highlights')}
          </ToggleButton>
          <ToggleButton id="underline" className="segment">
            {t('annot.filter.underlines')}
          </ToggleButton>
          <ToggleButton id="note" className="segment">
            {t('annot.filter.notes')}
          </ToggleButton>
        </ToggleButtonGroup>
        <Switch id="filter-orphans" className="switch" isSelected={orphans} onChange={setOrphans}>
          <span className="switch-track" aria-hidden="true" />
          {t('annot.filter.orphans', { count: orphanCount })}
        </Switch>
      </div>
      {shown.length === 0 ? (
        <p className="toc-empty">
          {entries.length === 0
            ? t('annot.empty')
            : t('annot.none')}
        </p>
      ) : (
        <ScrollFrame target=".annotation-list">
          <ol className="annotation-list">
            {shown.map((entry) => {
              const { annotation } = entry;
              const stateKey = STATE_LABEL[annotation.anchorState];
              const state = stateKey === null ? null : t(stateKey);
              const swatch = swatchOf(annotation.color);
              const canJump = entry.marks.length > 0 || entry.ranges.length > 0;
              return (
                <li key={annotation.uuid} className={`annotation-item ${annotation.anchorState}`} data-annotation={annotation.uuid}>
                  <Button
                    className="annotation-jump"
                    isDisabled={!canJump}
                    aria-label={t(canJump ? 'annot.jump' : 'annot.orphan', { quote: annotation.quote ?? '' })}
                    onPress={() => onJump(entry)}
                  >
                    <span className={`annotation-swatch ${annotation.kind}`} style={{ background: annotation.kind === 'underline' ? 'transparent' : swatch, borderColor: swatch }} />
                    <span className="annotation-body">
                      <span className="annotation-meta">
                        {[t(KIND_LABEL[annotation.kind]), placeOf(entry), entry.pending ? t('annot.saving') : ''].filter((part) => part !== '').join(' · ')}
                      </span>
                      {annotation.quote !== null ? <span className="annotation-quote">{annotation.quote}</span> : null}
                      {state !== null ? <span className="annotation-state">{state}</span> : null}
                    </span>
                  </Button>
                  {annotation.note.trim() !== '' ? (
                    <div className="annotation-note">
                      <Markdown source={annotation.note} onLink={onLink} />
                    </div>
                  ) : null}
                  <div className="annotation-actions">
                    <Button className="button small" onPress={() => onEdit(entry)}>
                      {t('annot.note')}
                    </Button>
                    <Button className="button small" onPress={() => onRemove(entry)}>
                      {t('annot.remove')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
        </ScrollFrame>
      )}
      <div className="panel-foot">
        {exchange !== undefined ? (
          <ExchangeSection
            heading={t('annot.exchange.heading')}
            controls={exchange}
            id="exchange"
            idle={t('annot.exchange.idle')}
          />
        ) : null}
        {pdf !== undefined ? (
          <section className="pdf-exchange" aria-label={t('annot.pdf.label')}>
            <Heading level={3} className="pdf-exchange-heading">
              {t('annot.pdf.heading')}
            </Heading>
            <div className="pdf-exchange-actions">
              {PDF_ACTIONS.map((action) => (
                <Button
                  key={action.id}
                  id={`pdf-${action.id}`}
                  className="button small"
                  isDisabled={pdf.busy !== null}
                  onPress={() => pdf.run(action.id)}
                >
                  {t(action.label)}
                </Button>
              ))}
            </div>
            <p
              className={`pdf-exchange-status${pdf.report?.failed === true ? ' failed' : ''}`}
              role="status"
              aria-live="polite"
              aria-busy={pdf.busy !== null}
              data-busy={pdf.busy ?? ''}
            >
              {pdf.busy !== null
                ? t(PDF_ACTIONS.find((action) => action.id === pdf.busy)?.busy ?? 'common.loading')
                : (pdf.report?.text ?? t('annot.pdf.idle'))}
            </p>
          </section>
        ) : null}
      </div>
    </aside>
  );
}

/** A note that something was removed, with the way back. */
export function UndoToast({ text, onUndo, onDone }: { text: string; onUndo(): void; onDone(): void }): React.JSX.Element {
  const t = useT();
  useEffect(() => {
    const timer = window.setTimeout(onDone, 7000);
    return () => clearTimeout(timer);
  }, [onDone]);
  return (
    <div className="toast" role="status">
      <span>{text}</span>
      <Button id="undo-remove" className="button" onPress={onUndo}>
        {t('annot.undo')}
      </Button>
    </div>
  );
}

