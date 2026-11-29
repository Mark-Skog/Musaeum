/**
 * Unified context menu engine for all Musaeum surfaces (Library books, multi-selection, empty
 * shelf, TitleBar tabs, Sidebar items, Reader fixed/flowing views, and editable text inputs).
 *
 * Handles smart viewport clamping and edge flipping (respecting the 40px custom TitleBar),
 * cascading submenus with diagonal hover-grace and keyboard navigation, WCAG AA tokens, and
 * clean focus restoration on Escape.
 */

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { t, useT } from './i18n';

/** Height of the custom Win32 TitleBar (`TitleBar.tsx`), kept clear when clamping top edges. */
export const TITLEBAR_SAFE_TOP = 40;
const VIEWPORT_MARGIN = 6;
const SUBMENU_GRACE_MS = 140;

export interface ContextMenuActionItem {
  readonly kind?: 'action';
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly checked?: boolean;
  readonly swatchColor?: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

export interface ContextMenuSubmenuItem {
  readonly kind: 'submenu';
  readonly id: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly items: readonly ContextMenuEntry[];
}

export interface ContextMenuSeparatorItem {
  readonly kind: 'separator';
  readonly id: string;
}

export type ContextMenuEntry =
  | ContextMenuActionItem
  | ContextMenuSubmenuItem
  | ContextMenuSeparatorItem;

export interface ContextMenuRequest {
  readonly x: number;
  readonly y: number;
  readonly label: string;
  readonly items: readonly ContextMenuEntry[];
  readonly restoreFocusTo?: HTMLElement | null;
}

export interface MenuPlacement {
  readonly left: number;
  readonly top: number;
  readonly flippedX: boolean;
  readonly flippedY: boolean;
}

export interface AnchorBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** Computes clamped `(left, top)` for a root context menu opened at `(anchorX, anchorY)`. */
export function computeMenuPlacement(
  anchorX: number,
  anchorY: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  minTop: number = TITLEBAR_SAFE_TOP,
): MenuPlacement {
  const safeMinTop = Math.max(VIEWPORT_MARGIN, minTop + VIEWPORT_MARGIN);
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - menuWidth - VIEWPORT_MARGIN);
  const maxTop = Math.max(safeMinTop, viewportHeight - menuHeight - VIEWPORT_MARGIN);

  let left = anchorX;
  let flippedX = false;
  if (anchorX + menuWidth > viewportWidth - VIEWPORT_MARGIN) {
    left = anchorX - menuWidth;
    flippedX = true;
  }
  left = Math.min(Math.max(left, VIEWPORT_MARGIN), maxLeft);

  let top = anchorY;
  let flippedY = false;
  if (anchorY + menuHeight > viewportHeight - VIEWPORT_MARGIN) {
    top = anchorY - menuHeight;
    flippedY = true;
  }
  top = Math.min(Math.max(top, safeMinTop), maxTop);

  return { left: Math.round(left), top: Math.round(top), flippedX, flippedY };
}

/** Computes clamped `(left, top)` for a cascading submenu anchored to `parentBox`. */
export function computeSubmenuPlacement(
  parentBox: AnchorBox,
  submenuWidth: number,
  submenuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  minTop: number = TITLEBAR_SAFE_TOP,
): MenuPlacement {
  const safeMinTop = Math.max(VIEWPORT_MARGIN, minTop + VIEWPORT_MARGIN);
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - submenuWidth - VIEWPORT_MARGIN);
  const maxTop = Math.max(safeMinTop, viewportHeight - submenuHeight - VIEWPORT_MARGIN);

  let left = parentBox.right - 2;
  let flippedX = false;
  if (left + submenuWidth > viewportWidth - VIEWPORT_MARGIN) {
    left = parentBox.left - submenuWidth + 2;
    flippedX = true;
  }
  left = Math.min(Math.max(left, VIEWPORT_MARGIN), maxLeft);

  const rawTop = parentBox.top - 4;
  const flippedY = rawTop + submenuHeight > viewportHeight - VIEWPORT_MARGIN;
  const top = Math.min(Math.max(rawTop, safeMinTop), maxTop);

  return { left: Math.round(left), top: Math.round(top), flippedX, flippedY };
}

