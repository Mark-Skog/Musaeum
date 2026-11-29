import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildEditableMenuItems,
  computeMenuPlacement,
  computeSubmenuPlacement,
  ContextMenu,
  type ContextMenuEntry,
  ContextMenuProvider,
  findEditableTarget,
  TITLEBAR_SAFE_TOP,
} from './ContextMenu';
import { setLocale } from './i18n';

class MiniEvent {
  defaultPrevented = false;
  cancelBubble = false;
  target: unknown = null;
  currentTarget: unknown = null;
  key = '';
  button = 0;
  clientX = 0;
  clientY = 0;
  bubbles = true;

  constructor(
    public readonly type: string,
    init?: Record<string, unknown>,
  ) {
    if (init !== undefined) {
      Object.assign(this, init);
    }
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.cancelBubble = true;
  }
}

class MiniNode {
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDoc | null = null;
  nodeType = 1;
  nodeName = 'DIV';
  listeners = new Map<string, Set<(ev: MiniEvent) => void>>();

  get isConnected(): boolean {
    let cur: MiniNode | null = this;
    while (cur !== null) {
      if (cur.nodeName === '#document') {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode !== null) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument ?? (this as unknown as MiniDoc);
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    this.childNodes = this.childNodes.filter((node) => node !== child);
    child.parentNode = null;
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, refNode: MiniNode | null): T {
    if (child.parentNode !== null) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument ?? (this as unknown as MiniDoc);
    const at = refNode !== null ? this.childNodes.indexOf(refNode) : -1;
    if (at >= 0) {
      this.childNodes.splice(at, 0, child);
    } else {
      this.childNodes.push(child);
    }
    return child;
  }

  contains(other: unknown): boolean {
    let cur = other instanceof MiniNode ? (other as MiniNode | null) : null;
    while (cur !== null) {
      if (cur === this) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  addEventListener(type: string, cb: (ev: MiniEvent) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  removeEventListener(type: string, cb: (ev: MiniEvent) => void): void {
    this.listeners.get(type)?.delete(cb);
  }

  dispatchEvent(ev: MiniEvent): boolean {
    if (ev.target === null) {
      ev.target = this;
    }
    let cur: MiniNode | null = this;
    while (cur !== null) {
      ev.currentTarget = cur;
      for (const cb of [...(cur.listeners.get(ev.type) ?? [])]) {
        cb(ev);
      }
      if (ev.cancelBubble || !ev.bubbles) {
        break;
      }
      cur = cur.parentNode;
    }
    if (!ev.cancelBubble && this.ownerDocument !== null) {
      this.ownerDocument.win.dispatchFromDoc(ev);
    }
    return !ev.defaultPrevented;
  }
}

class MiniText extends MiniNode {
  constructor(public data: string) {
    super();
    this.nodeType = 3;
    this.nodeName = '#text';
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(val: string) {
    this.data = val;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  style: Record<string, unknown> = {};
  attrs = new Map<string, string>();
  offsetWidth = 220;
  offsetHeight = 160;
  isContentEditable = false;

  constructor(tag = 'DIV') {
    super();
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  set id(v: string) {
    this.attrs.set('id', v);
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    this.attrs.set('class', v);
  }

  get textContent(): string {
    let text = '';
    for (const child of this.childNodes) {
      if (child instanceof MiniText) {
        text += child.data;
      } else if (child instanceof MiniElement) {
        text += child.textContent;
      }
    }
    return text;
  }

  set textContent(v: string) {
    this.childNodes = v === '' ? [] : [new MiniText(v)];
  }

  setAttribute(key: string, val: string): void {
    this.attrs.set(key, String(val));
  }

  getAttribute(key: string): string | null {
    return this.attrs.get(key) ?? null;
  }

  removeAttribute(key: string): void {
    this.attrs.delete(key);
  }

  focus(): void {
    if (this.ownerDocument !== null) {
      this.ownerDocument.activeElement = this;
    }
  }

  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    return {
      left: 120,
      top: 140,
      right: 120 + this.offsetWidth,
      bottom: 140 + 28,
      width: this.offsetWidth,
      height: this.offsetHeight,
    };
  }

  private matchesSimple(sel: string): boolean {
    const trimmed = sel.trim();
    if (trimmed === '*') return true;
    if (trimmed.startsWith('.')) {
      return this.className.split(/\s+/).includes(trimmed.slice(1));
    }
    if (trimmed.startsWith('[role="') && trimmed.endsWith('"]')) {
      return this.getAttribute('role') === trimmed.slice(7, -2);
    }
    if (trimmed === '[contenteditable]') {
      return this.attrs.has('contenteditable') || this.isContentEditable;
    }
    return this.tagName.toLowerCase() === trimmed.toLowerCase();
  }

  matches(selector: string): boolean {
    return selector.split(',').some((part) => this.matchesSimple(part));
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniNode | null = this;
    while (cur !== null) {
      if (cur instanceof MiniElement && cur.matches(selector)) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const visit = (node: MiniNode): void => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.matches(selector)) {
            out.push(child);
          }
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MiniInputElement extends MiniElement {
  private _value = '';
  disabled = false;
  readOnly = false;
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;

  constructor(tag = 'INPUT') {
    super(tag);
  }

  get type(): string {
    return (this.getAttribute('type') ?? 'text').toLowerCase();
  }
  set type(val: string) {
    this.setAttribute('type', val);
  }

  get value(): string {
    return this._value;
  }
  set value(val: string) {
    this._value = String(val);
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  select(): void {
    this.selectionStart = 0;
    this.selectionEnd = this._value.length;
  }
}

class MiniTextAreaElement extends MiniInputElement {
  constructor() {
    super('TEXTAREA');
  }
}

class MiniIFrameElement extends MiniElement {
  constructor() {
    super('IFRAME');
  }
}

class MiniWindow {
  innerWidth = 1280;
  innerHeight = 800;
  listeners = new Map<string, Set<(ev: MiniEvent) => void>>();

  addEventListener(type: string, cb: (ev: MiniEvent) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  removeEventListener(type: string, cb: (ev: MiniEvent) => void): void {
    this.listeners.get(type)?.delete(cb);
  }

  dispatchFromDoc(ev: MiniEvent): void {
    for (const cb of [...(this.listeners.get(ev.type) ?? [])]) {
      cb(ev);
    }
  }

  getSelection(): { toString(): string } {
    return { toString: () => '' };
  }

  setTimeout = setTimeout.bind(globalThis);
  clearTimeout = clearTimeout.bind(globalThis);
}

class MiniDoc extends MiniNode {
  body: MiniElement;
  documentElement: MiniElement;
  activeElement: MiniElement | null = null;
  win = new MiniWindow();
  defaultView: unknown = null;

  constructor() {
    super();
    this.nodeType = 9;
    this.nodeName = '#document';
    this.ownerDocument = this;
    this.defaultView = this.win;
    this.documentElement = new MiniElement('HTML');
    this.body = new MiniElement('BODY');
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniElement {
    const upper = tag.toUpperCase();
    const el =
      upper === 'INPUT'
        ? new MiniInputElement('INPUT')
        : upper === 'TEXTAREA'
          ? new MiniTextAreaElement()
          : new MiniElement(upper);
    el.ownerDocument = this;
    return el;
  }

  createTextNode(text: string): MiniText {
    const node = new MiniText(text);
    node.ownerDocument = this;
    return node;
  }
}

function installMiniDom(): { doc: MiniDoc; win: MiniWindow } {
  const doc = new MiniDoc();
  const win = doc.win;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('Node', MiniNode);
  vi.stubGlobal('Element', MiniElement);
  vi.stubGlobal('HTMLElement', MiniElement);
  vi.stubGlobal('HTMLInputElement', MiniInputElement);
  vi.stubGlobal('HTMLTextAreaElement', MiniTextAreaElement);
  vi.stubGlobal('HTMLIFrameElement', MiniIFrameElement);
  vi.stubGlobal('SVGElement', MiniElement);
  vi.stubGlobal('Event', MiniEvent);
  vi.stubGlobal('document', doc);
  vi.stubGlobal(
    'window',
    Object.assign(win, {
      document: doc,
      HTMLElement: MiniElement,
      HTMLInputElement: MiniInputElement,
      HTMLTextAreaElement: MiniTextAreaElement,
      HTMLIFrameElement: MiniIFrameElement,
      SVGElement: MiniElement,
      Element: MiniElement,
      Node: MiniNode,
    }),
  );
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  return { doc, win };
}

function dispatchReactKey(target: MiniElement, key: string): void {
  const reactPropsKey = Object.keys(target).find((k) => k.startsWith('__reactProps$'));
  const props = reactPropsKey !== undefined ? (target as unknown as Record<string, unknown>)[reactPropsKey] as Record<string, unknown> : undefined;
  const ev = new MiniEvent('keydown', { key, target, currentTarget: target });
  if (typeof props?.onKeyDown === 'function') {
    (props.onKeyDown as (e: MiniEvent) => void)(ev);
    return;
  }
  let cur: MiniNode | null = target.parentNode;
  while (cur !== null) {
    if (cur instanceof MiniElement) {
      const pk = Object.keys(cur).find((k) => k.startsWith('__reactProps$'));
      const p = pk !== undefined ? (cur as unknown as Record<string, unknown>)[pk] as Record<string, unknown> : undefined;
      if (typeof p?.onKeyDown === 'function') {
        (p.onKeyDown as (e: MiniEvent) => void)(ev);
        return;
      }
    }
    cur = cur.parentNode;
  }
}

function dispatchReactClick(target: MiniElement): void {
  const reactPropsKey = Object.keys(target).find((k) => k.startsWith('__reactProps$'));
  const props = reactPropsKey !== undefined ? (target as unknown as Record<string, unknown>)[reactPropsKey] as Record<string, unknown> : undefined;
  const ev = new MiniEvent('click', { target, currentTarget: target });
  if (typeof props?.onClick === 'function') {
    (props.onClick as (e: MiniEvent) => void)(ev);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale('pt-BR');
});

describe('ContextMenu geometry and clamping', () => {
  it('clamps below TitleBar height (40px) and flips horizontally and vertically near viewport edges', () => {
    const topClamped = computeMenuPlacement(2, 12, 220, 180, 1280, 800, TITLEBAR_SAFE_TOP);
    expect(topClamped.left).toBe(6);
    expect(topClamped.top).toBe(46);
    expect(topClamped.flippedX).toBe(false);
    expect(topClamped.flippedY).toBe(false);

    const bottomRight = computeMenuPlacement(1200, 740, 220, 180, 1280, 800, TITLEBAR_SAFE_TOP);
    expect(bottomRight.flippedX).toBe(true);
    expect(bottomRight.flippedY).toBe(true);
    expect(bottomRight.left).toBe(980);
    expect(bottomRight.top).toBe(560);

    const sub = computeSubmenuPlacement(
      { left: 960, right: 1180, top: 680, bottom: 708 },
      200,
      160,
      1280,
      800,
      TITLEBAR_SAFE_TOP,
    );
    expect(sub.flippedX).toBe(true);
    expect(sub.left).toBe(762);
    expect(sub.top).toBe(634);
  });
});

describe('ContextMenu keyboard navigation, cascading submenus, and focus restoration', () => {
  it('navigates items with ArrowDown/End, opens/closes submenus with ArrowRight/ArrowLeft, and restores focus on Escape', async () => {
    const { doc } = installMiniDom();
    const host = doc.createElement('DIV');
    doc.body.appendChild(host);
    const trigger = doc.createElement('BUTTON');
    trigger.textContent = 'Livro';
    doc.body.appendChild(trigger);
    trigger.focus();

    const onOpen = vi.fn();
    const onRateFive = vi.fn();
    const onDisabled = vi.fn();
    const onClose = vi.fn();

    const items: ContextMenuEntry[] = [
      { id: 'open', label: 'Abrir', onSelect: onOpen },
      { id: 'disabled', label: 'Indisponível', disabled: true, onSelect: onDisabled },
      { kind: 'separator', id: 'sep-1' },
      {
        kind: 'submenu',
        id: 'rating',
        label: 'Avaliação',
        items: [
          { id: 'r-4', label: '4 estrelas', onSelect: () => {} },
          { id: 'r-5', label: '5 estrelas', checked: true, onSelect: onRateFive },
        ],
      },
    ];

    const root = createRoot(host as unknown as Element);
    await act(async () => {
      root.render(
        <ContextMenu
          request={{
            x: 120,
            y: 140,
            label: 'Ações do livro',
            items,
            restoreFocusTo: trigger as unknown as HTMLElement,
          }}
          onClose={onClose}
        />,
      );
    });

    const menus = doc.body.querySelectorAll('[role="menu"]');
    expect(menus).toHaveLength(1);
    const rootMenuItems = menus[0].querySelectorAll('[role="menuitem"]');
    expect(rootMenuItems).toHaveLength(3);
    expect(doc.activeElement).toBe(rootMenuItems[0]);

    // Disabled item ignores click
    await act(async () => {
      dispatchReactClick(rootMenuItems[1]);
    });
    expect(onDisabled).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // ArrowDown skips disabled item and separator -> focuses Avaliação submenu item
    await act(async () => {
      dispatchReactKey(menus[0], 'ArrowDown');
    });
    expect(doc.activeElement).toBe(rootMenuItems[2]);

    // ArrowRight opens submenu and focuses its first enabled item ("4 estrelas")
    await act(async () => {
      dispatchReactKey(menus[0], 'ArrowRight');
    });
    const openMenus = doc.body.querySelectorAll('[role="menu"]');
    expect(openMenus).toHaveLength(2);
    const subItems = openMenus[1].querySelectorAll('[role="menuitem"]');
    expect(subItems).toHaveLength(2);
    expect(doc.activeElement).toBe(subItems[0]);

    // End jumps to "5 estrelas"; ArrowLeft closes submenu and restores focus to Avaliação
    await act(async () => {
      dispatchReactKey(openMenus[1], 'End');
    });
    expect(doc.activeElement).toBe(subItems[1]);

    await act(async () => {
      dispatchReactKey(openMenus[1], 'ArrowLeft');
    });
    expect(doc.body.querySelectorAll('[role="menu"]')).toHaveLength(1);
    expect(doc.activeElement).toBe(rootMenuItems[2]);

    // Reopen submenu with Enter, ArrowDown to "5 estrelas", Enter to activate
    await act(async () => {
      dispatchReactKey(menus[0], 'Enter');
    });
    const subMenuAgain = doc.body.querySelectorAll('[role="menu"]')[1];
    await act(async () => {
      dispatchReactKey(subMenuAgain, 'ArrowDown');
    });
    await act(async () => {
      dispatchReactKey(subMenuAgain, 'Enter');
    });
    expect(onRateFive).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape closes and restores focus to trigger
    onClose.mockClear();
    await act(async () => {
      dispatchReactKey(doc.body.querySelectorAll('[role="menu"]')[0], 'Escape');
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(trigger);

    await act(async () => {
      root.unmount();
    });
  });
});

describe('Editable field context menu support', () => {
  it('builds localized Cut / Copy / Paste / Select all actions respecting selection, readOnly, and password inputs', async () => {
    const { doc } = installMiniDom();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const readText = vi.fn().mockResolvedValue('Novo texto');
    vi.stubGlobal('navigator', { clipboard: { writeText, readText } });

    const host = doc.createElement('DIV');
    doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    await act(async () => {
      root.render(
        <ContextMenuProvider>
          <input id="search-box" defaultValue="Machado de Assis" />
        </ContextMenuProvider>,
      );
    });

    const input = doc.body.querySelector('input') as unknown as MiniInputElement;
    expect(findEditableTarget(input as unknown as EventTarget)).toBe(input);
    input.value = 'Machado de Assis';
    input.setSelectionRange(0, 7);

    // Right-click on input opens ContextMenuProvider's editable menu
    await act(async () => {
      const ev = new MiniEvent('contextmenu', { clientX: 80, clientY: 95, target: input });
      input.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
    });

    const menu = doc.body.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    const renderedItems = menu!.querySelectorAll('[role="menuitem"]');
    expect(renderedItems.map((el) => el.textContent)).toEqual([
      'RecortarCtrl+X',
      'CopiarCtrl+C',
      'ColarCtrl+V',
      'Selecionar tudoCtrl+A',
    ]);

    // Trigger Cut -> copies "Machado" and updates input value
    await act(async () => {
      dispatchReactClick(renderedItems[0]);
    });
    expect(writeText).toHaveBeenCalledWith('Machado');
    expect(input.value).toBe(' de Assis');

    // Verify readOnly and password restrictions via buildEditableMenuItems
    const roInput = doc.createElement('INPUT') as MiniInputElement;
    roInput.value = 'Fixo';
    roInput.readOnly = true;
    roInput.setSelectionRange(0, 0);
    const roItems = buildEditableMenuItems(roInput as unknown as HTMLElement).filter(
      (i) => i.kind !== 'separator',
    );
    expect(roItems.map((i) => i.disabled)).toEqual([true, true, true, false]);

    const pwInput = doc.createElement('INPUT') as MiniInputElement;
    pwInput.type = 'password';
    pwInput.value = 'segredo';
    pwInput.setSelectionRange(0, 4);
    const pwItems = buildEditableMenuItems(pwInput as unknown as HTMLElement).filter(
      (i) => i.kind !== 'separator',
    );
    expect(pwItems.map((i) => i.disabled)).toEqual([true, true, false, false]);

    await act(async () => {
      root.unmount();
    });
  });
});
