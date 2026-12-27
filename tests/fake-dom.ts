/**
 * Minimal fake DOM that executes the shipped in-page reader/perform
 * sources (`READER_SOURCE`, `PERFORM_SOURCE`) under `bun test`, where
 * no DOM exists. Only the surface those two sources touch is modeled:
 * element tree, attributes, events (recorded in a shared ordered log),
 * focus, click, caret/selection, `setRangeText`, `execCommand`.
 * This runs the real source strings, not a reimplementation.
 */

const rootNodes = new WeakMap<object, ReturnType<FakeEl["getRootNode"]>>();

export class FakeEvent {
  readonly type: string;
  readonly key?: string;
  readonly code?: string;
  readonly keyCode: number;
  readonly charCode: number;
  readonly which: number;
  readonly bubbles: boolean;
  readonly relatedTarget?: unknown;
  readonly data?: unknown;
  readonly inputType?: string;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly clientX: number;
  readonly clientY: number;
  readonly view: unknown;
  readonly composed: boolean;
  readonly detail: number;
  readonly cancelable: boolean;
  readonly buttons: number;
  readonly button: number;
  readonly pressure: number;
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  defaultPrevented = false;
  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    if (typeof init.key === "string") this.key = init.key;
    if (typeof init.code === "string") this.code = init.code;
    this.keyCode = Number(init.keyCode ?? 0);
    this.charCode = Number(init.charCode ?? 0);
    this.which = Number(init.which ?? 0);
    this.bubbles = init.bubbles === true;
    if ("relatedTarget" in init) this.relatedTarget = init.relatedTarget;
    if ("data" in init) this.data = init.data;
    if (typeof init.inputType === "string") this.inputType = init.inputType;
    this.ctrlKey = init.ctrlKey === true;
    this.shiftKey = init.shiftKey === true;
    this.altKey = init.altKey === true;
    this.metaKey = init.metaKey === true;
    this.clientX = typeof init.clientX === "number" ? init.clientX : 0;
    this.clientY = typeof init.clientY === "number" ? init.clientY : 0;
    this.view = init.view ?? null;
    this.composed = init.composed === true;
    this.detail = typeof init.detail === "number" ? init.detail : 0;
    this.cancelable = init.cancelable === true;
    this.buttons = Number(init.buttons ?? 0);
    this.button = Number(init.button ?? 0);
    this.pressure = Number(init.pressure ?? 0);
    this.pointerId = Number(init.pointerId ?? 0);
    this.pointerType = String(init.pointerType ?? "");
    this.isPrimary = init.isPrimary === true;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

/** A fake `Window`: event constructors distinct per instance, so a
 *  test can prove an event was built from an element's own window
 *  and not the host's (cross-realm dispatch). */
export interface FakeWindowLike {
  readonly HTMLInputElement: new (...args: never[]) => unknown;
  readonly HTMLTextAreaElement: new (...args: never[]) => unknown;
  KeyboardEvent: typeof FakeEvent;
  MouseEvent: typeof FakeEvent;
  PointerEvent: typeof FakeEvent;
  InputEvent: typeof FakeEvent;
  FocusEvent: typeof FakeEvent;
  Event: typeof FakeEvent;
  frameElement: unknown;
  innerWidth: number;
  innerHeight: number;
  getComputedStyle: (el?: FakeEl) => {
    display: string;
    visibility: string;
    opacity: string;
    overflowX: string;
    overflowY: string;
    paddingLeft: string;
    paddingTop: string;
  };
}

function visibilityOf(el: FakeEl | null | undefined): string {
  return el ? (el.visibility ?? visibilityOf(el.parentElement)) : "visible";
}

export function makeFakeWindow(): FakeWindowLike {
  class FrameKeyboardEvent extends FakeEvent {}
  class FrameMouseEvent extends FakeEvent {}
  class FramePointerEvent extends FakeEvent {}
  class FrameInputEvent extends FakeEvent {}
  class FrameFocusEvent extends FakeEvent {}
  class FrameEvent extends FakeEvent {}
  const window: FakeWindowLike = {
    HTMLInputElement: fieldClass(),
    HTMLTextAreaElement: fieldClass(),
    KeyboardEvent: FrameKeyboardEvent,
    MouseEvent: FrameMouseEvent,
    PointerEvent: FramePointerEvent,
    InputEvent: FrameInputEvent,
    FocusEvent: FrameFocusEvent,
    Event: FrameEvent,
    frameElement: null,
    innerWidth: 800,
    innerHeight: 600,
    getComputedStyle: (el) => styleIn(window, el),
  };
  return window;
}

/** A field class of one window. It refuses the fields of any other. */
function fieldClass(): new () => unknown {
  class Field {}
  Object.defineProperty(Field.prototype, "value", {
    set(this: FakeEl, value: string) {
      const { HTMLInputElement, HTMLTextAreaElement } = this.ownerDocument!
        .defaultView as FakeWindowLike;
      if (Field !== HTMLInputElement && Field !== HTMLTextAreaElement) {
        throw new TypeError("a field of another window");
      }
      this.value = value;
    },
  });
  return Field;
}

/** An element of another window has no style: a test sees whose window was asked. */
function styleIn(window: unknown, el: FakeEl | undefined): ReturnType<FakeWindowLike["getComputedStyle"]> {
  const own = el === undefined || el.ownerDocument?.defaultView === window;
  const of = (value: string) => (own ? value : "");
  const [overflowX = "visible", overflowY = overflowX] = el?.overflow.split(" ") ?? [];
  return {
    display: of(el?.display ?? "block"),
    visibility: of(visibilityOf(el)),
    opacity: of(el?.style.getPropertyValue("opacity") || (el?.opacity ?? "1")),
    overflowX: of(overflowX),
    overflowY: of(overflowY),
    paddingLeft: of(`${el?.padding ?? 0}px`),
    paddingTop: of(`${el?.padding ?? 0}px`),
  };
}

/** The inline style of an element: what it is given, one property at a time. */
class FakeStyle {
  readonly #given = new Map<string, { value: string; priority: string }>();
  get cssText(): string {
    return [...this.#given].map(([name, { value, priority }]) => `${name}: ${value}${priority && ` !${priority}`};`).join(" ");
  }
  set cssText(css: string) {
    this.#given.clear();
    for (const [, name, value, priority = ""] of css.matchAll(/([\w-]+): ([^;!]+?)(?: !(\w+))?;/g)) {
      this.setProperty(name!, value!, priority);
    }
  }
  setProperty(name: string, value: string, priority = ""): void {
    this.#given.set(name, { value, priority });
  }
  removeProperty(name: string): void {
    this.#given.delete(name);
  }
  getPropertyValue(name: string): string {
    return this.#given.get(name)?.value ?? "";
  }
  getPropertyPriority(name: string): string {
    return this.#given.get(name)?.priority ?? "";
  }
  [Symbol.iterator](): Iterator<string> {
    return this.#given.keys();
  }
}

/** Minimal stand-in for a `Document` (host or a same-origin frame's). */
export interface FakeDocumentLike {
  documentElement: FakeEl;
  scrollingElement: FakeEl;
  body: FakeEl;
  activeElement: FakeEl | null;
  title: string;
  defaultView?: unknown;
  querySelector: (selector: string) => unknown;
  getElementById: (id: string) => unknown;
  elementFromPoint: (x: number, y: number) => FakeEl | null;
  execCommand?: (command: string, _ui?: boolean, value?: unknown) => boolean;
  execCommandCalls?: Array<{ command: string; value: unknown }>;
  execCommandResult?: boolean;
  frameElement?: unknown;
}

export interface FakeFrameDocumentLike extends FakeDocumentLike {
  defaultView: FakeWindowLike;
  execCommandCalls: Array<{ command: string; value: unknown }>;
  execCommandResult: boolean;
  execCommand: (command: string, _ui?: boolean, value?: unknown) => boolean;
}

/** Writes what a script selects, and that it says so, among the commands. */
function keepSelection(doc: { defaultView?: unknown; execCommandCalls: Array<{ command: string; value: unknown }> }): void {
  const add = (command: string, value: unknown) => doc.execCommandCalls.push({ command, value });
  Object.assign(doc.defaultView as object, {
    addEventListener: () => {},
    removeEventListener: () => {},
    getSelection: () => ({ isCollapsed: true, selectAllChildren: (node: unknown) => add("selectAllChildren", node) }),
  });
  Object.assign(doc, { dispatchEvent: (event: FakeEvent) => add(event.type, null) > 0, hasFocus: () => true });
}

/** A same-origin frame document with its OWN window (distinct event
 *  constructors, `frameElement` set by `attachFrameDocument`) and its
 *  own recording `execCommand` — never the host document's. */
export function makeFakeFrameDocument(
  log: string[],
  title = "Guest",
): FakeFrameDocumentLike {
  const documentElement = new FakeEl("html", log);
  const body = new FakeEl("body", log);
  documentElement.append(body);
  const doc: FakeFrameDocumentLike = {
    documentElement,
    scrollingElement: documentElement,
    body,
    activeElement: null,
    title,
    defaultView: makeFakeWindow(),
    querySelector: () => null,
    getElementById: () => null,
    elementFromPoint: (x, y) => elementFromPoint(doc, x, y),
    execCommandCalls: [],
    execCommandResult: true,
    execCommand(command: string, _ui?: boolean, value?: unknown): boolean {
      this.execCommandCalls.push({ command, value });
      return this.execCommandResult;
    },
  };
  documentElement.ownerDocument = doc;
  body.ownerDocument = doc;
  keepSelection(doc);
  return doc;
}

/** Link an iframe element to its frame document the way a browser
 *  does: `contentDocument` on the host element, `defaultView.frameElement`
 *  back to it from the frame's own window. */
export function attachFrameDocument(
  frame: FakeEl,
  doc: FakeFrameDocumentLike,
): FakeEl {
  frame.contentDocument = doc;
  doc.defaultView.frameElement = frame;
  return frame;
}

/** Shape of a WAAPI/CSS animation as read by the in-page sources:
 *  `playState`, a CSS transition's `transitionProperty`, and
 *  `effect.getKeyframes()` keyframe opacity values. */
export interface FakeAnimationLike {
  playState?: string;
  transitionProperty?: string;
  effect?: {
    getKeyframes?: () => Array<Record<string, unknown>>;
  } | null;
}

interface FakeElOptions {
  readonly attrs?: Record<string, string>;
  readonly contentDocument?: unknown;
  readonly ownerDocument?: FakeDocumentLike;
  readonly rect?: { x: number; y: number; width: number; height: number };
  readonly value?: string;
  readonly tabIndex?: number;
  /** The form its `form` attribute names, when it is outside of it. */
  readonly form?: FakeEl;
  readonly isContentEditable?: boolean;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly inert?: boolean;
  readonly display?: string;
  readonly visibility?: string;
  readonly opacity?: string;
  readonly overflow?: string;
  readonly scrollHeight?: number;
  readonly clientHeight?: number;
  readonly scrollWidth?: number;
  readonly clientWidth?: number;
  readonly animations?: FakeAnimationLike[];
}

interface FakeShadowRoot {
  readonly host: FakeEl;
  readonly children: FakeEl[];
  activeElement: FakeEl | null;
  fullscreenElement?: FakeEl | null;
}

const INPUT_TYPES = new Set(
  ("button checkbox color date datetime-local email file hidden image month number" +
    " password radio range reset search submit tel text time url week").split(" "),
);

export const FOCUS_EVENTS = ["focus", "focusin", "blur", "focusout"] as const;

export class FakeEl {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly style = new FakeStyle();
  children: FakeEl[] = [];
  readonly childNodes: Array<FakeEl | { nodeType: 3; textContent: string }> =
    [];
  parentElement: FakeEl | null = null;
  shadowRoot: FakeShadowRoot | null = null;
  assignedSlot: FakeEl | null = null;
  /** The shadow root this element is directly in. */
  #inShadow: FakeShadowRoot | null = null;
  readonly #attrs = new Map<string, string>();
  readonly #log: string[];
  value: string;
  tabIndex: number;
  isContentEditable: boolean;
  disabled: boolean;
  readonly form: FakeEl | null;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  /** Same-origin frame document, or null (cross-origin/sandboxed). */
  contentDocument: unknown;
  /** The host document unless the test names a frame's. */
  ownerDocument: FakeDocumentLike | undefined;
  readonly #rect: { x: number; y: number; width: number; height: number } | undefined;
  checked = false;
  clickCount = 0;
  readonly scrollIntoViewCalls: unknown[] = [];
  /** Moves the element, or its frame, when the page has to scroll to it. */
  onScrollIntoView: () => void = () => {};
  clientLeft = 0;
  clientTop = 0;
  /** The size without transforms, rounded; as drawn when not set. */
  layout: { width: number; height: number } | undefined;
  padding = 0;
  /** A dialog opened with `showModal()`. */
  modal = false;
  /** In fullscreen: see `enterFullscreen`. */
  fullscreen = false;
  /** Whether the pointer can touch it, also for what is in it that says nothing. */
  pointerEvents: "auto" | "none" | undefined;
  /** An element opened with `showPopover()`. */
  popoverOpen = false;
  /** The boxes of an element broken over several lines; one box by default. */
  clientRects: Array<{ x: number; y: number; width: number; height: number }> | undefined;
  readonly dispatched: FakeEvent[] = [];
  submitCount = 0;
  hidden: boolean;
  inert: boolean;
  display: string;
  /** Inherited when not set. */
  visibility: string | undefined;
  opacity: string;
  /** One value for both axes, or the horizontal one and the vertical one. */
  overflow: string;
  scrollHeight: number;
  clientHeight: number;
  scrollWidth: number;
  clientWidth: number;
  animations: FakeAnimationLike[];
  scrollTop = 0;
  scrollLeft = 0;
  readonly scrollByCalls: Array<{ top?: number; left?: number }> = [];
  handlers: Record<string, (event: FakeEvent) => void> = {};
  readonly listeners: Record<string, Array<(event: FakeEvent) => void>> = {};