function isInteractiveEntry(
  entry: ContextMenuEntry,
): entry is ContextMenuActionItem | ContextMenuSubmenuItem {
  return entry.kind !== 'separator';
}

function isEnabledEntry(
  entry: ContextMenuEntry,
): entry is ContextMenuActionItem | ContextMenuSubmenuItem {
  return isInteractiveEntry(entry) && entry.disabled !== true;
}

function firstEnabledIndex(items: readonly ContextMenuEntry[]): number {
  return items.findIndex((entry) => isEnabledEntry(entry));
}

function lastEnabledIndex(items: readonly ContextMenuEntry[]): number {
  for (let idx = items.length - 1; idx >= 0; idx--) {
    if (isEnabledEntry(items[idx])) {
      return idx;
    }
  }
  return -1;
}

function stepEnabledIndex(
  items: readonly ContextMenuEntry[],
  current: number,
  delta: 1 | -1,
): number {
  const len = items.length;
  if (len === 0) {
    return -1;
  }
  let idx = current;
  for (let steps = 0; steps < len; steps++) {
    idx = idx < 0 ? (delta > 0 ? 0 : len - 1) : (idx + delta + len) % len;
    if (isEnabledEntry(items[idx])) {
      return idx;
    }
  }
  return -1;
}

const TEXT_LIKE_INPUT_TYPES = new Set([
  '',
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
]);

/** Returns the editable element (`input`, `textarea`, or `contenteditable`) containing `target`, if any. */
export function findEditableTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) {
    return null;
  }
  const field = target.closest('input, textarea, [contenteditable]');
  if (!(field instanceof HTMLElement)) {
    return null;
  }
  if (field instanceof HTMLInputElement) {
    const inputType = (field.getAttribute('type') ?? 'text').toLowerCase();
    return TEXT_LIKE_INPUT_TYPES.has(inputType) ? field : null;
  }
  if (field instanceof HTMLTextAreaElement) {
    return field;
  }
  if (field.isContentEditable || field.getAttribute('contenteditable') === 'true') {
    return field;
  }
  return null;
}

