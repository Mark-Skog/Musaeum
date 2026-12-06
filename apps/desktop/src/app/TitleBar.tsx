/**
 * Unified Adobe Acrobat-style desktop title bar and tab strip (`40px`), integrated with Musaeum's
 * light/dark themes while preserving native Win32 frame behaviors (Aero Snap, edge resize, taskbar
 * animations, system menu, and Fitts's Law top-right corner when maximized).
 */

import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  Header,
  type Key,
  Menu,
  MenuItem,
  MenuSection,
  MenuTrigger,
  Popover,
  Separator,
} from 'react-aria-components';

import { useContextMenu } from './ContextMenu';
import { useT } from './i18n';
import { isMotionReduced } from './preferences/store';
import { type BookTab, HOME_TAB_ID, type TabId } from './tabs-model';

export type TitleBarMenuAction =
  | 'open-file'
  | 'add-folder'
  | 'manage-folders'
  | 'calibre'
  | 'export-jsonld'
  | 'import-jsonld'
  | 'fields'
  | 'preferences';

export interface TitleBarProps {
  /** Open book tabs displayed after the permanent Home (`'home'`) tab. */
  tabs?: readonly BookTab[];
  /** Currently active tab identifier (`'home'` or a `BookTab.id`). */
  activeTabId?: TabId;
  /** Whether a library is currently open (enables library-specific menu actions). */
  libraryOpen?: boolean;
  /** Whether a library-wide annotation export/import is currently running. */
  exchangeBusy?: boolean;
  /** Whether the native window is currently maximized (`IsZoomed`). */
  maximized: boolean;
  /** Hidden while reading in `F11` fullscreen so the book fills the screen without layout jump. */
  hidden?: boolean;
  onSelectTab?(tabId: TabId): void;
  onCloseTab?(tabId: string): void;
  onCloseOtherTabs?(tabId: string): void;
  onCloseTabsToRight?(tabId: string): void;
  onCloseAllTabs?(): void;
  onReorderTab?(fromIndex: number, toIndex: number): void;
  onTabDetails?(tab: BookTab, triggerEl: HTMLElement | null): void;
  onCopyTabFile?(documentId: number): void;
  onRevealTabFile?(documentId: number): void;
  onCopyEphemeralFile?(ephemeralId: string): void;
  onRevealEphemeralFile?(ephemeralId: string): void;
  onAddEphemeralFolder?(ephemeralId: string): void;
  onMenuAction?(action: TitleBarMenuAction): void;
  onOpenPreferences?(): void;
  onMinimize(): void;
  onToggleMaximize(): void;
  onClose(): void;
}

const EMPTY_TABS: readonly BookTab[] = [];
const TAB_DRAG_THRESHOLD_PX = 6;
const STRIP_EDGE_SCROLL_ZONE_PX = 28;
const STRIP_EDGE_SCROLL_MAX_SPEED_PX = 9;

interface TabSlotMetric {
  readonly contentLeft: number;
  readonly width: number;
  readonly contentCenter: number;
}

interface DragVisualState {
  readonly fromIndex: number;
  readonly overIndex: number;
  readonly deltaX: number;
  readonly draggedWidth: number;
}

function isCloseButtonTarget(target: EventTarget | null): boolean {
  let node = target as { className?: unknown; parentNode?: unknown } | null;
  while (node !== null && typeof node === 'object') {
    if (typeof node.className === 'string' && node.className.split(/\s+/).includes('titlebar-tab-close')) {
      return true;
    }
    node = (node.parentNode as { className?: unknown; parentNode?: unknown } | null) ?? null;
  }
  return false;
}