  /** Those of `listeners` that also hear what an element inside is sent. */
  readonly #capturing = new WeakSet<(event: FakeEvent) => void>();

  addEventListener(type: string, fn: (event: FakeEvent) => void, capture = false): void {
    const list = this.listeners[type] ?? [];
    list.push(fn);
    this.listeners[type] = list;
    if (capture) this.#capturing.add(fn);
  }

  /** Browser-like: one that was added to capture is only removed as such. */
  removeEventListener(type: string, fn: (event: FakeEvent) => void, capture = false): void {
    const list = this.listeners[type];
    if (!list || this.#capturing.has(fn) !== capture) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  #hasTabIndexAttr: boolean;

  constructor(
    tagName: string,
    log: string[],
    options: FakeElOptions = {},
  ) {
    this.tagName = tagName.toUpperCase();
    this.#log = log;
    for (const [k, v] of Object.entries(options.attrs ?? {})) {
      this.#attrs.set(k, v);
    }
    this.value = options.value ?? "";
    this.form = options.form ?? null;
    const natural =
      this.tagName === "BUTTON" ||
      this.tagName === "INPUT" ||
      this.tagName === "TEXTAREA" ||
      this.tagName === "SELECT" ||
      this.tagName === "SUMMARY" ||
      (this.tagName === "A" && this.#attrs.has("href"));
    this.tabIndex = options.tabIndex ?? (natural ? 0 : -1);
    this.isContentEditable = options.isContentEditable ?? false;
    this.disabled = options.disabled ?? false;
    this.hidden = options.hidden ?? this.#attrs.has("hidden");
    this.inert = options.inert ?? this.#attrs.has("inert");
    this.display = options.display ?? "block";
    this.visibility = options.visibility;
    this.opacity = options.opacity ?? "1";
    this.overflow = options.overflow ?? "visible";
    this.scrollHeight = options.scrollHeight ?? 0;
    this.clientHeight = options.clientHeight ?? 0;
    this.scrollWidth = options.scrollWidth ?? 0;
    this.clientWidth = options.clientWidth ?? 0;
    this.animations = options.animations ?? [];
    this.#hasTabIndexAttr =
      options.tabIndex !== undefined || this.#attrs.has("tabindex");
    this.contentDocument = options.contentDocument ?? null;
    this.ownerDocument =
      options.ownerDocument ?? (globalThis as unknown as { document?: FakeDocumentLike }).document;
    this.#rect = options.rect;
  }

  /** Browser-like: false inside a hidden/display:none subtree. */
  checkVisibility(): boolean {
    let cur: FakeEl | null = this;
    while (cur !== null) {
      if (cur.hidden === true || cur.display === "none") return false;
      cur = cur.parentElement;
    }
    return true;
  }

  /** WAAPI surface: the animations currently affecting this element. */
  getAnimations(): FakeAnimationLike[] {
    return this.animations.slice();
  }

  /** The type in effect, whatever the attribute says. */
  get type(): string | undefined {
    const type = (this.getAttribute("type") ?? "").toLowerCase();
    if (this.tagName === "BUTTON") return /^(reset|button)$/.test(type) ? type : "submit";
    if (this.tagName !== "INPUT") return undefined;
    return INPUT_TYPES.has(type) ? type : "text";
  }

  get localName(): string {
    return this.tagName.toLowerCase();
  }

  get id(): string {
    return this.#attrs.get("id") ?? "";
  }

  get textContent(): string {
    let out = "";
    for (const node of this.childNodes) {
      out += node.textContent;
    }
    return out;
  }

  set textContent(value: string) {
    // Browser-like: setting textContent replaces every child with a
    // single text node (none for ""). A getter-only fake made a
    // `textContent = ''` wipe a silent no-op in evaluated sources,
    // so no test could detect the wipe returning.
    for (const node of this.childNodes) {
      if (node instanceof FakeEl) node.parentElement = null;
    }
    this.childNodes.length = 0;
    this.children.length = 0;
    if (value) this.childNodes.push({ nodeType: 3, textContent: value });
  }

  getAttribute(name: string): string | null {
    return this.#attrs.has(name) ? (this.#attrs.get(name) as string) : null;
  }

  hasAttribute(name: string): boolean {
    return this.#attrs.has(name);
  }

  setAttribute(name: string, value: string): void {
    this.#attrs.set(name, value);
    if (name === "tabindex") this.#hasTabIndexAttr = true;
  }

  removeAttribute(name: string): void {
    this.#attrs.delete(name);
  }

  append(child: FakeEl): FakeEl {
    child.parentElement = this;
    this.children.push(child);
    this.childNodes.push(child);
    return child;
  }

  /** Puts `child` in the shadow root of this element. */
  appendToShadow(child: FakeEl): FakeEl {
    this.shadowRoot ??= { host: this, children: [], activeElement: null };
    this.shadowRoot.children.push(child);
    child.#inShadow = this.shadowRoot;
    return child;
  }

  appendText(text: string): void {
    this.childNodes.push({ nodeType: 3, textContent: text });
  }

  stamp(id: string): this {
    (this as unknown as Record<symbol, string>)[
      Symbol.for("e2e.observation.ref")
    ] = id;
    return this;
  }

  dispatchEvent(event: FakeEvent): boolean {
    this.#log.push(
      `${this.tagName}:${event.type}${event.key ? `:${event.key}` : ""}`,
    );
    this.dispatched.push(event);
    const handler = this.handlers[event.type];
    if (handler) handler(event);
    const listeners = this.listeners[event.type];
    if (listeners) {
      for (const fn of listeners.slice()) fn(event);
    }
    if (event.type === "click" && !event.defaultPrevented) this.#activate();
    return !event.defaultPrevented;
  }

  /**
   * The focus events the webview sends by itself. By default all four, as any
   * webview in the window that is active. They are not in the log, which has
   * what the script sends.
   */
  static focusEvents: readonly string[] = FOCUS_EVENTS;

  #webviewSends(...types: string[]): void {
    for (const type of types) {
      if (!FakeEl.focusEvents.includes(type)) continue;
      const event = new FakeEvent(type);
      // On the way in, then the element, then the way out, which only the two
      // that bubble have. A host hears what is in its shadow root as its own.
      const outside: FakeEl[] = [];
      const targets: FakeEl[] = [this];
      for (let at: FakeEl = this; ; ) {
        const host = at.#inShadow?.host;
        const next = at.parentElement ?? host;
        if (!next) break;
        (at.parentElement ? outside : targets).push(next);
        at = next;
      }
      const tell = (el: FakeEl, isHeard: (fn: (event: FakeEvent) => void) => boolean) => {
        for (const fn of (el.listeners[type] ?? []).filter(isHeard)) fn(event);
      };
      for (const el of outside.toReversed()) tell(el, (fn) => el.#capturing.has(fn));
      for (const el of targets) {
        el.handlers[type]?.(event);
        tell(el, () => true);
      }
      if (type !== "focusin" && type !== "focusout") continue;
      for (const el of outside) {
        el.handlers[type]?.(event);
        tell(el, (fn) => !el.#capturing.has(fn));
      }
    }
  }

  blur(): void {
    const doc =
      this.ownerDocument ??
      (
        globalThis as unknown as {
          document: { activeElement: FakeEl | null; body: FakeEl };
        }
      ).document;
    if (doc.activeElement !== this) return;
    doc.activeElement = doc.body;
    this.#webviewSends("blur", "focusout");
  }

  scrollBy(opts: { top?: number; left?: number }): void {
    this.scrollByCalls.push({ top: opts.top, left: opts.left });
    const maxTop = Math.max(0, this.scrollHeight - this.clientHeight);
    const maxLeft = Math.max(0, this.scrollWidth - this.clientWidth);
    this.scrollTop = Math.min(
      maxTop,
      Math.max(0, this.scrollTop + (opts.top ?? 0)),
    );
    this.scrollLeft = Math.min(
      maxLeft,
      Math.max(0, this.scrollLeft + (opts.left ?? 0)),
    );
  }

  scrollIntoView(options?: unknown): void {
    this.scrollIntoViewCalls.push(options);
    this.onScrollIntoView();
  }

  readonly focusCalls: unknown[] = [];
  focus(options?: unknown): void {
    this.focusCalls.push(options);
    // Browser-like: focus() is a no-op for elements that are not
    // focusable (a plain div without tabindex, a disabled control).
    if (this.matches(":disabled")) return;
    const natural =
      this.tagName === "BUTTON" ||
      this.tagName === "INPUT" ||
      this.tagName === "TEXTAREA" ||
      this.tagName === "SELECT" ||
      this.tagName === "SUMMARY" ||
      (this.tagName === "A" && this.#attrs.has("href"));
    if (!natural && !this.isContentEditable && !this.#hasTabIndexAttr) return;
    const doc =
      this.ownerDocument ??
      (globalThis as { document: { activeElement: FakeEl | null } }).document;
    const prev = doc.activeElement;
    // Each root names the element that has the focus, or the host around it.
    let holder: FakeEl = this;
    for (let root = this.#root(); root; root = holder.#root()) {
      root.activeElement = holder;
      holder = root.host;
    }
    doc.activeElement = holder;
    if (prev === this) return;
    if (prev) prev.#webviewSends("blur", "focusout");
    // A page that passed the focus on in between ends the rest.
    for (const type of ["focus", "focusin"]) {
      if (doc.activeElement === holder) this.#webviewSends(type);
    }
  }

  /** Browser-like: a control disabled by its fieldset ignores it. */
  click(): void {
    if (this.matches(":disabled")) return;
    this.#log.push(`${this.tagName}:click`);
    this.#activate();
  }

  matches(selector: string): boolean {
    if (selector === ":modal") return this.modal;
    if (selector === ":popover-open") return this.popoverOpen;
    if (selector === ":fullscreen") return this.fullscreen;
    if (selector === "optgroup[disabled] option, fieldset[disabled] > :not(legend:first-of-type) *") return this.#isIn("optgroup") || this.#isIn("fieldset");
    if (selector !== ":disabled") throw new Error(`not modeled: ${selector}`);
    return this.disabled || (/^(BUTTON|FIELDSET|INPUT|SELECT|TEXTAREA)$/.test(this.tagName) && this.#isIn("fieldset"));
  }

  /** In one that is disabled. What is in the first legend of a fieldset is not. */
  #isIn(tag: "fieldset" | "optgroup"): boolean {
    for (let child: FakeEl = this, at = this.parentElement; at; child = at, at = at.parentElement) {
      if (at.tagName !== tag.toUpperCase() || !at.disabled) continue;
      if (child !== at.children.find((other) => other.tagName === "LEGEND")) return true;
    }
    return false;
  }

  /** What a click does, sent by `click()` or dispatched as an event. */
  #activate(): void {
    this.clickCount++;
    const type = (this.getAttribute("type") ?? "").toLowerCase();
    if (this.tagName === "INPUT" && (type === "checkbox" || type === "radio")) {
      this.checked = !this.checked;
    }
  }

  requestSubmit(): void {
    this.submitCount++;
  }

  contains(other: FakeEl | null): boolean {
    for (let cur = other; cur; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }

  #innerText: { value: string | undefined } | undefined;

  /** What was set, as `undefined` for an SVG, or all of its text: the fake draws nothing. */
  get innerText(): string | undefined {
    return this.#innerText ? this.#innerText.value : this.textContent;
  }

  set innerText(value: string | undefined) {
    this.#innerText = { value };
  }

  /** Only `*`. */
  querySelectorAll(): FakeEl[] {
    return this.children.flatMap((child) => [child, ...child.querySelectorAll()]);
  }

  /** Only `[attribute="value"]`, tag names, and lists of them. */
  querySelector(selector: string): FakeEl | null {
    const tests = selector.split(",").map((one) => {
      const [, tag, name, value] = /^(?:(\w+)|\[([\w-]+)="?(.*?)"?\])$/.exec(one) ?? [];
      if (tag === undefined && name === undefined) throw new Error(`not modeled: ${one}`);
      return (el: FakeEl) => (tag ? el.tagName === tag.toUpperCase() : el.getAttribute(name!) === value);
    });
    for (const child of this.children) {
      const found = tests.some((matches) => matches(child)) ? child : child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  closest(selector: string): FakeEl | null {
    const wanted = selector.toUpperCase();
    let cur: FakeEl | null = this;
    while (cur !== null) {
      if (cur.tagName === wanted) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  getBoundingClientRect(): {
    x: number;
    y: number;
    width: number;
    height: number;
  } {
    return this.#rect ?? { x: 0, y: 0, width: 10, height: 10 };
  }

  /** Each root names what is in fullscreen, or the host around it, and so does the page of a frame. */
  enterFullscreen(): void {
    this.fullscreen = true;
    let holder: FakeEl = this;
    for (let root = this.#root(); root; root = holder.#root()) {
      root.fullscreenElement = holder;
      holder = root.host;
    }
    Object.assign(this.ownerDocument!, { fullscreenElement: holder });
    const frame = (this.ownerDocument!.defaultView as FakeWindowLike).frameElement as FakeEl | null;
    frame?.enterFullscreen();
  }

  #root(): FakeShadowRoot | null {
    let top: FakeEl = this;
    while (top.parentElement) top = top.parentElement;
    return top.#inShadow;
  }

  getRootNode(): {
    host?: FakeEl;
    activeElement: FakeEl | null;
    elementFromPoint(x: number, y: number): FakeEl | null;
  } {
    const doc =
      this.ownerDocument ?? (globalThis as unknown as { document: FakeDocumentLike }).document;
    const root = this.#root();
    // The same object each time, as in a page.
    const known = rootNodes.get(root ?? doc);
    if (known) return known;
    const made = {
      host: root?.host,
      get activeElement() {
        return (root ?? doc).activeElement;
      },
      elementFromPoint: (x: number, y: number) => elementFromPoint(doc, x, y),
    };
    rootNodes.set(root ?? doc, made);
    return made;
  }

  get offsetWidth(): number {
    return this.layout?.width ?? Math.round(this.getBoundingClientRect().width);
  }

  get offsetHeight(): number {
    return this.layout?.height ?? Math.round(this.getBoundingClientRect().height);
  }

  getClientRects(): Array<{ x: number; y: number; width: number; height: number }> {
    return this.clientRects ?? [this.getBoundingClientRect()];
  }

  setRangeText(
    text: string,
    start: number,
    end: number,
    mode?: string,
  ): void {
    this.value =
      this.value.slice(0, start) + text + this.value.slice(end);
    if (mode === "end") {
      this.selectionStart = start + text.length;
      this.selectionEnd = start + text.length;
    }
  }
}

/** The last element drawn at a point of the document's window, or none. */
function elementFromPoint(doc: FakeDocumentLike, x: number, y: number): FakeEl | null {
  const { innerWidth, innerHeight } = doc.defaultView as FakeWindowLike;
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
  let hit: FakeEl | null = null;
  const visit = (el: FakeEl, around: string) => {
    const pointer = el.pointerEvents ?? around;
    const inside = pointer !== "none" && el
      .getClientRects()
      .some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
    if (inside) hit = el;
    el.children.forEach((child) => visit(child, pointer));
    el.shadowRoot?.children.forEach((child) => visit(child, pointer));
  };
  visit(doc.documentElement, "auto");
  return hit;
}

export interface FakeDomEnv {
  readonly log: string[];
  /** What the page asked to run in its next frame. */
  readonly frames: Array<() => void>;
  readonly document: {
    documentElement: FakeEl;
    body: FakeEl;
    activeElement: FakeEl | null;
    title: string;
    execCommandCalls: Array<{ command: string; value: unknown }>;
    execCommandResult: boolean;
    fakeSelection: unknown;
    querySelector: () => null;
    getElementById: () => null;
    defaultView?: unknown;
  };
  restore(): void;
}

export function installFakeDom(): FakeDomEnv {
  FakeEl.focusEvents = FOCUS_EVENTS;
  // A fresh fake page has no pointer anywhere: drop any hover target
  // a previous test in this process parked on the shared global.
  delete (globalThis as unknown as Record<string, unknown | undefined>)
    .__e2eTauriHoveredEl;
  delete (globalThis as { __e2eTauriScroll?: unknown }).__e2eTauriScroll;
  const log: string[] = [];
  const frames: Array<() => void> = [];
  const documentElement = new FakeEl("html", log);
  const body = new FakeEl("body", log);
  documentElement.append(body);
  const document = {
    documentElement,
    scrollingElement: documentElement,
    body,
    activeElement: null as FakeEl | null,
    title: "Fake",
    execCommandCalls: [] as Array<{ command: string; value: unknown }>,
    execCommandResult: true,
    fakeSelection: null as unknown,
    querySelector: () => null,
    getElementById: () => null,
    elementFromPoint: (x: number, y: number): FakeEl | null => elementFromPoint(document, x, y),
    defaultView: undefined as unknown,
    execCommand(command: string, _ui?: boolean, value?: unknown): boolean {
      this.execCommandCalls.push({ command, value });
      return this.execCommandResult;
    },
    getSelection(this: { fakeSelection: unknown }) {
      return this.fakeSelection ?? { rangeCount: 0 };
    },
    createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
    createElement: (tag: string) => new FakeEl(tag, log),
    querySelectorAll: () => [documentElement, ...documentElement.querySelectorAll()],
  };
  const fakeGetComputedStyle = (el?: FakeEl) => styleIn(window, el);
  const window = {
    HTMLInputElement: fieldClass(),
    HTMLTextAreaElement: fieldClass(),
    innerWidth: 800,
    innerHeight: 600,
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    InputEvent: FakeEvent,
    FocusEvent: FakeEvent,
    Event: FakeEvent,
    frameElement: null,
    getComputedStyle: fakeGetComputedStyle,
  };
  document.defaultView = window;
  keepSelection(document);
  documentElement.ownerDocument = body.ownerDocument = document;
  // Other suites in the same `bun test` process (happy-dom registrators)
  // may leave these globals as non-writable accessors, so install and
  // restore through property descriptors instead of plain assignment.
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  const install: Record<string, unknown> = {
    document,
    window,
    location: { href: "http://127.0.0.1:9323/" },
    getComputedStyle: fakeGetComputedStyle,
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    // It hears nothing: no page changes by itself here.
    MutationObserver: class {
      observe(): void {}
      disconnect(): void {}
    },
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    InputEvent: FakeEvent,
    FocusEvent: FakeEvent,
    Event: FakeEvent,
  };
  for (const key of Object.keys(install)) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {
      value: install[key],
      configurable: true,
      enumerable: saved[key]?.enumerable ?? true,
      writable: true,
    });
  }
  return {
    log,
    frames,
    document,
    restore() {
      for (const key of Object.keys(install)) {
        const descriptor = saved[key];
        if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[key];
        else Object.defineProperty(globalThis, key, descriptor);
      }
    },
  };
}

/** Evaluate a shipped in-page source string against the fake DOM. */
export function evalInFakeDom<T>(script: string): T {
  // Indirect eval: runs in global scope where the fake DOM is installed.
  return (0, eval)(script) as T;
}

/** A bridge to the fake page, for an engine. `answer` can speak for the page. */
export function serveFakePage(answer: (script: string) => unknown = () => undefined) {
  const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAA8AAAAUACAYAAAA=";
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, self) => (self.upgrade(request) ? undefined : new Response("no")),
    websocket: {
      async message(ws, raw) {
        const { id, command, args } = JSON.parse(String(raw));
        const reply = (data: unknown) => ws.send(JSON.stringify({ id, success: true, data }));
        if (command === "list_windows") return void reply([{ label: "main", title: "Sample App (e2e)" }]);
        if (command !== "execute_js") return void reply({ dataUrl: picture, imageWidth: 960 });
        const said = answer(args.script);
        reply(said === undefined ? await evalInFakeDom(args.script) : { json: JSON.stringify(said) });
      },
    },
  });
}