function replaceTextControlSelection(
  control: HTMLInputElement | HTMLTextAreaElement,
  replacement: string,
): void {
  control.focus();
  const value = control.value;
  let start = 0;
  let end = value.length;
  try {
    start = control.selectionStart ?? value.length;
    end = control.selectionEnd ?? value.length;
  } catch {
    // Inputs like `type="number"` do not expose selection offsets in Chromium.
  }
  const nextValue = value.slice(0, start) + replacement + value.slice(end);
  const proto =
    control instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (nativeSetter !== undefined) {
    nativeSetter.call(control, nextValue);
  } else {
    control.value = nextValue;
  }
  const caret = start + replacement.length;
  try {
    control.setSelectionRange(caret, caret);
  } catch {
    // Ignore controls that do not support selection ranges.
  }
  control.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Builds the standard Cut / Copy / Paste / Select all items for an editable control. */
export function buildEditableMenuItems(field: HTMLElement): ContextMenuEntry[] {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const isPassword = field instanceof HTMLInputElement && field.type === 'password';
    const canEdit = !field.disabled && !field.readOnly;
    let selectedText = '';
    try {
      const start = field.selectionStart ?? 0;
      const end = field.selectionEnd ?? 0;
      if (end > start) {
        selectedText = field.value.slice(start, end);
      }
    } catch {
      selectedText = window.getSelection()?.toString() ?? '';
    }
    const hasSelection = selectedText.length > 0;

    return [
      {
        id: 'edit-cut',
        label: t('common.edit.cut'),
        shortcut: 'Ctrl+X',
        disabled: !canEdit || !hasSelection || isPassword,
        onSelect: () => {
          void navigator.clipboard?.writeText(selectedText).catch(() => {});
          replaceTextControlSelection(field, '');
        },
      },
      {
        id: 'edit-copy',
        label: t('common.edit.copy'),
        shortcut: 'Ctrl+C',
        disabled: !hasSelection || isPassword,
        onSelect: () => {
          field.focus();
          void navigator.clipboard?.writeText(selectedText).catch(() => {});
        },
      },
      {
        id: 'edit-paste',
        label: t('common.edit.paste'),
        shortcut: 'Ctrl+V',
        disabled: !canEdit,
        onSelect: () => {
          void navigator.clipboard
            ?.readText()
            .then((raw) => {
              const sanitized =
                field instanceof HTMLInputElement ? raw.replace(/\r?\n/g, ' ') : raw;
              replaceTextControlSelection(field, sanitized);
            })
            .catch(() => {});
        },
      },
      { kind: 'separator', id: 'edit-sep' },
      {
        id: 'edit-select-all',
        label: t('common.edit.selectAll'),
        shortcut: 'Ctrl+A',
        disabled: field.value.length === 0,
        onSelect: () => {
          field.focus();
          field.select();
        },
      },
    ];
  }

  // ContentEditable surface
  const selectionText = window.getSelection()?.toString() ?? '';
  const hasSelection = selectionText.length > 0;
  const readOnly = field.getAttribute('aria-readonly') === 'true';
  return [
    {
      id: 'edit-cut',
      label: t('common.edit.cut'),
      shortcut: 'Ctrl+X',
      disabled: readOnly || !hasSelection,
      onSelect: () => {
        field.focus();
        void navigator.clipboard?.writeText(selectionText).catch(() => {});
        document.execCommand?.('delete');
      },
    },
    {
      id: 'edit-copy',
      label: t('common.edit.copy'),
      shortcut: 'Ctrl+C',
      disabled: !hasSelection,
      onSelect: () => {
        field.focus();
        void navigator.clipboard?.writeText(selectionText).catch(() => {});
      },
    },
    {
      id: 'edit-paste',
      label: t('common.edit.paste'),
      shortcut: 'Ctrl+V',
      disabled: readOnly,
      onSelect: () => {
        field.focus();
        void navigator.clipboard
          ?.readText()
          .then((text) => {
            document.execCommand?.('insertText', false, text);
          })
          .catch(() => {});
      },
    },
    { kind: 'separator', id: 'edit-sep' },
    {
      id: 'edit-select-all',
      label: t('common.edit.selectAll'),
      shortcut: 'Ctrl+A',
      disabled: (field.textContent ?? '').length === 0,
      onSelect: () => {
        field.focus();
        const range = document.createRange();
        range.selectNodeContents(field);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      },
    },
  ];
}

interface MenuLevelProps {
  readonly label: string;
  readonly items: readonly ContextMenuEntry[];
  readonly anchor: { kind: 'point'; x: number; y: number } | { kind: 'box'; box: AnchorBox };
  readonly minTop?: number;
  readonly autoFocusFirst: boolean;
  readonly onCloseAll: (restoreFocus: boolean) => void;
  readonly onCloseLevel?: () => void;
  readonly onPointerEnterPanel?: () => void;
}