export const TitleBar = memo(function TitleBar({
  tabs = EMPTY_TABS,
  activeTabId = HOME_TAB_ID,
  libraryOpen = true,
  exchangeBusy = false,
  maximized,
  hidden = false,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onCloseAllTabs,
  onReorderTab,
  onTabDetails,
  onCopyTabFile,
  onRevealTabFile,
  onCopyEphemeralFile,
  onRevealEphemeralFile,
  onAddEphemeralFolder,
  onMenuAction,
  onOpenPreferences,
  onMinimize,
  onToggleMaximize,
  onClose,
}: TitleBarProps): React.JSX.Element | null {
  const t = useT();
  const { openContextMenu } = useContextMenu();
  const stripRef = useRef<HTMLDivElement>(null);
  const tablistRef = useRef<HTMLDivElement>(null);
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  const [dragVisual, setDragVisual] = useState<DragVisualState | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const onReorderTabRef = useRef(onReorderTab);
  onReorderTabRef.current = onReorderTab;

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
    },
    [],
  );

  // Scroll newly activated book tab smoothly into view inside the horizontal strip.
  useEffect(() => {
    if (hidden || activeTabId === HOME_TAB_ID || dragVisual !== null) {
      return;
    }
    const strip = stripRef.current;
    if (strip === null) {
      return;
    }
    const items = strip.querySelectorAll<HTMLElement>('[data-tab-id]');
    for (const item of items) {
      if (item.getAttribute('data-tab-id') === activeTabId) {
        item.scrollIntoView?.({
          behavior: isMotionReduced() ? 'auto' : 'smooth',
          block: 'nearest',
          inline: 'nearest',
        });
        break;
      }
    }
  }, [activeTabId, tabs.length, hidden, dragVisual]);

  const startTabPointerDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, fromIndex: number) => {
      if (event.button !== 0 || tabs.length <= 1 || isCloseButtonTarget(event.target)) {
        return;
      }
      const strip = stripRef.current;
      const tabEl = event.currentTarget;
      if (strip === null) {
        return;
      }
      dragCleanupRef.current?.();

      const pointerId = event.pointerId;
      const startX = event.clientX;
      let latestClientX = startX;
      let started = false;
      let cancelled = false;
      let overIndex = fromIndex;
      let initialScrollLeft = strip.scrollLeft;
      let stripLeft = 0;
      let stripWidth = strip.clientWidth || 600;
      let slots: TabSlotMetric[] = [];
      let autoScrollRaf: number | null = null;

      const measureInitialSlots = (): boolean => {
        initialScrollLeft = strip.scrollLeft;
        const sRect = strip.getBoundingClientRect?.() ?? {
          left: 0,
          width: strip.clientWidth || 600,
        };
        stripLeft = sRect.left;
        stripWidth = sRect.width > 0 ? sRect.width : strip.clientWidth || 600;
        const els = strip.querySelectorAll<HTMLElement>('[data-tab-id]');
        if (els.length <= 1 || fromIndex >= els.length) {
          return false;
        }
        slots = Array.from(els, (el, idx) => {
          const rect = el.getBoundingClientRect?.() ?? {
            left: stripLeft + idx * 160 - initialScrollLeft,
            width: 160,
          };
          const width = rect.width > 0 ? rect.width : 160;
          const contentLeft = rect.left - stripLeft + initialScrollLeft;
          return {
            contentLeft,
            width,
            contentCenter: contentLeft + width / 2,
          };
        });
        return true;
      };

      const updateDragPosition = (): void => {
        if (!started || cancelled || slots.length === 0) {
          return;
        }
        const origin = slots[fromIndex];
        const minContentLeft = slots[0].contentLeft;
        const lastSlot = slots[slots.length - 1];
        const maxContentRight = lastSlot.contentLeft + lastSlot.width;

        const rawContentDx = latestClientX - startX + (strip.scrollLeft - initialScrollLeft);
        let minDx = minContentLeft - origin.contentLeft;
        let maxDx = maxContentRight - (origin.contentLeft + origin.width);

        // Also clamp within visible strip viewport so dragged tab never invades Home or window controls
        if (origin.width <= stripWidth) {
          const visibleMinDx = strip.scrollLeft - origin.contentLeft;
          const visibleMaxDx = strip.scrollLeft + stripWidth - (origin.contentLeft + origin.width);
          minDx = Math.max(minDx, visibleMinDx);
          maxDx = Math.min(maxDx, visibleMaxDx);
        }
        if (maxDx < minDx) {
          maxDx = minDx;
        }
        const clampedDx = Math.min(maxDx, Math.max(minDx, rawContentDx));
        const draggedCenter = origin.contentLeft + clampedDx + origin.width / 2;

        let nextOver = fromIndex;
        if (clampedDx > 0) {
          for (let i = fromIndex + 1; i < slots.length; i++) {
            if (draggedCenter >= slots[i].contentCenter) {
              nextOver = i;
            }
          }
        } else if (clampedDx < 0) {
          for (let i = fromIndex - 1; i >= 0; i--) {
            if (draggedCenter <= slots[i].contentCenter) {
              nextOver = i;
            }
          }
        }
        overIndex = nextOver;
        setDragVisual({
          fromIndex,
          overIndex: nextOver,
          deltaX: clampedDx,
          draggedWidth: origin.width,
        });
      };

      const stopAutoScroll = (): void => {
        if (autoScrollRaf !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(autoScrollRaf);
          autoScrollRaf = null;
        }
      };

      const stepAutoScroll = (): void => {
        autoScrollRaf = null;
        if (!started || cancelled) {
          return;
        }
        const maxScrollLeft = Math.max(0, strip.scrollWidth - strip.clientWidth);
        if (maxScrollLeft > 0) {
          const distLeft = latestClientX - stripLeft;
          const distRight = stripLeft + stripWidth - latestClientX;
          let step = 0;
          if (distLeft < STRIP_EDGE_SCROLL_ZONE_PX && strip.scrollLeft > 0) {
            const ratio = Math.min(1, (STRIP_EDGE_SCROLL_ZONE_PX - distLeft) / STRIP_EDGE_SCROLL_ZONE_PX);
            step = -Math.ceil(ratio * STRIP_EDGE_SCROLL_MAX_SPEED_PX);
          } else if (distRight < STRIP_EDGE_SCROLL_ZONE_PX && strip.scrollLeft < maxScrollLeft) {
            const ratio = Math.min(1, (STRIP_EDGE_SCROLL_ZONE_PX - distRight) / STRIP_EDGE_SCROLL_ZONE_PX);
            step = Math.ceil(ratio * STRIP_EDGE_SCROLL_MAX_SPEED_PX);
          }
          if (step !== 0) {
            const nextScroll = Math.min(maxScrollLeft, Math.max(0, strip.scrollLeft + step));
            if (nextScroll !== strip.scrollLeft) {
              strip.scrollLeft = nextScroll;
              updateDragPosition();
            }
            if (typeof requestAnimationFrame === 'function') {
              autoScrollRaf = requestAnimationFrame(stepAutoScroll);
            }
          }
        }
      };

      const releaseCaptureSafe = (): void => {
        try {
          if (typeof tabEl.hasPointerCapture === 'function' ? tabEl.hasPointerCapture(pointerId) : true) {
            tabEl.releasePointerCapture?.(pointerId);
          }
        } catch {
          // Ignore if pointer capture was already released.
        }
      };

      const armClickSuppression = (): void => {
        suppressClickRef.current = true;
        window.setTimeout?.(() => {
          suppressClickRef.current = false;
        }, 0);
      };

      const cleanup = (): void => {
        stopAutoScroll();
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };

      const onPointerMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== undefined && pointerId !== undefined && moveEvent.pointerId !== pointerId) {
          return;
        }
        if (cancelled) {
          return;
        }
        latestClientX = moveEvent.clientX;
        if (!started) {
          if (Math.abs(latestClientX - startX) < TAB_DRAG_THRESHOLD_PX) {
            return;
          }
          if (!measureInitialSlots()) {
            cleanup();
            return;
          }
          started = true;
          try {
            tabEl.setPointerCapture?.(pointerId);
          } catch {
            // Ignore in synthetic test harnesses without pointer capture state.
          }
        }
        moveEvent.preventDefault?.();
        updateDragPosition();
        if (autoScrollRaf === null && strip.scrollWidth > strip.clientWidth && typeof requestAnimationFrame === 'function') {
          autoScrollRaf = requestAnimationFrame(stepAutoScroll);
        }
      };

      const onPointerUp = (upEvent: PointerEvent): void => {
        if (upEvent.pointerId !== undefined && pointerId !== undefined && upEvent.pointerId !== pointerId) {
          return;
        }
        const wasStarted = started;
        const wasCancelled = cancelled;
        const targetIndex = overIndex;
        cleanup();
        if (wasStarted) {
          releaseCaptureSafe();
          armClickSuppression();
          setDragVisual(null);
          if (!wasCancelled && targetIndex !== fromIndex) {
            onReorderTabRef.current?.(fromIndex, targetIndex);
          }
        }
      };

      const onPointerCancel = (cancelEvent: PointerEvent): void => {
        if (cancelEvent.pointerId !== undefined && pointerId !== undefined && cancelEvent.pointerId !== pointerId) {
          return;
        }
        const wasStarted = started;
        cleanup();
        if (wasStarted) {
          releaseCaptureSafe();
          setDragVisual(null);
        }
      };

      const onKeyDown = (keyEvent: KeyboardEvent): void => {
        if (keyEvent.key === 'Escape' && started && !cancelled) {
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
          cancelled = true;
          cleanup();
          releaseCaptureSafe();
          armClickSuppression();
          setDragVisual(null);
        }
      };

      dragCleanupRef.current = () => {
        cleanup();
        if (started) {
          releaseCaptureSafe();
          setDragVisual(null);
        }
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', onKeyDown, true);
    },
    [tabs.length],
  );

  const handleStripWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    const strip = stripRef.current;
    if (strip === null || strip.scrollWidth <= strip.clientWidth) {
      return;
    }
    if (event.deltaY !== 0 && event.deltaX === 0) {
      strip.scrollLeft += event.deltaY;
    }
  }, []);

  const handleMenuAction = useCallback(
    (key: Key) => {
      const action = String(key) as TitleBarMenuAction;
      if (
        action === 'manage-folders' ||
        action === 'calibre' ||
        action === 'fields' ||
        action === 'preferences'
      ) {
        actionsButtonRef.current?.focus();
      }
      if (onMenuAction !== undefined) {
        onMenuAction(action);
      } else if (action === 'preferences') {
        onOpenPreferences?.();
      }
    },
    [onMenuAction, onOpenPreferences],
  );

  const handleTablistKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (target?.getAttribute('role') !== 'tab') {
        return;
      }
      const order: TabId[] = [HOME_TAB_ID, ...tabs.map((tab) => tab.id)];
      if (order.length === 0) {
        return;
      }
      const focusedTabId = target.id === 'tab-home' ? HOME_TAB_ID : (target.closest('[data-tab-id]')?.getAttribute('data-tab-id') ?? activeTabId);
      const currentIdx = Math.max(0, order.indexOf(focusedTabId));
      let nextIdx: number | null = null;
      if (event.key === 'ArrowRight') {
        nextIdx = (currentIdx + 1) % order.length;
      } else if (event.key === 'ArrowLeft') {
        nextIdx = (currentIdx - 1 + order.length) % order.length;
      } else if (event.key === 'Home') {
        nextIdx = 0;
      } else if (event.key === 'End') {
        nextIdx = order.length - 1;
      } else if (event.key === 'Delete' && focusedTabId !== HOME_TAB_ID) {
        event.preventDefault();
        onCloseTab?.(focusedTabId);
        return;
      }
      if (nextIdx === null) {
        return;
      }
      event.preventDefault();
      const nextId = order[nextIdx];
      onSelectTab?.(nextId);
      const host = tablistRef.current;
      if (host !== null) {
        const nextBtn =
          nextId === HOME_TAB_ID
            ? host.querySelector<HTMLElement>('#tab-home')
            : host.querySelector<HTMLElement>(`[data-tab-id="${nextId}"] [role="tab"]`);
        nextBtn?.focus();
      }
    },
    [tabs, activeTabId, onSelectTab, onCloseTab],
  );

  if (hidden) {
    return null;
  }

  const actionsLabel = t('library.actions.label');
  const tabsLabel = t('common.tabs.label');
  const homeLabel = t('common.tabs.home');
  const minLabel = t('common.window.minimize');
  const maxLabel = maximized ? t('common.window.restore') : t('common.window.maximize');
  const closeLabel = t('common.window.close');
  const isHomeActive = activeTabId === HOME_TAB_ID;

  const preventFocusSteal = (event: React.MouseEvent): void => {
    event.preventDefault();
  };

  return (
    <div className={maximized ? 'titlebar maximized' : 'titlebar'} role="presentation">
      {!maximized ? <div className="titlebar-resize-top" data-tauri-drag-region="" aria-hidden="true" /> : null}
      <div className="titlebar-left">
        <MenuTrigger>
          <Button
            ref={actionsButtonRef}
            id="library-actions"
            className="titlebar-prefs-button"
            aria-label={actionsLabel}
          >
            <span className="icon-box" title={actionsLabel}>
              <svg className="icon titlebar-gear-icon" viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" aria-hidden="true">
                <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
              </svg>
            </span>
          </Button>
          <Popover className="popover menu-popover" placement="bottom start">
            <Menu className="menu" aria-label={actionsLabel} onAction={handleMenuAction}>
              <MenuItem id="open-file" className="menu-item" data-action="open-file">
                <span>{t('library.openFile')}</span>
                <span className="menu-shortcut" aria-hidden="true">Ctrl+O</span>
              </MenuItem>
              <Separator className="menu-separator" />
              <MenuItem id="add-folder" className="menu-item" isDisabled={!libraryOpen}>
                {t('library.addFolder')}
              </MenuItem>
              <MenuItem id="manage-folders" className="menu-item" isDisabled={!libraryOpen}>
                {t('sidebar.folders.manage')}
              </MenuItem>
              <MenuItem id="calibre" className="menu-item" isDisabled={!libraryOpen}>
                {t('library.calibre')}
              </MenuItem>
              <Separator className="menu-separator" />
              <MenuSection>
                <Header className="menu-section-header">{t('library.annotations.label')}</Header>
                <MenuItem id="export-jsonld" className="menu-item" data-action="export-jsonld" isDisabled={!libraryOpen || exchangeBusy}>
                  {t('library.annotations.export')}
                </MenuItem>
                <MenuItem id="import-jsonld" className="menu-item" data-action="import-jsonld" isDisabled={!libraryOpen || exchangeBusy}>
                  {t('library.annotations.import')}
                </MenuItem>
              </MenuSection>
              <Separator className="menu-separator" />
              <MenuItem id="fields" className="menu-item" isDisabled={!libraryOpen}>
                {t('sidebar.fields')}
              </MenuItem>
              <Separator className="menu-separator" />
              <MenuItem id="preferences" className="menu-item" data-action="preferences">
                {t('prefs.open')}
              </MenuItem>
            </Menu>
          </Popover>
        </MenuTrigger>
      </div>
      <div
        ref={tablistRef}
        className="titlebar-tablist"
        role="tablist"
        aria-label={tabsLabel}
        aria-orientation="horizontal"
        onKeyDown={handleTablistKeyDown}
      >
        <button
          type="button"
          id="tab-home"
          role="tab"
          aria-selected={isHomeActive}
          aria-label={homeLabel}
          title={homeLabel}
          tabIndex={isHomeActive ? 0 : -1}
          className={isHomeActive ? 'titlebar-tab titlebar-tab-home active' : 'titlebar-tab titlebar-tab-home'}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={() => onSelectTab?.(HOME_TAB_ID)}
        >
          <svg className="titlebar-home-icon" viewBox="0 0 16 16" width={16} height={16} fill="none" stroke="currentColor" aria-hidden="true">
            <path d="M1.5 7.5 8 2l6.5 5.5" />
            <path d="M3.25 6.25v7.25a.75.75 0 0 0 .75.75h2.5V9.75h3v4.5H12a.75.75 0 0 0 .75-.75V6.25" />
          </svg>
        </button>
        <div
          ref={stripRef}
          className={dragVisual !== null ? 'titlebar-tab-strip is-dragging' : 'titlebar-tab-strip'}
          role="presentation"
          onWheel={handleStripWheel}
        >
          {tabs.map((tab, index) => {
            const isActive = activeTabId === tab.id;
            const ephemeralId = tab.ephemeralId;
            const isEphemeral = ephemeralId !== undefined;
            const tabTooltip = isEphemeral
              ? t('common.tabs.ephemeralTooltip', { title: tab.title })
              : tab.title;
            const closeTabLabel = t('common.tabs.closeTab', { title: tab.title });
            let dragClass = '';
            let dragTransform: string | undefined;
            if (dragVisual !== null) {
              if (index === dragVisual.fromIndex) {
                dragClass = ' dragging';
                dragTransform = `translate(${Math.round(dragVisual.deltaX)}px, 0)`;
              } else {
                dragClass = ' drag-neighbor';
                if (
                  dragVisual.fromIndex < dragVisual.overIndex &&
                  index > dragVisual.fromIndex &&
                  index <= dragVisual.overIndex
                ) {
                  dragTransform = `translate(${-Math.round(dragVisual.draggedWidth)}px, 0)`;
                } else if (
                  dragVisual.fromIndex > dragVisual.overIndex &&
                  index >= dragVisual.overIndex &&
                  index < dragVisual.fromIndex
                ) {
                  dragTransform = `translate(${Math.round(dragVisual.draggedWidth)}px, 0)`;
                }
              }
            }
            return (
              <div
                key={tab.id}
                data-tab-id={tab.id}
                data-ephemeral={isEphemeral ? 'true' : undefined}
                title={tabTooltip}
                role="presentation"
                className={`${isActive ? 'titlebar-tab titlebar-book-tab active' : 'titlebar-tab titlebar-book-tab'}${isEphemeral ? ' ephemeral' : ''}${dragClass}`}
                style={dragTransform !== undefined ? { transform: dragTransform } : undefined}
                onPointerDown={(event) => startTabPointerDrag(event, index)}
                onClickCapture={(event) => {
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false;
                    event.preventDefault();
                    event.stopPropagation();
                  }
                }}
                onMouseDown={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                  }
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    event.stopPropagation();
                    onCloseTab?.(tab.id);
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const triggerBtn = event.currentTarget.querySelector<HTMLElement>('.titlebar-tab-trigger');
                  openContextMenu({
                    x: event.clientX,
                    y: event.clientY,
                    label: t('common.tabs.menuLabel'),
                    restoreFocusTo: triggerBtn,
                    items: [
                      {
                        id: 'tab-close',
                        label: t('common.tabs.close'),
                        shortcut: 'Ctrl+W',
                        onSelect: () => onCloseTab?.(tab.id),
                      },
                      {
                        id: 'tab-close-others',
                        label: t('common.tabs.closeOthers'),
                        disabled: tabs.length <= 1,
                        onSelect: () => onCloseOtherTabs?.(tab.id),
                      },
                      {
                        id: 'tab-close-right',
                        label: t('common.tabs.closeRight'),
                        disabled: index >= tabs.length - 1,
                        onSelect: () => onCloseTabsToRight?.(tab.id),
                      },
                      {
                        id: 'tab-close-all',
                        label: t('common.tabs.closeAll'),
                        onSelect: () => onCloseAllTabs?.(),
                      },
                      ...(ephemeralId !== undefined
                        ? [
                            ...(tab.ephemeral?.hasParentFolder !== false
                              ? [
                                  { kind: 'separator' as const, id: 'tab-sep-details' },
                                  {
                                    id: 'tab-add-folder',
                                    label: t('reader.ephemeral.addFolder'),
                                    onSelect: () => onAddEphemeralFolder?.(ephemeralId),
                                  },
                                ]
                              : []),
                            { kind: 'separator' as const, id: 'tab-sep-file' },
                            {
                              id: 'tab-copy-file',
                              label: t('common.file.copy'),
                              onSelect: () => onCopyEphemeralFile?.(ephemeralId),
                            },
                            {
                              id: 'tab-reveal-file',
                              label: t('common.file.reveal'),
                              onSelect: () => onRevealEphemeralFile?.(ephemeralId),
                            },
                          ]
                        : [
                            { kind: 'separator' as const, id: 'tab-sep-details' },
                            {
                              id: 'tab-book-details',
                              label: t('common.tabs.bookDetails'),
                              onSelect: () => onTabDetails?.(tab, triggerBtn),
                            },
                            { kind: 'separator' as const, id: 'tab-sep-file' },
                            {
                              id: 'tab-copy-file',
                              label: t('common.file.copy'),
                              onSelect: () => onCopyTabFile?.(tab.documentId),
                            },
                            {
                              id: 'tab-reveal-file',
                              label: t('common.file.reveal'),
                              onSelect: () => onRevealTabFile?.(tab.documentId),
                            },
                          ]),
                      { kind: 'separator', id: 'tab-sep-home' },
                      {
                        id: 'tab-go-home',
                        label: t('common.tabs.goHome'),
                        onSelect: () => onSelectTab?.(HOME_TAB_ID),
                      },
                    ],
                  });
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  title={tabTooltip}
                  tabIndex={isActive ? 0 : -1}
                  className="titlebar-tab-trigger"
                  onMouseDown={preventFocusSteal}
                  onClick={() => onSelectTab?.(tab.id)}
                >
                  {isEphemeral ? (
                    <span className="titlebar-tab-badge">{t('common.tabs.ephemeralBadge')}</span>
                  ) : null}
                  <span className="titlebar-tab-title">{tab.title}</span>
                </button>
                <button
                  type="button"
                  className="titlebar-tab-close"
                  aria-label={closeTabLabel}
                  title={closeTabLabel}
                  tabIndex={-1}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    onCloseTab?.(tab.id);
                  }}
                >
                  <svg className="titlebar-tab-close-glyph" viewBox="0 0 10 10" width={9} height={9} fill="none" stroke="currentColor" aria-hidden="true">
                    <path d="M2 2l6 6M8 2l-6 6" />
                  </svg>
                </button>
              </div>
            );
          })}
        </div>
      </div>
      <div className="titlebar-drag" data-tauri-drag-region="" onDoubleClick={onToggleMaximize} />
      <div className="titlebar-controls">
        <button
          type="button"
          id="titlebar-minimize"
          className="titlebar-button"
          aria-label={minLabel}
          title={minLabel}
          onMouseDown={preventFocusSteal}
          onClick={onMinimize}
        >
          <svg className="titlebar-glyph" viewBox="0 0 10 10" width={10} height={10} fill="none" stroke="currentColor" aria-hidden="true">
            <line x1={1} y1={5.5} x2={9} y2={5.5} />
          </svg>
        </button>
        <button
          type="button"
          id="titlebar-maximize"
          className="titlebar-button"
          aria-label={maxLabel}
          title={maxLabel}
          onMouseDown={preventFocusSteal}
          onClick={onToggleMaximize}
        >
          {maximized ? (
            <svg className="titlebar-glyph" viewBox="0 0 10 10" width={10} height={10} fill="none" stroke="currentColor" aria-hidden="true">
              <rect x={1.5} y={3.5} width={5.5} height={5.5} />
              <path d="M3.5 3.5V1.5h5v5H6.5" />
            </svg>
          ) : (
            <svg className="titlebar-glyph" viewBox="0 0 10 10" width={10} height={10} fill="none" stroke="currentColor" aria-hidden="true">
              <rect x={1.5} y={1.5} width={7} height={7} />
            </svg>
          )}
        </button>
        <button
          type="button"
          id="titlebar-close"
          className="titlebar-button close"
          aria-label={closeLabel}
          title={closeLabel}
          onMouseDown={preventFocusSteal}
          onClick={onClose}
        >
          <svg className="titlebar-glyph" viewBox="0 0 10 10" width={10} height={10} fill="none" stroke="currentColor" aria-hidden="true">
            <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" />
          </svg>
        </button>
      </div>
    </div>
  );
});

export interface WindowChrome {
  maximized: boolean;
  fullscreen: boolean;
  minimize(): void;
  toggleMaximize(): void;
  close(): void;
  setFullscreen(next: boolean): Promise<void>;
  toggleFullscreen(): Promise<void>;
}

function hasTauriWindow(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);
}

function hasTauriInvoke(): boolean {
  if (!hasTauriWindow()) {
    return false;
  }
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return typeof internals?.invoke === 'function';
}

/** Synchronizes custom title bar state and actions with the native Tauri window. */
export function useWindowChrome(title: string): WindowChrome {
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreenState] = useState(false);
  const fullscreenRef = useRef(false);
  fullscreenRef.current = fullscreen;

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = title;
    }
    if (hasTauriInvoke()) {
      void invoke('set_window_title', { title }).catch(() => {});
    }
  }, [title]);

  const syncWindowState = useCallback(async () => {
    if (!hasTauriWindow()) {
      return;
    }
    try {
      const win = getCurrentWindow();
      const [isMax, isFull] = await Promise.all([win.isMaximized(), win.isFullscreen()]);
      setMaximized(isMax);
      const domFull = typeof document !== 'undefined' && document.fullscreenElement != null;
      setFullscreenState(isFull || domFull);
    } catch {
      // Ignore during teardown or non-window test harnesses.
    }
  }, []);

  useEffect(() => {
    if (!hasTauriWindow()) {
      return;
    }
    let active = true;
    let unlistenResize: (() => void) | null = null;

    void syncWindowState();

    const win = getCurrentWindow();
    void win
      .onResized(() => {
        if (active) {
          void syncWindowState();
        }
      })
      .then((stop) => {
        if (active) {
          unlistenResize = stop;
        } else {
          stop();
        }
      })
      .catch(() => {});

    const onDomResize = (): void => {
      void syncWindowState();
    };
    window.addEventListener('resize', onDomResize);
    document.addEventListener('fullscreenchange', onDomResize);

    return () => {
      active = false;
      unlistenResize?.();
      window.removeEventListener('resize', onDomResize);
      document.removeEventListener('fullscreenchange', onDomResize);
    };
  }, [syncWindowState]);

  const minimize = useCallback(() => {
    if (!hasTauriWindow()) {
      return;
    }
    void getCurrentWindow()
      .minimize()
      .catch(() => {});
  }, []);

  const toggleMaximize = useCallback(() => {
    if (!hasTauriWindow()) {
      return;
    }
    void getCurrentWindow()
      .toggleMaximize()
      .then(() => syncWindowState())
      .catch(() => {});
  }, [syncWindowState]);

  const close = useCallback(() => {
    if (!hasTauriWindow()) {
      return;
    }
    void getCurrentWindow()
      .close()
      .catch(() => {});
  }, []);

  const setFullscreen = useCallback(async (next: boolean) => {
    if (!hasTauriWindow()) {
      setFullscreenState(next);
      return;
    }
    try {
      await getCurrentWindow().setFullscreen(next);
      setFullscreenState(next);
      const isMax = await getCurrentWindow().isMaximized();
      setMaximized(isMax);
    } catch {
      // Ignore if unavailable.
    }
  }, []);

  const toggleFullscreen = useCallback(async () => {
    await setFullscreen(!fullscreenRef.current);
  }, [setFullscreen]);

  return {
    maximized,
    fullscreen,
    minimize,
    toggleMaximize,
    close,
    setFullscreen,
    toggleFullscreen,
  };
}