function MenuLevel({
  label,
  items,
  anchor,
  minTop = TITLEBAR_SAFE_TOP,
  autoFocusFirst,
  onCloseAll,
  onCloseLevel,
  onPointerEnterPanel,
}: MenuLevelProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const closeSubmenuTimer = useRef<number | null>(null);

  const [focusedIndex, setFocusedIndex] = useState<number>(() =>
    autoFocusFirst ? firstEnabledIndex(items) : -1,
  );
  const [openSubmenu, setOpenSubmenu] = useState<{
    index: number;
    box: AnchorBox;
    focusFirst: boolean;
  } | null>(null);
  const [placement, setPlacement] = useState<MenuPlacement>(() =>
    anchor.kind === 'point'
      ? computeMenuPlacement(anchor.x, anchor.y, 220, 180, window.innerWidth, window.innerHeight, minTop)
      : computeSubmenuPlacement(anchor.box, 220, 180, window.innerWidth, window.innerHeight, minTop),
  );

  const clearGraceTimer = useCallback(() => {
    if (closeSubmenuTimer.current !== null) {
      window.clearTimeout(closeSubmenuTimer.current);
      closeSubmenuTimer.current = null;
    }
  }, []);

  useEffect(() => clearGraceTimer, [clearGraceTimer]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (el === null) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : el.offsetWidth || 220;
    const height = rect.height > 0 ? rect.height : el.offsetHeight || 180;
    const next =
      anchor.kind === 'point'
        ? computeMenuPlacement(anchor.x, anchor.y, width, height, window.innerWidth, window.innerHeight, minTop)
        : computeSubmenuPlacement(anchor.box, width, height, window.innerWidth, window.innerHeight, minTop);
    setPlacement((prev) => (prev.left === next.left && prev.top === next.top ? prev : next));
  }, [anchor, items, minTop]);

  useEffect(() => {
    if (!autoFocusFirst) {
      return;
    }
    const idx = firstEnabledIndex(items);
    setFocusedIndex(idx);
    if (idx >= 0) {
      itemRefs.current[idx]?.focus();
    } else {
      menuRef.current?.focus();
    }
  }, [autoFocusFirst, items]);

  const moveFocusTo = useCallback((idx: number) => {
    setFocusedIndex(idx);
    if (idx >= 0) {
      itemRefs.current[idx]?.focus();
    }
  }, []);

  const openSubmenuAt = useCallback(
    (idx: number, focusFirst: boolean) => {
      clearGraceTimer();
      const entry = items[idx];
      if (entry?.kind !== 'submenu' || entry.disabled === true) {
        return;
      }
      const btn = itemRefs.current[idx];
      const rect = btn?.getBoundingClientRect();
      const box: AnchorBox =
        rect !== undefined && (rect.width > 0 || rect.height > 0)
          ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
          : {
              left: placement.left,
              right: placement.left + 212,
              top: placement.top + idx * 28,
              bottom: placement.top + (idx + 1) * 28,
            };
      setOpenSubmenu({ index: idx, box, focusFirst });
    },
    [clearGraceTimer, items, placement.left, placement.top],
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        event.stopPropagation();
        setOpenSubmenu(null);
        moveFocusTo(stepEnabledIndex(items, focusedIndex, 1));
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        event.stopPropagation();
        setOpenSubmenu(null);
        moveFocusTo(stepEnabledIndex(items, focusedIndex, -1));
        break;
      }
      case 'Home': {
        event.preventDefault();
        event.stopPropagation();
        setOpenSubmenu(null);
        moveFocusTo(firstEnabledIndex(items));
        break;
      }
      case 'End': {
        event.preventDefault();
        event.stopPropagation();
        setOpenSubmenu(null);
        moveFocusTo(lastEnabledIndex(items));
        break;
      }
      case 'ArrowRight': {
        const entry = focusedIndex >= 0 ? items[focusedIndex] : undefined;
        if (entry?.kind === 'submenu' && entry.disabled !== true) {
          event.preventDefault();
          event.stopPropagation();
          openSubmenuAt(focusedIndex, true);
        }
        break;
      }
      case 'ArrowLeft': {
        if (onCloseLevel !== undefined) {
          event.preventDefault();
          event.stopPropagation();
          onCloseLevel();
        }
        break;
      }
      case 'Enter':
      case ' ': {
        const entry = focusedIndex >= 0 ? items[focusedIndex] : undefined;
        if (entry !== undefined && isEnabledEntry(entry)) {
          event.preventDefault();
          event.stopPropagation();
          if (entry.kind === 'submenu') {
            openSubmenuAt(focusedIndex, true);
          } else {
            onCloseAll(false);
            entry.onSelect();
          }
        }
        break;
      }
      case 'Escape': {
        event.preventDefault();
        event.stopPropagation();
        onCloseAll(true);
        break;
      }
      case 'Tab': {
        event.preventDefault();
        event.stopPropagation();
        onCloseAll(true);
        break;
      }
    }
  };

  const activeSubEntry =
    openSubmenu !== null && items[openSubmenu.index]?.kind === 'submenu'
      ? (items[openSubmenu.index] as ContextMenuSubmenuItem)
      : null;

  return (
    <>
      <div
        ref={menuRef}
        className="context-menu"
        role="menu"
        aria-label={label}
        tabIndex={-1}
        style={{ left: `${placement.left}px`, top: `${placement.top}px` }}
        onKeyDown={handleKeyDown}
        onPointerEnter={onPointerEnterPanel}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {items.map((entry, idx) => {
          if (entry.kind === 'separator') {
            return <div key={entry.id} className="context-menu-separator" role="separator" />;
          }

          const disabled = entry.disabled === true;
          const isSubmenu = entry.kind === 'submenu';
          const isFocused = focusedIndex === idx;
          const isSubmenuOpen = openSubmenu?.index === idx;
          const danger = !isSubmenu && entry.danger === true;

          return (
            <button
              key={entry.id}
              ref={(node) => {
                itemRefs.current[idx] = node;
              }}
              type="button"
              role="menuitem"
              tabIndex={isFocused ? 0 : -1}
              aria-disabled={disabled ? 'true' : undefined}
              aria-haspopup={isSubmenu ? 'menu' : undefined}
              aria-expanded={isSubmenu ? isSubmenuOpen : undefined}
              aria-keyshortcuts={!isSubmenu && entry.shortcut !== undefined ? entry.shortcut : undefined}
              className={[
                'context-menu-item',
                isFocused ? 'focused' : '',
                isSubmenuOpen ? 'submenu-open' : '',
                danger ? 'danger' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onPointerEnter={() => {
                if (disabled) {
                  return;
                }
                moveFocusTo(idx);
                if (isSubmenu) {
                  openSubmenuAt(idx, false);
                } else if (openSubmenu !== null) {
                  clearGraceTimer();
                  closeSubmenuTimer.current = window.setTimeout(() => {
                    setOpenSubmenu(null);
                  }, SUBMENU_GRACE_MS);
                }
              }}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (disabled) {
                  return;
                }
                if (isSubmenu) {
                  openSubmenuAt(idx, true);
                  return;
                }
                onCloseAll(false);
                entry.onSelect();
              }}
            >
              <span className="context-menu-lead" aria-hidden="true">
                {!isSubmenu && entry.checked === true ? (
                  '✓'
                ) : !isSubmenu && entry.swatchColor !== undefined ? (
                  <span
                    className="context-menu-swatch"
                    style={{ background: entry.swatchColor }}
                  />
                ) : null}
              </span>
              <span className="context-menu-label">{entry.label}</span>
              {isSubmenu ? (
                <span className="context-menu-arrow" aria-hidden="true">
                  ▶
                </span>
              ) : entry.shortcut !== undefined ? (
                <span className="context-menu-shortcut" aria-hidden="true">
                  {entry.shortcut}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {activeSubEntry !== null && openSubmenu !== null && (
        <MenuLevel
          key={activeSubEntry.id}
          label={activeSubEntry.label}
          items={activeSubEntry.items}
          anchor={{ kind: 'box', box: openSubmenu.box }}
          minTop={minTop}
          autoFocusFirst={openSubmenu.focusFirst}
          onCloseAll={onCloseAll}
          onPointerEnterPanel={clearGraceTimer}
          onCloseLevel={() => {
            const parentIdx = openSubmenu.index;
            setOpenSubmenu(null);
            requestAnimationFrame(() => {
              itemRefs.current[parentIdx]?.focus();
            });
          }}
        />
      )}
    </>
  );
}

export interface ContextMenuProps {
  readonly request: ContextMenuRequest | null;
  readonly onClose: () => void;
  readonly minTop?: number;
}

/** Standalone controlled context menu portal (also used internally by `ContextMenuProvider`). */
export function ContextMenu({ request, onClose, minTop = TITLEBAR_SAFE_TOP }: ContextMenuProps) {
  const portalRef = useRef<HTMLDivElement | null>(null);
  const restoreTargetRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (request === null) {
      restoreTargetRef.current = null;
      return;
    }
    restoreTargetRef.current =
      request.restoreFocusTo ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  }, [request]);

  const closeMenu = useCallback(
    (restoreFocus: boolean) => {
      const target = restoreTargetRef.current;
      onClose();
      if (restoreFocus && target !== null && target.isConnected) {
        requestAnimationFrame(() => {
          if (target.isConnected) {
            target.focus();
          }
        });
      }
    },
    [onClose],
  );

  useEffect(() => {
    if (request === null) {
      return;
    }

    const onPointerDown = (event: MouseEvent) => {
      if (event.target instanceof Node && portalRef.current?.contains(event.target)) {
        return;
      }
      closeMenu(false);
    };
    const onWindowBlur = () => closeMenu(false);
    const onWindowResize = () => closeMenu(false);
    const onExternalScroll = (event: Event) => {
      if (event.target instanceof Node && portalRef.current?.contains(event.target)) {
        return;
      }
      closeMenu(false);
    };

    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('scroll', onExternalScroll, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('scroll', onExternalScroll, true);
    };
  }, [closeMenu, request]);

  if (request === null || request.items.length === 0) {
    return null;
  }

  return createPortal(
    <div ref={portalRef} className="context-menu-portal">
      <MenuLevel
        label={request.label}
        items={request.items}
        anchor={{ kind: 'point', x: request.x, y: request.y }}
        minTop={minTop}
        autoFocusFirst={true}
        onCloseAll={closeMenu}
      />
    </div>,
    document.body,
  );
}

interface ContextMenuController {
  readonly openContextMenu: (request: ContextMenuRequest) => void;
  readonly closeContextMenu: () => void;
}

const ContextMenuContext = createContext<ContextMenuController>({
  openContextMenu: () => {},
  closeContextMenu: () => {},
});

export function useContextMenu(): ContextMenuController {
  return useContext(ContextMenuContext);
}

/**
 * Provides a single shared context menu across the app and automatically handles `contextmenu`
 * on editable controls (`input`, `textarea`, `contenteditable`) as well as suppressing stray
 * browser menus on inert chrome.
 */
export function ContextMenuProvider({ children }: { readonly children: ReactNode }) {
  const tr = useT();
  const [request, setRequest] = useState<ContextMenuRequest | null>(null);

  const openContextMenu = useCallback((next: ContextMenuRequest) => {
    setRequest(next);
  }, []);

  const closeContextMenu = useCallback(() => {
    setRequest(null);
  }, []);

  useEffect(() => {
    const onUnhandledContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) {
        return;
      }
      const editable = findEditableTarget(event.target);
      event.preventDefault();
      if (editable !== null) {
        setRequest({
          x: event.clientX,
          y: event.clientY,
          label: tr('common.edit.label'),
          items: buildEditableMenuItems(editable),
          restoreFocusTo: editable,
        });
        return;
      }
      setRequest(null);
    };
    window.addEventListener('contextmenu', onUnhandledContextMenu);
    return () => window.removeEventListener('contextmenu', onUnhandledContextMenu);
  }, [tr]);

  const value = useMemo(
    () => ({ openContextMenu, closeContextMenu }),
    [openContextMenu, closeContextMenu],
  );

  return (
    <ContextMenuContext.Provider value={value}>
      {children}
      <ContextMenu request={request} onClose={closeContextMenu} />
    </ContextMenuContext.Provider>
  );
}
