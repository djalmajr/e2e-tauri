import { EngineError, parseKey } from "e2e/engine";
import { FRAME_BOX_SOURCE } from "./frame-box.ts";
import type {
  LocatorAction,
  NodeRef,
  ParsedKey,
  ViewportPoint,
} from "e2e/engine";

/**
 * Synthetic DOM input. The bridge has no input commands, so
 * every action is dispatched as untrusted DOM events (`isTrusted=false`)
 * from `execute_js`. `fill`/`keyboard.type` dispatch, per character:
 * `keydown -> keypress -> beforeinput -> input -> keyup`, setting the
 * value through the native setter between `beforeinput` and `input` so
 * frameworks reading `currentTarget.value` on `input` (Solid) see it.
 * A page that prevents the `keydown` or `keypress` of a character keeps
 * it out, and the action goes on with the next one.
 *
 * `tap`/`doubleTap` (`fireClick`): pointerdown → mousedown → the
 * native mousedown focus default (skipped when mousedown was
 * defaultPrevented: focus moves to the target's nearest focusable
 * ancestor, or the previously focused element blurs to `<body>`
 * when there is none) → pointerup → mouseup → click.
 *
 * Every focus move (`moveFocus`) listens for the events the webview
 * fires and sends what it left out. While the window is behind the
 * others, WebView2 fires none, and WebKitGTK 2.54 fires `focusin` and
 * `focusout` but no `focus` and no `blur`. After a webview that fired
 * any of them, only those two can be missing, and the `focus` only
 * when a `focusin` came without it: the page may have moved the focus
 * again, and the webview announced that too.
 *
 * On a contenteditable, insertion is `execCommand('insertText')`
 * only: when the editor refuses it, the action fails with
 * UNSUPPORTED_CAPABILITY and nothing is mutated or announced. There
 * is deliberately no hand-rolled DOM fallback (deleting the live
 * selection's contents and inserting a text node, or wiping
 * `textContent` on clear): on an editor-backed editable (CodeMirror)
 * that surgery removes the editor's own line nodes when the selection
 * spans lines, and the editor's mutation observer then syncs the
 * wreckage back as if it were a user edit, losing whole lines. A
 * refused insertion is reported, never faked with an
 * `input` event over a change that did not land.
 *
 * Pointer movement (`movePointerTo`, used by `hover` and by the
 * pointer path of `tap`/`doubleTap`): the real browser boundary
 * sequence — `pointerout`/`pointerleave` (inner to outer) and
 * `mouseout`/`mouseleave` on the elements the pointer left,
 * then `pointerover`/`pointerenter` (outer to inner, enter does
 * not bubble) and `mouseover`/`mouseenter` on the entered chain,
 * then `pointermove`/`mousemove`. The previously hovered element
 * is parked on the page global (`__e2eTauriHoveredEl`) across
 * `execute_js` calls, so a second hover/tap leaves it; common
 * ancestors neither leave nor re-enter. HoverCards listening for
 * `pointerenter`/`focusin` therefore open on `hover` and on `tap`.
 * Every pointer and mouse event carries the position of the target
 * (`pointOf`), so a menu opens where it was asked for and a page that
 * compares two taps can tell them apart. A pointer action on an element
 * that nobody could touch where it is scrolls to it first
 * (`bringIntoView`).
 *
 * Every synthetic KeyboardEvent carries a US-layout `code`
 * (`codeOfKey`: `KeyA`…, `Digit1`…, `Space`, `Enter`, named keys…)
 * derived from its `key`, so handlers reading `event.code` (the
 * Settings keybinding recorder) see what a real keyboard sends, and
 * the `keyCode`, `charCode` and `which` that go with it (`fireKey`).
 *
 * `press`/`keyboard.press` (`execPress`): a synthetic KeyboardEvent
 * never runs the native default, so the defaults below are emulated
 * explicitly or the key is refused with UNSUPPORTED_CAPABILITY —
 * never a silent no-op success. When the dispatched `keydown` is
 * defaultPrevented the emulated default is skipped entirely
 * (activation, insertion, newline, submit, caret moves, deletion,
 * scrolling; `keypress` is not dispatched either) and `keyup`
 * still fires. A defaultPrevented `keypress` skips it too, except
 * for a link and for select-all — a real browser does the same, so a handler that
 * consumes Enter (mention popup) or Space (keybinding recorder)
 * is not overridden by the engine. Emulated: characters and Space as
 * text insertion in input/textarea/contenteditable; Enter on a
 * button/link/input-button or a file/color input (click), Enter in
 * another input of a form (`submitImplicitly`), Enter-newline in
 * textarea; Space on a
 * button/checkbox/radio (click after keyup, as native); Tab/
 * Shift+Tab focus movement in tab order; Backspace/Delete and
 * caret keys (arrows/Home/End) and Ctrl/Cmd+A select-all in
 * input/textarea; arrows/Home/End value adjustment on range/
 * number inputs; arrows/Home/End on other non-editable targets
 * scroll the nearest scroll container (line step, start/end for
 * Home/End) when keydown was not defaultPrevented. A Shift+letter
 * inserts the uppercase form. A Ctrl/Cmd(+Shift) combination other
 * than select-all is dispatched (keydown/keyup only — no insertion,
 * no native default) and reported ok only when a handler claims it
 * by preventDefault on the keydown, which is the shape of app
 * shortcut handlers (a window keydown listener that acts and
 * preventDefaults); an unclaimed combination is refused. That is
 * what lets a test press e.g. Ctrl+Shift+F or Ctrl+F from a
 * contenteditable whose window handler owns the shortcut.
 * Refused: every named key except
 * Space on contenteditable (CodeMirror receives insertion only);
 * PageUp/PageDown everywhere; Insert on input/textarea; Space on
 * a link or other non-button non-editable; Alt modifier combos;
 * characters, Space, Backspace/
 * Delete on non-text-like inputs (number/date/time/month/week/
 * color/range/file/…), and Enter on them outside a form, except
 * the click of file/color; their arrows
 * only adjust on number/range; selection keys on <select> and
 * radio-group arrows; Shift+digit/punctuation (shifted form is
 * layout-dependent). Other named keys (Escape, F1–F12, Enter on
 * focusable generic elements) are dispatched to page handlers, which do
 * run on synthetic events; no browser default exists or is
 * emulated for them there.
 *
 * Locator `press` on a non-focusable target: real
 * keyboard focus stays in the element that owns the interaction --
 * e.g. a combobox input whose `aria-activedescendant` marks the
 * highlighted option row, which is not focusable and is not an
 * ancestor of the input, so dispatching to the row never reaches
 * the input's handler. When the target is not focusable but is the
 * active descendant (by id) of a focusable owner in the same
 * document, the owner is focused and receives the keys instead.
 * An owner-less composite item relying on that pattern (role
 * `option`, `treeitem`, `menuitem`/`menuitemcheckbox`/
 * `menuitemradio`, `tab`, or a native `<option>`) is instead
 * refused with NOT_ACTIONABLE before any dispatch -- never a
 * silent ok. Any other non-focusable target keeps the baseline
 * behaviour: dispatch to the element itself (containers that
 * receive global shortcuts or scrolling keys, e.g. the tree's
 * `navigation` landmark, are addressed this way by suites).
 *
 * An action on an element that no person could reach, inside an `inert`
 * subtree or behind an open modal dialog, sends nothing (`outOfReach`): the
 * engine asks again until its time is over. For `press` on an active
 * descendant, it is the owner that has to be in reach.
 *
 * An action at a point (`performAt`) goes to what `elementFromPoint` finds
 * there, inside shadow roots and same-origin frames, and never scrolls.
 *
 * Tab/Shift+Tab dispatch the `keydown` first and only move focus
 * themselves when the page did not handle the key (neither
 * `preventDefault()` nor moving focus — a modal focus trap wrapping
 * focus in its `keydown` therefore wins, and focus never lands
 * inside an `inert` subtree — counting host ancestors of a
 * same-origin frame). Refs inside a same-origin iframe are
 * re-found by descending into its `contentDocument`, and events are
 * constructed from the element's own window so a cross-realm
 * dispatch cannot throw.
 */

/** One step of the pure per-character typing plan (unit-testable). */
export type TypingStep =
  | { readonly type: "focus" }
  | { readonly type: "clear" }
  | { readonly type: "clear-input" }
  | { readonly type: "keydown"; readonly key: string }
  | { readonly type: "keypress"; readonly key: string }
  | { readonly type: "beforeinput"; readonly data: string }
  | { readonly type: "set-value-at-cursor"; readonly data: string }
  | { readonly type: "input"; readonly data: string }
  | { readonly type: "keyup"; readonly key: string };

export function planTyping(
  text: string,
  options: { readonly replace: boolean },
): TypingStep[] {
  const steps: TypingStep[] = [{ type: "focus" }];
  if (options.replace) steps.push({ type: "clear" }, { type: "clear-input" });
  for (const ch of text) {
    steps.push(
      { type: "keydown", key: ch },
      { type: "keypress", key: ch },
      { type: "beforeinput", data: ch },
      { type: "set-value-at-cursor", data: ch },
      { type: "input", data: ch },
      { type: "keyup", key: ch },
    );
  }
  return steps;
}

export function parsePressKey(key: string): ParsedKey {
  const parsed = parseKey(key);
  if (parsed === undefined) {
    throw new EngineError(
      "UNSUPPORTED_CAPABILITY",
      `tauri engine: key ${JSON.stringify(key)} is not in the press-key grammar`,
      { retryable: false },
    );
  }
  return parsed;
}

export type ActionErrorCode =
  | "NODE_STALE"
  | "NOT_ACTIONABLE"
  | "UNSUPPORTED_CAPABILITY";

export interface PerformPayload {
  readonly refId: string;
  readonly action: LocatorAction;
  readonly parsedKey?: ParsedKey;
  /** Where a pointer action goes when no element was named. */
  readonly point?: ViewportPoint;
  /** The page has scrolled enough to the target: act where it is. */
  readonly scrolled?: boolean;
}

/**
 * In-page action runner. Self-contained string (no backticks/`${}` inside).
 * Returns `{ok:true}` or `{__e2eError, message}`; the engine maps the
 * sentinel to an `EngineError`. `{ok:true, scrolled:true}` is a pointer action
 * that only scrolled: once `SCROLL_HEARD_SOURCE` is true, it is sent again.
 * `{ok:true, unreachable}` did nothing, and has the reason: the element is
 * `inert` or behind a modal dialog. It is sent again until it can be reached.
 * `{ok:true, left}` is a typing that the page stopped by locking the field: what
 * is left can be sent again as a `keyboard-type` with `isRest`.
 */
export const PERFORM_SOURCE = `(function (payload) {${FRAME_BOX_SOURCE}
  var REF = Symbol.for('e2e.observation.ref');
  function err(code, message) { return { __e2eError: code, message: message }; }
  function docOf(el) {
    try { if (el && el.ownerDocument) return el.ownerDocument; } catch (e) {}
    return document;
  }
  function winOf(el) {
    try { var v = docOf(el).defaultView; if (v) return v; } catch (e) {}
    return window;
  }
  function evOf(el, name) {
    var v = null;
    try { v = winOf(el); } catch (e) { v = null; }
    var C = v && v[name];
    if (typeof C === 'function') return C;
    C = window[name];
    if (typeof C === 'function') return C;
    return globalThis[name];
  }
  function frameDocOf(el) {
    try {
      var d = el && el.contentDocument;
      if (d && d.documentElement) return d;
    } catch (e) {}
    return null;
  }
  // In the page, or in the document of one of its frames.
  function focusedEl(doc) {
    var a = (doc || document).activeElement;
    var guard = 0;
    while (a && guard++ < 16) {
      var d = a.tagName === 'IFRAME' ? frameDocOf(a) : a.shadowRoot;
      if (!d) break;
      var inner = d.activeElement;
      if (!inner || inner === a) break;
      a = inner;
    }
    return a;
  }
  function collectAll() {
    var out = [];
    var seen = [document];
    var stack = [[document.documentElement, 0]];
    while (stack.length) {
      var top = stack.pop();
      var el = top[0];
      var fdepth = top[1];
      if (!el || !el.tagName) continue;
      out.push(el);
      var kids = el.children || [];
      for (var i = kids.length - 1; i >= 0; i--) stack.push([kids[i], fdepth]);
      var sr = null;
      try { sr = el.shadowRoot; } catch (e) { sr = null; }
      if (sr) {
        var sk = sr.children || [];
        for (var j = sk.length - 1; j >= 0; j--) stack.push([sk[j], fdepth]);
      }
      if (el.tagName === 'IFRAME' && fdepth < 4) {
        var fd = frameDocOf(el);
        if (fd && seen.indexOf(fd) < 0) {
          seen.push(fd);
          stack.push([fd.documentElement, fdepth + 1]);
        }
      }
    }
    return out;
  }
  function findById(id) {
    var all = collectAll();
    for (var i = 0; i < all.length; i++) {
      if (all[i][REF] === id) return all[i];
    }
    return null;
  }
  function isEditable(el) {
    if (!el) return false;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return !el.disabled && !el.readOnly;
    return !!el.isContentEditable;
  }
  function nativeSet(el, value) {
    var view = winOf(el);
    var Klass = el.tagName === 'TEXTAREA' ? (view.HTMLTextAreaElement || window.HTMLTextAreaElement) : (view.HTMLInputElement || window.HTMLInputElement);
    var proto = Klass ? Klass.prototype : null;
    var desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }
  // A person who leaves a field, or presses Enter in it, causes a 'change' when
  // what was typed is new. What is being edited is kept on the page, since each
  // action is a script of its own.
  function willEdit(el) {
    var edit = globalThis.__e2eTauriEdit;
    if (edit && edit.el === el) {
      // WebKit starts again from what the page puts in the field.
      if (!isBlink && edit.shown !== String(el.value)) edit.before = String(el.value);
      return;
    }
    if (edit) stopEdit(edit);
    edit = { el: el, before: String(el.value), shown: null, leave: function () { sendChange(el); } };
    globalThis.__e2eTauriEdit = edit;
    // The page can take the focus away by itself. WebKitGTK 2.54 sends no blur
    // behind other windows.
    LEAVING.forEach(function (type) { el.addEventListener(type, edit.leave, true); });
  }
  var LEAVING = ['blur', 'focusout'];
  function stopEdit(edit) {
    globalThis.__e2eTauriEdit = null;
    LEAVING.forEach(function (type) { edit.el.removeEventListener(type, edit.leave, true); });
  }
  function didEdit(el) {
    globalThis.__e2eTauriEdit.shown = String(el.value);
  }
  function sendChange(el) {
    var edit = globalThis.__e2eTauriEdit;
    if (!edit || edit.el !== el) return;
    var value = String(el.value);
    var isNew = value !== edit.before && (isBlink || value === edit.shown);
    stopEdit(edit);
    if (isNew) el.dispatchEvent(new (evOf(el, 'Event'))('change', { bubbles: true }));
  }
  // Whether the field has room for more, in place of what is selected.
  function hasRoom(el, text) {
    if (!(el.maxLength >= 0) || !(isTextLikeEl(el) || el.tagName === 'TEXTAREA')) return true;
    var c = caretOf(el);
    return c.value.length - (c.end - c.start) + text.length <= el.maxLength;
  }
  // What was typed so far in a field that shows only what is complete: its value
  // is empty after '-' or '1.', and the next character has to come after them.
  var typedSoFar = null;
  function insertInStrictField(el, ch) {
    if (!typedSoFar || typedSoFar.shown !== el.value) typedSoFar = { text: String(el.value) };
    typedSoFar.text += ch;
    nativeSet(el, typedSoFar.text);
    typedSoFar.shown = el.value;
    return true;
  }
  function insertAtCursor(el, ch) {
    if (isCEEl(el)) return insertInField(el, ch);
    willEdit(el);
    var isIn = /^(number|email)$/.test(inputTypeOf(el)) ? insertInStrictField(el, ch) : insertInField(el, ch);
    didEdit(el);
    return isIn;
  }
  // WebKit sends a 'beforeinput' of its own with a command, and the page has
  // heard of the change already: an editor would make it twice.
  function runCommand(el, command, value) {
    var view = winOf(el);
    function hush(event) { if (event.isTrusted) event.stopImmediatePropagation(); }
    view.addEventListener('beforeinput', hush, true);
    try { return docOf(el).execCommand(command, false, value) === true; }
    catch (e) { return false; }
    finally { view.removeEventListener('beforeinput', hush, true); }
  }
  function insertInField(el, ch) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      var start = (typeof el.selectionStart === 'number') ? el.selectionStart : el.value.length;
      var end = (typeof el.selectionEnd === 'number') ? el.selectionEnd : start;
      var next = el.value.slice(0, start) + ch + el.value.slice(end);
      try {
        if (typeof el.setRangeText === 'function') {
          el.setRangeText(ch, start, end, 'end');
          return true;
        }
      } catch (e) {}
      nativeSet(el, next);
      try { el.selectionStart = el.selectionEnd = start + ch.length; } catch (e) {}
      return true;
    }
    // No DOM-surgery fallback (see the header): execCommand itself
    // replaces the current selection. Hand-deleting that selection
    // first removes whole editor line nodes when it spans lines.
    return runCommand(el, 'insertText', ch);
  }
  // The editor that an element is in, such as one of its lines. The focus, the
  // keys and the cursor are the editor's.
  function editorOf(el) {
    while (el !== docOf(el).body && el.parentElement && el.parentElement.isContentEditable === true) el = el.parentElement;
    return el;
  }
  // A page behind other windows does not have the focus, and an editor can refuse
  // a selection then. Who types has the window in front: the page says that it
  // has the focus for as long as this editor keeps it.
  function focusEditor(el) {
    function answerIn(doc) {
      // The page can have an answer of its own.
      var asked = doc.hasFocus.asked || doc.hasFocus;
      doc.hasFocus = function () { return asked.call(doc) || focusedEl() === el; };
      doc.hasFocus.asked = asked;
    }
    for (var doc = docOf(el), host; doc; doc = host && docOf(host)) {
      answerIn(doc);
      host = frameHostOf(doc);
    }
    moveFocus(el);
  }
  // The command 'selectAll' takes the whole editor, whatever the element.
  function selectAllOf(el) {
    var root = el.getRootNode();
    (root.getSelection ? root : winOf(el)).getSelection().selectAllChildren(el);
    // The webview says it only after this script, and an editor that keeps the
    // selection by itself would delete, or replace, what it had before.
    docOf(el).dispatchEvent(new (evOf(el, 'Event'))('selectionchange'));
  }
  // An empty line has a line break at most, and characters without width, which
  // some editors keep there. To delete it would join it with the line before,
  // which the whole of an editor does not have.
  function hasSomethingToDelete(el) {
    return !(editorOf(el) === el ? /^\\n?$/ : /^[\\u200b\\ufeff]*\\n?$/).test(el.innerText)
      || !!el.querySelector('img,svg,canvas,video,audio,iframe,object,embed,hr,table,input,textarea,select,button,progress,meter,[contenteditable=false]')
      || Array.from(el.querySelectorAll('*')).some(function (child) { return !!child.shadowRoot; });
  }
  // Whether it is empty now. A page can take the deletion over.
  function clearValue(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.value === '') return true;
      try { el.select(); } catch (e) {}
      if (!fireInput(el, 'beforeinput', 'deleteContentBackward', null)) return true;
      willEdit(el);
      nativeSet(el, '');
      didEdit(el);
      try { el.selectionStart = el.selectionEnd = 0; } catch (e) {}
      announceClear(el);
      return true;
    }
    var cleared = false;
    try {
      selectAllOf(el);
      // Blink says nothing before it deletes, and an editor that writes the
      // page by itself puts back what it did not delete.
      cleared = !hasSomethingToDelete(el) || !fireInput(editorOf(el), 'beforeinput', 'deleteContentBackward', null)
        || runCommand(el, 'delete', null);
    } catch (e) { cleared = false; }
    // No direct textContent wipe either: on an editor-backed
    // contenteditable that removes the editor's own line nodes and the
    // next sync reads the wreckage as the document. Refuse instead.
    return cleared;
  }
  function codeOfKey(key) {
    // US-layout KeyboardEvent.code derived from the key value.
    // Named keys carry their own name as code; single characters map
    // by physical position, shifted digits/punctuation included.
    // No US position exists for other characters: '' (honest).
    if (typeof key !== 'string' || key === '') return '';
    switch (key) {
      case ' ': return 'Space';
      case 'Enter': case 'Escape': case 'Tab': case 'Backspace': case 'Delete': case 'Insert':
      case 'ArrowUp': case 'ArrowDown': case 'ArrowLeft': case 'ArrowRight':
      case 'Home': case 'End': case 'PageUp': case 'PageDown':
      case 'F1': case 'F2': case 'F3': case 'F4': case 'F5': case 'F6':
      case 'F7': case 'F8': case 'F9': case 'F10': case 'F11': case 'F12':
        return key;
    }
    if (key.length !== 1) return '';
    if (/^[a-zA-Z]$/.test(key)) return 'Key' + key.toUpperCase();
    if (/^[0-9]$/.test(key)) return 'Digit' + key;
    switch (key) {
      case '!': return 'Digit1'; case '@': return 'Digit2'; case '#': return 'Digit3';
      case '$': return 'Digit4'; case '%': return 'Digit5'; case '^': return 'Digit6';
      case '&': return 'Digit7'; case '*': return 'Digit8'; case '(': return 'Digit9';
      case ')': return 'Digit0'; case '-': case '_': return 'Minus';
      case '=': case '+': return 'Equal'; case '[': case '{': return 'BracketLeft';
      case ']': case '}': return 'BracketRight'; case String.fromCharCode(92): case '|': return 'Backslash';
      case ';': case ':': return 'Semicolon'; case "'": case '"': return 'Quote';
      case ',': case '<': return 'Comma'; case '.': case '>': return 'Period';
      case '/': case '?': return 'Slash'; case String.fromCharCode(96): case '~': return 'Backquote';
    }
    return '';
  }
  // The keyCode of a key on a US keyboard, by its code; 0 when it has none there.
  var KEY_CODES = {
    Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
    Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191, Backquote: 192,
    BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222
  };
  function keyCodeOf(code) {
    if (/^(Key|Digit)/.test(code)) return code.charCodeAt(code.length - 1);
    if (/^F[0-9]/.test(code)) return 111 + Number(code.slice(1));
    return KEY_CODES[code] || 0;
  }
  // Sends a key event as the keyboard would, with the codes that filters of
  // older pages read. Whether the page let it be.
  function fireKey(el, type, key, mods) {
    var code = codeOfKey(key);
    var charCode = type !== 'keypress' ? 0 : (code === 'Enter' ? 13 : key.codePointAt(0));
    var keyCode = charCode || keyCodeOf(code);
    var event = new (evOf(el, 'KeyboardEvent'))(type, {
      key: key, code: code, keyCode: keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true,
      shiftKey: !!mods.shiftKey, ctrlKey: !!mods.ctrlKey, altKey: !!mods.altKey, metaKey: !!mods.metaKey
    });
    // For the page alone. WebKit acts by itself on the charCode of a keypress,
    // even one sent by a script: Enter would click or submit a second time, and
    // a space would scroll what is around the field.
    Object.defineProperty(event, 'charCode', { value: charCode });
    return el.dispatchEvent(event);
  }
  // Says what is about to change, or what changed. Whether the page let it be.
  function fireInput(el, type, inputType, data) {
    try {
      return el.dispatchEvent(new (evOf(el, 'InputEvent'))(type, { bubbles: true, cancelable: type === 'beforeinput', composed: true, data: data, inputType: inputType }));
    } catch (e) { return true; }
  }
  // The engine of WebView2, which differs from WebKit in a few defaults. An app
  // can choose the user agent, so this is asked of the engine itself.
  var isBlink = 'webkitRequestFileSystem' in window;
  function isFixed(el) { return (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.readOnly === true; }
  function announceClear(el) {
    // Announce a landed clear the way a deletion input event does,
    // so frameworks syncing a signal from input (Solid) drop the
    // old text instead of keeping it over the emptied DOM value.
    fireInput(el, 'input', 'deleteContentBackward', null);
  }
  function typeChar(el, ch) {
    function fire(type) { return fireKey(el, type, ch, {}); }
    // A page that prevents the key, or locks the field when it hears of it,
    // keeps the character out: not a refusal.
    if (!fire('keydown') || !fire('keypress') || !isEditable(el)) {
      fire('keyup');
      return true;
    }
    // A number field takes no letters.
    if (inputTypeOf(el) === 'number' && !/[-+.0-9eE]/.test(ch)) {
      fire('keyup');
      return true;
    }
    var proceed = fireInput(el, 'beforeinput', 'insertText', ch);
    if (proceed && !hasRoom(el, ch)) {
      fire('keyup');
      return true;
    }
    var inserted = proceed === false;
    if (!inserted) inserted = insertAtCursor(el, ch);
    // Only announce an insertion the editor actually took (its own
    // beforeinput handling, or our execCommand). Announcing a refused
    // insertion makes DOM-syncing editors read a change that never
    // landed on top of whatever selection was live.
    if (inserted) fireInput(el, 'input', 'insertText', ch);
    fire('keyup');
    return inserted;
  }
  function takesText(el) { return isEditable(el) && (isTextLikeEl(el) || isCEEl(el) || inputTypeOf(el) === 'number'); }
  var leftToType = '';
  function typed() { return leftToType ? { ok: true, left: leftToType } : { ok: true }; }
  function typeText(el, text, replace) {
    var part = el;
    if (isCEEl(el)) focusEditor(el = editorOf(el));
    else moveFocus(el);
    var isFocused = focusedEl() === el;
    if (replace) {
      if (!clearValue(part)) return false;
      // Only a clear the editor took is announced; a refused
      // contenteditable clear already returned UNSUPPORTED_CAPABILITY
      // via the caller and fakes no input. With zero following
      // characters (fill('')) this announcement is the whole sync.
      if (isCEEl(el)) announceClear(el);
    }
    var chars = Array.from(text);
    var i = 0;
    function typeNext() {
      while (i < chars.length) {
        // The page can lock the field, as when a code is complete. It can also be
        // for a moment, which no script of the page ends while this one runs.
        if (!isEditable(el)) {
          if (isFocused) leaveRest(el);
          return true;
        }
        if (!typeChar(el, chars[i++])) return false;
        if (!followFocus()) return true;
        if (isCEEl(el)) return afterEditor(function () { return !followFocus() || typeNext(); });
      }
      return true;
    }
    function leaveRest(locked) {
      leftToType = chars.slice(i).join('');
      globalThis.__e2eTauriLocked = locked;
    }
    // The keys go where the page puts the focus, as in a code with one field for
    // each digit. Where no text goes, the rest is lost, but the focus can be
    // nowhere for a moment, as while an editor is locked.
    function followFocus() {
      var now = focusedEl();
      if (!isFocused || now === el) return true;
      if (!takesFocusEvents(now)) leaveRest(null);
      if (!takesText(now)) return false;
      el = now;
      typedSoFar = null;
      return true;
    }
    return replace && isCEEl(el) ? afterEditor(typeNext) : typeNext();
  }
  // An editor can write what it was told only when the script that told it ends.
  function afterEditor(next) { return Promise.resolve().then(next); }
  function whenDone(result, next) { return result && result.then ? result.then(next) : next(result); }
  function pressModsOf(parsed) {
    var mods = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
    var list = (parsed && parsed.modifiers) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] === 'Shift') mods.shiftKey = true;
      else if (list[i] === 'Control' || list[i] === 'ControlOrMeta') mods.ctrlKey = true;
      else if (list[i] === 'Alt') mods.altKey = true;
      else if (list[i] === 'Meta') mods.metaKey = true;
    }
    return mods;
  }
  function pressRawKey(parsed) { return parsed && parsed.key.kind === 'char' ? parsed.key.char : (parsed ? parsed.key.name : ''); }
  function inputTypeOf(el) { return el && el.tagName === 'INPUT' ? String(el.getAttribute('type') || 'text').toLowerCase() : ''; }
  function isTextLikeEl(el) {
    if (!el) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    var t = inputTypeOf(el);
    return t === 'text' || t === 'search' || t === 'tel' || t === 'url' || t === 'email' || t === 'password';
  }
  function isCEEl(el) { return !!el && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !!el.isContentEditable; }
  function isLinkEl(el) { return !!el && el.tagName === 'A' && typeof el.hasAttribute === 'function' && el.hasAttribute('href'); }
  function isButtonLikeEl(el) {
    if (!el) return false;
    if (el.tagName === 'BUTTON') return true;
    if (el.tagName === 'SUMMARY') return true;
    if (el.tagName === 'INPUT') { var t = inputTypeOf(el); return t === 'button' || t === 'submit' || t === 'reset' || t === 'image'; }
    if (isLinkEl(el)) return true;
    var r = el.getAttribute ? el.getAttribute('role') : null;
    return r === 'button' || r === 'link';
  }
  function isCheckableEl(el) { var t = inputTypeOf(el); return t === 'checkbox' || t === 'radio'; }
  function isNonTextInputEl(el) { return !!el && el.tagName === 'INPUT' && !isTextLikeEl(el) && !isButtonLikeEl(el) && !isCheckableEl(el); }
  function inputIsNumberOrRangeEl(el) { var t = inputTypeOf(el); return t === 'number' || t === 'range'; }
  function describeEl(el) {
    if (!el) return 'none';
    var d = String(el.tagName || '?');
    var t = inputTypeOf(el);
    if (t) d += '[type=' + t + ']';
    if (isCEEl(el)) d += '[contenteditable]';
    return d;
  }
  function unsupportedPress(keyLabel, el, why) { return err('UNSUPPORTED_CAPABILITY', 'press: key ' + JSON.stringify(keyLabel) + ' on <' + describeEl(el) + '> is not supported: ' + why); }
  function formOfEl(el) {
    try { if (el.form) return el.form; } catch (e) {}
    try { return el.closest ? el.closest('form') : null; } catch (e) { return null; }
  }
  function opensPickerEl(el) { var t = inputTypeOf(el); return t === 'file' || t === 'color'; }
  // Enter in a field of a form, as WebKit does it. The first submit button is
  // clicked, which does nothing when it is disabled. Without one, the form is
  // submitted only from its single text field; a date is not a text field.
  function submitImplicitly(el, form) {
    // The type in effect: a button without one submits, and an unknown input is text.
    function isTextField(field) { return /^(text|search|tel|url|email|password|number)$/.test(field.type); }
    var textFields = 0;
    var all = collectAll();
    for (var i = 0; i < all.length; i++) {
      var control = all[i];
      if ((control.tagName !== 'INPUT' && control.tagName !== 'BUTTON') || formOfEl(control) !== form) continue;
      if (control.type === 'submit' || control.type === 'image') {
        control.click();
        return;
      }
      if (isTextField(control)) textFields++;
    }
    if (textFields === 1 && isTextField(el)) form.requestSubmit();
  }
  function insertTextWithEvents(el, text) {
    if (isFixed(el)) return true;
    var isBreak = text === String.fromCharCode(10);
    var inputType = isBreak ? 'insertLineBreak' : 'insertText';
    var data = isBreak ? null : text;
    if (!fireInput(el, 'beforeinput', inputType, data) || !hasRoom(el, text)) return true;
    var insertedOk = insertAtCursor(el, text);
    if (insertedOk) fireInput(el, 'input', inputType, data);
    return insertedOk === true;
  }
  // A person who moves the caret causes no 'select' event, and a script does.
  function hideNextSelect(el) {
    // Without a selection to read, as in an e-mail, there is no caret to move.
    if (typeof el.selectionStart !== 'number') return;
    function hide(event) {
      stop();
      if (el.selectionStart === el.selectionEnd) event.stopImmediatePropagation();
    }
    function stop() { el.removeEventListener('select', hide, true); }
    el.addEventListener('select', hide, true);
    setTimeout(stop, 100);
  }
  function setCaret(el, start, end) {
    try {
      if (el.selectionStart === start && el.selectionEnd === end) return;
      if (start === end) hideNextSelect(el);
      if (el.setSelectionRange) el.setSelectionRange(start, end);
      else { el.selectionStart = start; el.selectionEnd = end; }
    } catch (e) {}
  }
  function caretOf(el) {
    var v = String(el.value == null ? '' : el.value);
    var s = typeof el.selectionStart === 'number' ? el.selectionStart : v.length;
    var en = typeof el.selectionEnd === 'number' ? el.selectionEnd : s;
    return { value: v, start: s, end: en };
  }
  function deleteAtCaret(el, keyName) {
    if (isFixed(el)) return;
    var back = keyName === 'Backspace';
    var inputType = back ? 'deleteContentBackward' : 'deleteContentForward';
    var c = caretOf(el);
    var from = c.start === c.end && back ? Math.max(0, c.start - 1) : c.start;
    var to = c.start === c.end && !back ? Math.min(c.value.length, c.end + 1) : c.end;
    if (from === to || !fireInput(el, 'beforeinput', inputType, null)) return;
    willEdit(el);
    nativeSet(el, c.value.slice(0, from) + c.value.slice(to));
    didEdit(el);
    setCaret(el, from, from);
    fireInput(el, 'input', inputType, null);
  }
  // Where the caret goes from a position, by lines in a textarea.
  function caretAfter(el, value, at, keyName) {
    var NL = String.fromCharCode(10);
    var lines = el.tagName === 'TEXTAREA';
    var lineStart = lines ? value.lastIndexOf(NL, at - 1) + 1 : 0;
    if (at === 0) lineStart = 0;
    var lineEnd = lines ? value.indexOf(NL, at) : -1;
    if (lineEnd < 0) lineEnd = value.length;
    if (keyName === 'ArrowLeft') return Math.max(0, at - 1);
    if (keyName === 'ArrowRight') return Math.min(value.length, at + 1);
    if (keyName === 'Home') return lineStart;
    if (keyName === 'End') return lineEnd;
    if (keyName === 'ArrowUp') {
      if (lineStart === 0) return 0;
      var above = lineStart > 1 ? value.lastIndexOf(NL, lineStart - 2) + 1 : 0;
      return Math.min(above + at - lineStart, lineStart - 1);
    }
    if (lineEnd === value.length) return value.length;
    var below = value.indexOf(NL, lineEnd + 1);
    return Math.min(lineEnd + 1 + at - lineStart, below < 0 ? value.length : below);
  }
  // With Shift, one end of the selection stays where it is.
  function moveCaret(el, keyName, extend) {
    var c = caretOf(el);
    var backward = el.selectionDirection === 'backward';
    if (extend) {
      var fixed = backward ? c.end : c.start;
      var to = caretAfter(el, c.value, backward ? c.start : c.end, keyName);
      try { el.setSelectionRange(Math.min(fixed, to), Math.max(fixed, to), to < fixed ? 'backward' : 'forward'); } catch (e) {}
      return;
    }
    var toStart = keyName === 'ArrowLeft' || keyName === 'ArrowUp' || keyName === 'Home';
    var from = toStart ? c.start : c.end;
    // The left and right arrows only close a selection.
    var at = c.start !== c.end && /^Arrow(Left|Right)$/.test(keyName) ? from : caretAfter(el, c.value, from, keyName);
    setCaret(el, at, at);
  }
  function decimalsOf(number) {
    var parts = String(number).split('e');
    var written = (parts[0].split('.')[1] || '').length;
    return Math.min(100, Math.max(0, written - Number(parts[1] || 0)));
  }
  function adjustValueInput(el, keyName) {
    var t = inputTypeOf(el);
    if (t !== 'range' && t !== 'number') return false;
    var cur = parseFloat(String(el.value));
    if (!isFinite(cur)) cur = 0;
    var minAttr = el.getAttribute ? el.getAttribute('min') : null;
    var maxAttr = el.getAttribute ? el.getAttribute('max') : null;
    var stepAttr = el.getAttribute ? el.getAttribute('step') : null;
    var min = minAttr !== null && isFinite(parseFloat(minAttr)) ? parseFloat(minAttr) : (t === 'range' ? 0 : -Infinity);
    var max = maxAttr !== null && isFinite(parseFloat(maxAttr)) ? parseFloat(maxAttr) : (t === 'range' ? 100 : Infinity);
    var step = stepAttr !== null && isFinite(parseFloat(stepAttr)) && parseFloat(stepAttr) > 0 ? parseFloat(stepAttr) : 1;
    // In a number field the other keys move the caret, which nobody sees.
    if (t === 'number' && (isFixed(el) || !/^Arrow(Up|Down)$/.test(keyName))) return true;
    // The values allowed are counted from min, or from the value of the page.
    var first = parseFloat(String(el.getAttribute('value')));
    var base = min !== -Infinity ? min : (isFinite(first) ? first : 0);
    var steps = (cur - base) / step;
    var nv;
    if (keyName === 'ArrowRight' || keyName === 'ArrowUp') nv = base + (Math.floor(steps + 1e-9) + 1) * step;
    else if (keyName === 'ArrowLeft' || keyName === 'ArrowDown') nv = base + (Math.ceil(steps - 1e-9) - 1) * step;
    else nv = keyName === 'Home' ? min : max;
    if (nv > max) nv = base + Math.floor((max - base) / step + 1e-9) * step;
    if (nv < min) nv = min;
    // A value out of the limits does not go back into them the other way.
    if (el.value !== '' && (/^Arrow(Up|Right)$/.test(keyName) ? cur > max : /^Arrow/.test(keyName) && cur < min)) return true;
    // Without the tail of 0.1 + 0.2, and with every digit of a large number.
    var next = String(Number(nv.toFixed(Math.max(decimalsOf(step), decimalsOf(base)))));
    if (next === String(el.value)) return true;
    var edit = globalThis.__e2eTauriEdit;
    var isTyped = !!edit && edit.el === el;
    if (isTyped) willEdit(el);
    // Nor is it back at the start in WebKit when the field was emptied.
    var isBack = isTyped && next === edit.before && (isBlink || el.value !== '');
    nativeSet(el, next);
    try { el.dispatchEvent(new (evOf(el, 'Event'))('input', { bubbles: true, composed: true })); } catch (e) {}
    // An arrow is a change by itself, whatever the page makes of the value. After
    // typing it ends the same change, which is none when it goes back to the start.
    if (isTyped) stopEdit(edit);
    if (isBack) return true;
    el.dispatchEvent(new (evOf(el, 'Event'))('change', { bubbles: true }));
    return true;
  }
  function frameHostOf(doc) {
    try {
      if (!doc) return null;
      var view = doc.defaultView;
      if (view && view.frameElement) return view.frameElement;
      if (doc.frameElement) return doc.frameElement;
    } catch (e) {}
    return null;
  }
  // What an element is shown in: its slot, its parent or the host of its shadow root.
  function parentOf(el) { return el.assignedSlot || el.parentElement || el.getRootNode().host || null; }
  function walkSelfAndAncestors(el, visit) {
    for (var cur = el; cur; cur = parentOf(cur) || frameHostOf(docOf(cur))) {
      if (visit(cur) === true) return true;
    }
    return false;
  }
  // An open modal dialog is out of the inertness of what is around it in its
  // document, though not of its own, nor of that of the frames it is in. Only the
  // property counts: the attribute does nothing on an SVG.
  function hasInertSelfOrAncestor(el) {
    var free = null;
    return walkSelfAndAncestors(el, function (cur) {
      if (cur.inert === true && docOf(cur) !== free) return true;
      if (isModal(cur)) free = docOf(cur);
      return false;
    });
  }
  function isVisibilityExcluded(el) {
    if (!el) return false;
    var excluded = walkSelfAndAncestors(el, function (cur) {
      if (cur.hidden === true) return true;
      try { if (typeof cur.hasAttribute === 'function' && cur.hasAttribute('hidden')) return true; } catch (e) {}
      // A child can be visible inside a hidden parent, so only the element's own
      // visibility counts, and that of the frames it is in.
      try {
        var st = winOf(cur).getComputedStyle(cur);
        if (st.display === 'none') return true;
        if ((cur === el || cur.tagName === 'IFRAME') && st.visibility !== 'visible') return true;
      } catch (e) {}
      // computed opacity is deliberately NOT an exclusion
      // here -- native sequential focus keeps opacity-0 focusables
      // in tab order (the spec checkVisibility() likewise ignores
      // opacity). The reader still hides opacity-0 subtrees; Tab
      // order is a different layer and stays native.
      return false;
    });
    if (excluded) return true;
    if (typeof el.checkVisibility === 'function') {
      try { return !el.checkVisibility(); } catch (e) {}
    }
    return false;
  }
  function isTabbableEl(el) {
    if (!el || el.disabled === true) return false;
    var tag = el.tagName;
    var ti = typeof el.tabIndex === 'number' ? el.tabIndex : -1;
    if (ti < 0) return false;
    if (tag === 'INPUT' && inputTypeOf(el) === 'hidden') return false;
    if (tag === 'IFRAME') return false;
    if (isVisibilityExcluded(el)) return false;
    if (hasInertSelfOrAncestor(el)) return false;
    return true;
  }
  function isModal(el) {
    try { return el.tagName === 'DIALOG' && el.matches(':modal'); } catch (e) { return false; }
  }
  // The modal dialog that is open: the one with the focus, or the one on top,
  // which is the only one that the pointer reaches. When it reaches none, as
  // with pointer-events: none, the last one of the page. Only those in 'all' count.
  function openModal(el, all) {
    function modalOf(inner) {
      var found = null;
      walkSelfAndAncestors(inner, function (cur) {
        if (isModal(cur) && all.indexOf(cur) >= 0) found = cur;
        return !!found;
      });
      return found;
    }
    var modal = modalOf(el);
    var last = null;
    for (var i = 0; i < all.length && !modal; i++) {
      if (!isModal(all[i])) continue;
      last = all[i];
      if (modalOf(elementAt(pointOf(last))) === last) modal = last;
    }
    return modal || last;
  }
  // A modal dialog keeps the focus from the rest of its document.
  function isBehind(el, modal) {
    var behind = false;
    walkSelfAndAncestors(el, function (cur) {
      if (cur === modal) behind = false;
      else if (docOf(cur) === docOf(modal)) behind = true;
      return cur === modal;
    });
    return behind;
  }
  // Why a person cannot reach the element now, or nothing when it can be. Only
  // the dialog on top counts, which took the focus as it opened. What contains it
  // can be reached: Escape on <body> closes it.
  function whyUnreachable(el) {
    if (hasInertSelfOrAncestor(el)) return 'is inside an inert subtree';
    var modals = collectAll().filter(isModal);
    for (var cur = el; cur; cur = frameHostOf(docOf(cur))) {
      var doc = docOf(cur);
      var own = modals.filter(function (modal) { return docOf(modal) === doc; });
      var top = own.length ? openModal(focusedEl(doc), own) : null;
      if (top && isBehind(cur, top) && !walkSelfAndAncestors(top, function (around) { return around === cur; })) return 'is behind an open modal dialog';
    }
    return '';
  }
  // The answer for an element that cannot be reached yet, with nothing sent to it.
  function outOfReach(el) {
    var reason = whyUnreachable(el);
    return reason ? { ok: true, unreachable: reason } : null;
  }
  // The group of a radio takes one stop: the one that is checked, or else the
  // first that Tab meets. From one of the group, Tab leaves the group.
  function isStopOfGroup(el, from, step, all) {
    if (inputTypeOf(el) !== 'radio' || !el.name || el === from) return true;
    var group = all.filter(function (other) {
      return inputTypeOf(other) === 'radio' && other.name === el.name && formOfEl(other) === formOfEl(el) && other.getRootNode() === el.getRootNode();
    });
    if (group.indexOf(from) >= 0) return false;
    // WebKit leaves the group out when the one that is checked takes no focus.
    var checked = group.filter(function (other) { return other.checked && (!isBlink || isTabbableEl(other)); })[0];
    if (checked) return el === checked;
    var stops = group.filter(isTabbableEl);
    return el === stops[step > 0 ? 0 : stops.length - 1];
  }
  function tabbableList(from, step) {
    var all = collectAll();
    var modal = openModal(from, all);
    var positives = [];
    var zeros = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!isTabbableEl(el) || (modal && isBehind(el, modal)) || !isStopOfGroup(el, from, step, all)) continue;
      if (el.tabIndex > 0) positives.push(el); else zeros.push(el);
    }
    positives.sort(function (a, b) { return a.tabIndex - b.tabIndex; });
    return positives.concat(zeros);
  }
  // Where Tab goes from an element, or Shift+Tab with a step of -1.
  function tabbableAfter(el, step) {
    var list = tabbableList(el, step);
    var index = list.indexOf(el);
    if (index >= 0) return list[index + step] || null;
    // Tab skips the element, as a dialog that took the focus when it opened:
    // the next one is the closest in the page, or the first from the other end.
    var all = el === document.body || el === document.documentElement ? [] : collectAll();
    for (var i = all.indexOf(el) + step; i >= 0 && i < all.length; i += step) {
      if (list.indexOf(all[i]) >= 0) return all[i];
    }
    return list[step > 0 ? 0 : list.length - 1] || null;
  }
  function opens(el, other) {
    var button = el.querySelector('[popovertarget="' + other.id.replace(/"/g, '') + '"]');
    return !!button && button.getAttribute('popovertargetaction') !== 'hide';
  }
  // Escape closes what is open on top: a popover that is not manual, or else
  // the modal dialog, which hears of it first and can refuse.
  function closeOnTop(el) {
    var all = collectAll();
    var modal = openModal(el, all);
    var open = all.filter(function (el) {
      if (el.popover !== 'auto' && el.popover !== 'hint') return false;
      try { return el.matches(':popover-open') && !(modal && isBehind(el, modal)); } catch (e) { return false; }
    });
    // The one that opened last: what is inside another comes after it in the
    // page, and what a button in another opens can be anywhere.
    var popover = open.filter(function (el) {
      return !open.some(function (other) { return other !== el && other.id && opens(el, other); });
    }).pop() || open.pop();
    if (popover) { popover.hidePopover(); return; }
    // One that is not modal closes only when it says so.
    if (!modal) modal = all.filter(function (el) { return el.tagName === 'DIALOG' && el.open && /^(any|closerequest)$/.test(el.getAttribute('closedby') || ''); }).pop();
    if (!modal || modal.getAttribute('closedby') === 'none') return;
    if (modal.dispatchEvent(new (evOf(modal, 'Event'))('cancel', { cancelable: true }))) modal.close();
  }
  function execPress(el, parsed) {
    var mods = pressModsOf(parsed);
    var rawKey = pressRawKey(parsed);
    var isChar = !!(parsed && parsed.key.kind === 'char');
    var evName = rawKey;
    var isArrowKey = rawKey === 'ArrowLeft' || rawKey === 'ArrowRight' || rawKey === 'ArrowUp' || rawKey === 'ArrowDown' || rawKey === 'Home' || rawKey === 'End';
    var selectAll = (mods.ctrlKey || mods.metaKey) && !mods.altKey && isChar && (rawKey === 'a' || rawKey === 'A');
    if (mods.altKey && !selectAll) return unsupportedPress(rawKey, el, 'Alt modifier combinations are not emulated');
    if ((mods.ctrlKey || mods.metaKey) && !selectAll) {
      if (isChar && mods.shiftKey && !/^[a-z]$/.test(rawKey) && rawKey.toLowerCase() === rawKey.toUpperCase()) return unsupportedPress(rawKey, el, 'Shift+character has no derivable shifted form on an unknown keyboard layout (letters shift to uppercase; digits and punctuation are refused)');
      var scKey = rawKey === 'Space' ? ' ' : (isChar && mods.shiftKey ? rawKey.toUpperCase() : rawKey);
      if (fireKey(el, 'keydown', scKey, mods)) return unsupportedPress(rawKey, el, 'Ctrl/Cmd combination was not claimed by any handler (keydown not defaultPrevented); its native default is not emulated');
      fireKey(el, 'keyup', scKey, mods);
      return { ok: true };
    }
    var effectiveChar = rawKey;
    if (isChar && mods.shiftKey) {
      if (/^[a-z]$/.test(rawKey)) effectiveChar = rawKey.toUpperCase();
      else if (rawKey.toLowerCase() !== rawKey.toUpperCase()) effectiveChar = rawKey.toUpperCase();
      else return unsupportedPress(rawKey, el, 'Shift+character has no derivable shifted form on an unknown keyboard layout (letters shift to uppercase; digits and punctuation are refused)');
    }
    evName = rawKey === 'Space' ? ' ' : (isChar ? effectiveChar : rawKey);
    var ce = isCEEl(el);
    if (ce) {
      var ceInsert = (!selectAll && mods.ctrlKey === false && mods.metaKey === false && mods.altKey === false && (isChar || rawKey === 'Space'));
      if (!ceInsert) return unsupportedPress(rawKey, el, 'on contenteditable only text insertion (characters and Space) is emulated; Enter, Tab, navigation, deletion and select-all keys are refused');
    }
    if (rawKey === 'PageUp' || rawKey === 'PageDown') return unsupportedPress(rawKey, el, 'page scrolling keys are refused; use swipe or scrollIntoView');
    if (rawKey === 'Insert' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return unsupportedPress(rawKey, el, 'Insert (overstrike toggle) cannot be emulated in an editable field');
    if (isNonTextInputEl(el)) {
      if (selectAll) return unsupportedPress(rawKey, el, 'select-all is only emulated in text-like inputs and textarea');
      if (isChar || rawKey === 'Space' || rawKey === 'Backspace' || rawKey === 'Delete') return unsupportedPress(rawKey, el, 'characters, Space and deletion cannot be emulated on this input type; set the value with fill/clear instead');
      if (rawKey === 'Enter' && !opensPickerEl(el) && !formOfEl(el)) return unsupportedPress(rawKey, el, 'Enter on this input type outside a form has no emulated default');
      if (isArrowKey && !inputIsNumberOrRangeEl(el)) return unsupportedPress(rawKey, el, 'arrow/Home/End adjustment on this input type is not emulated (only number/range inputs adjust their value)');
    }
    if (el.tagName === 'SELECT' && (isChar || rawKey === 'Space' || rawKey === 'Enter' || rawKey === 'Backspace' || rawKey === 'Delete' || isArrowKey)) return unsupportedPress(rawKey, el, 'selection changes on <select> (type-ahead, arrows/Home/End, Enter/Space) are not emulated');
    if (inputTypeOf(el) === 'radio' && isArrowKey) return unsupportedPress(rawKey, el, 'radio-group arrow navigation is not emulated');
    if (rawKey === 'Space' && isLinkEl(el)) return unsupportedPress(rawKey, el, 'Space on a link scrolls the page natively and does not activate it; that default is not emulated');
    if (rawKey === 'Space' && !ce && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !isCheckableEl(el) && !isButtonLikeEl(el)) return unsupportedPress(rawKey, el, 'Space is only emulated as text insertion in an editable field or as activation of a button/checkbox/radio; on this element its native default is page scrolling, which is not emulated');
    if (selectAll && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') return unsupportedPress(rawKey, el, 'select-all is only emulated in input/textarea');
    var isTab = rawKey === 'Tab';
    var withPress = isChar || rawKey === 'Enter' || rawKey === 'Space';
    var focusBeforeTab = null;
    var hadFocus = focusedEl() === el;
    if (isTab) { focusBeforeTab = focusedEl(); }
    var prevented = !fireKey(el, 'keydown', evName, mods);
    // A prevented keydown suppresses the native default -- and with
    // it keypress -- exactly as in a browser; every emulated default
    // below is gated on it. Keyup still fires (see the tail). A
    // prevented keypress does the same, except for what a browser does
    // on keydown already: following a link and selecting all.
    if (withPress && !prevented) {
      var pressPrevented = !fireKey(el, 'keypress', evName, mods);
      // So does the Space of a button, which acts on keyup.
      prevented = pressPrevented && !selectAll && !isLinkEl(el) && !(rawKey === 'Space' && !isTextLikeEl(el) && !ce);
    }
    var activateAfterKeyup = false;
    var insertFailed = false;
    var lateError = null;
    if (isTab) {
      var focusAfterTab = focusedEl();
      var pageHandledTab = prevented === true || (focusBeforeTab !== null && focusAfterTab !== null && focusAfterTab !== focusBeforeTab);
      if (!pageHandledTab) {
        var tabTarget = tabbableAfter(el, mods.shiftKey ? -1 : 1);
        if (!tabTarget) lateError = unsupportedPress(rawKey, el, 'no ' + (mods.shiftKey ? 'previous' : 'next') + ' focusable element in tab order');
        else if (hasInertSelfOrAncestor(tabTarget)) lateError = err('NOT_ACTIONABLE', 'press: Tab target is inside an inert subtree; refusing to focus it');
        else {
          moveFocus(tabTarget);
          var landedTab = null;
          try { landedTab = tabTarget.getRootNode().activeElement; } catch (e) { landedTab = null; }
          if (landedTab !== tabTarget && focusedEl() === el) lateError = err('NOT_ACTIONABLE', 'press: Tab focus did not land on the next focusable element');
        }
      }
    } else if (selectAll) {
      if (!prevented) setCaret(el, 0, String(el.value == null ? '' : el.value).length);
    } else if (isChar) {
      if (!prevented && (isTextLikeEl(el) || ce)) { if (!insertTextWithEvents(el, effectiveChar)) insertFailed = true; }
    } else if (rawKey === 'Space') {
      if (!prevented) {
        if (ce) { if (!insertTextWithEvents(el, ' ')) insertFailed = true; }
        else if (isCheckableEl(el) || isButtonLikeEl(el)) { activateAfterKeyup = true; }
        else if (isTextLikeEl(el)) { if (!insertTextWithEvents(el, ' ')) insertFailed = true; }
      }
    } else if (rawKey === 'Enter') {
      if (!prevented) {
        if (isButtonLikeEl(el) || opensPickerEl(el)) {
          if (typeof el.click === 'function') el.click();
        } else if (el.tagName === 'TEXTAREA') {
          insertTextWithEvents(el, String.fromCharCode(10));
        } else if (el.tagName === 'INPUT') {
          sendChange(el);
          var form = formOfEl(el);
          if (form) submitImplicitly(el, form);
        }
      }
    } else if (rawKey === 'Backspace' || rawKey === 'Delete') {
      if (!prevented && isTextLikeEl(el)) deleteAtCaret(el, rawKey);
    } else if (rawKey === 'Escape') {
      if (!prevented) {
        // In WebView2 the first Escape empties a search.
        if (isBlink && inputTypeOf(el) === 'search' && el.value && !isFixed(el)) {
          willEdit(el);
          nativeSet(el, '');
          didEdit(el);
          el.dispatchEvent(new (evOf(el, 'Event'))('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new (evOf(el, 'Event'))('search', { bubbles: true }));
        } else closeOnTop(el);
      }
    } else if (isArrowKey) {
      if (!prevented) {
        if (isTextLikeEl(el)) moveCaret(el, rawKey, mods.shiftKey);
        else if (inputIsNumberOrRangeEl(el)) adjustValueInput(el, rawKey);
        else scrollForArrowKey(el, rawKey);
      }
    }
    // The key goes up where the focus is by now.
    var holder = hadFocus ? focusedEl() || el : el;
    var keyupPrevented = !fireKey(holder, 'keyup', evName, mods);
    // Space activates on the keyup default; preventing keyup
    // suppresses that activation in a browser too.
    if (activateAfterKeyup && holder === el && !keyupPrevented && typeof el.click === 'function') el.click();
    if (lateError) return lateError;
    if (insertFailed) return unsupportedPress(rawKey, el, 'text insertion into this contenteditable was refused by the editor (insertText failed)');
    return { ok: true };
  }
  // Whether the user can scroll the element that way. The page takes the
  // overflow of <html>, or that of <body> when <html> has none.
  function canScroll(el, horizontal) {
    if (horizontal ? el.scrollWidth <= el.clientWidth + 1 : el.scrollHeight <= el.clientHeight + 1) return false;
    function overflowOf(node) {
      var st = winOf(node).getComputedStyle(node);
      return horizontal ? st.overflowX : st.overflowY;
    }
    var doc = docOf(el);
    var overflow = overflowOf(el);
    if (el === doc.scrollingElement) {
      if (overflow === 'visible') overflow = overflowOf(doc.body);
      return overflow !== 'hidden' && overflow !== 'clip';
    }
    if (el === doc.body && overflowOf(doc.documentElement) === 'visible') return false;
    return overflow === 'auto' || overflow === 'scroll';
  }
  function scrollStep(el, direction) {
    var delta = direction === 'down' || direction === 'right' ? 400 : -400;
    var horizontal = direction === 'left' || direction === 'right';
    el.scrollBy(horizontal ? { left: delta, top: 0 } : { top: delta, left: 0 });
  }
  function scrollMain(direction) {
    var best = null;
    var bestArea = 0;
    var all = collectAll();
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!canScroll(el, direction === 'left' || direction === 'right')) continue;
      var area = el.clientWidth * el.clientHeight;
      if (area > bestArea) { bestArea = area; best = el; }
    }
    if (best) scrollStep(best, direction);
  }
  function scrollContainerOf(el, direction) {
    var found = walkSelfAndAncestors(el, function (cur) {
      if (!canScroll(cur, direction === 'left' || direction === 'right')) return false;
      scrollStep(cur, direction);
      return true;
    });
    if (!found) scrollMain(direction);
  }
  function applyArrowScroll(el, keyName) {
    if (keyName === 'ArrowDown') { if (typeof el.scrollBy === 'function') el.scrollBy({ top: 40, left: 0 }); else if (typeof el.scrollTop === 'number') el.scrollTop += 40; }
    else if (keyName === 'ArrowUp') { if (typeof el.scrollBy === 'function') el.scrollBy({ top: -40, left: 0 }); else if (typeof el.scrollTop === 'number') el.scrollTop -= 40; }
    else if (keyName === 'ArrowRight') { if (typeof el.scrollBy === 'function') el.scrollBy({ top: 0, left: 40 }); else if (typeof el.scrollLeft === 'number') el.scrollLeft += 40; }
    else if (keyName === 'ArrowLeft') { if (typeof el.scrollBy === 'function') el.scrollBy({ top: 0, left: -40 }); else if (typeof el.scrollLeft === 'number') el.scrollLeft -= 40; }
    else if (keyName === 'Home') { if (typeof el.scrollTop === 'number') el.scrollTop = 0; else if (typeof el.scrollBy === 'function') el.scrollBy({ top: -(el.scrollHeight || 0), left: 0 }); }
    else if (keyName === 'End') { var maxTop = Math.max(0, (el.scrollHeight || 0) - (el.clientHeight || 0)); if (typeof el.scrollTop === 'number') el.scrollTop = maxTop; else if (typeof el.scrollBy === 'function') el.scrollBy({ top: el.scrollHeight || 0, left: 0 }); }
  }
  function scrollForArrowKey(el, keyName) {
    walkSelfAndAncestors(el, function (cur) {
      if (!canScroll(cur, keyName === 'ArrowLeft' || keyName === 'ArrowRight')) return false;
      applyArrowScroll(cur, keyName);
      return true;
    });
  }
  function isFocusableEl(el) {
    if (!el || el.disabled === true) return false;
    if (el.tagName === 'INPUT' && inputTypeOf(el) === 'hidden') return false;
    if (isCEEl(el)) return true;
    try { if (el.getAttribute && el.getAttribute('tabindex') !== null) return true; } catch (e) {}
    if (typeof el.tabIndex === 'number' && el.tabIndex >= 0) return true;
    var tag = el.tagName;
    return tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'SUMMARY' || isLinkEl(el);
  }
  function isActiveDescendantItemEl(el) {
    // Composite-widget item roles whose keyboard interaction is
    // owned by a focus holder via aria-activedescendant (a command
    // palette row is an 'option'); a native <option> has that
    // implicit role. Only these roles keep the owner-less refusal:
    // every other non-focusable target dispatches as at baseline.
    if (!el) return false;
    if (el.tagName === 'OPTION') return true;
    var r = null;
    try { r = el.getAttribute ? el.getAttribute('role') : null; } catch (e) { r = null; }
    if (!r) return false;
    var first = String(r).trim().split(/\\s+/)[0].toLowerCase();
    return first === 'option' || first === 'treeitem' || first === 'menuitem' || first === 'menuitemcheckbox' || first === 'menuitemradio' || first === 'tab';
  }
  function activeDescendantOwnerOf(el) {
    // The focusable owner whose aria-activedescendant names el (by
    // id) in el's own document, if any. The owner is commonly a
    // sibling subtree (combobox input beside its listbox), so the
    // whole collected tree is searched, not just ancestors.
    var id = null;
    try { id = el && el.id ? String(el.id) : (el && el.getAttribute ? el.getAttribute('id') : null); } catch (e) { id = null; }
    if (!id) return null;
    var elDoc = docOf(el);
    var all = collectAll();
    for (var i = 0; i < all.length; i++) {
      var cand = all[i];
      if (cand === el) continue;
      var claimed = null;
      try { claimed = cand.getAttribute ? cand.getAttribute('aria-activedescendant') : null; } catch (e) { claimed = null; }
      if (!claimed || String(claimed).trim() !== id) continue;
      try { if (docOf(cand) !== elDoc) continue; } catch (e) {}
      if (!isFocusableEl(cand)) continue;
      return cand;
    }
    return null;
  }
  function isFocusableForTap(el) {
    if (!el || el.disabled === true) return false;
    if (el.tagName === 'INPUT' && inputTypeOf(el) === 'hidden') return false;
    // The editor, not a paragraph in it, which takes no focus.
    if (isCEEl(el)) return !(el.parentElement && el.parentElement.isContentEditable === true);
    if (el.getAttribute && el.getAttribute('tabindex') !== null) return true;
    var tag = el.tagName;
    return tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'SUMMARY' || isLinkEl(el);
  }
  function tapFocusTarget(el) {
    var cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (isFocusableForTap(cur)) return cur;
      cur = parentOf(cur);
    }
    return null;
  }
  // With nothing focused the active element is <body>, which gets no focus
  // events unless it is an editor.
  function takesFocusEvents(el) {
    return !!el && (el !== docOf(el).body || el.isContentEditable === true);
  }
  // Gives the focus to an element, or takes it away with none, and sends what
  // the webview did not: a window behind the others can leave events out.
  function moveFocus(target, options) {
    var prev = focusedEl();
    var hadFocus = takesFocusEvents(prev);
    if (target ? prev === target : !hadFocus) return;
    var heard = {};
    var hear = function (event) { heard[event.type] = true; };
    // A focusin bubbles from an element inside and a focus does not: caught on
    // the way in, both are heard.
    var each = function (el, types, method) {
      if (el) types.forEach(function (type) { el[method](type, hear, true); });
    };
    var leaving = ['blur', 'focusout'];
    var entering = ['focus', 'focusin'];
    if (hadFocus) {
      sendChange(prev);
      // The page can choose another place for the focus when it hears of it, or
      // take the field away, which leaves the focus nowhere.
      var chosen = focusedEl();
      if (chosen !== prev && takesFocusEvents(chosen)) return;
      hadFocus = chosen === prev;
    }
    each(hadFocus ? prev : null, leaving, 'addEventListener');
    each(target, entering, 'addEventListener');
    try {
      if (target) target.focus(options);
      else prev.blur();
    } catch (e) {}
    each(hadFocus ? prev : null, leaving, 'removeEventListener');
    each(target, entering, 'removeEventListener');
    var webviewSends = Object.keys(heard).length > 0;
    var now = focusedEl();
    if (now === prev) return;
    var next = takesFocusEvents(now) ? now : null;
    var send = function (el, other, types) {
      var related = other && docOf(other) === docOf(el) ? other : null;
      types.forEach(function (type) {
        // A webview that sends both sends the focus first.
        var isLeftOut = !webviewSends || type === 'blur' || (type === 'focus' && heard.focusin);
        if (heard[type] || !isLeftOut) return;
        el.dispatchEvent(new (evOf(el, 'FocusEvent'))(type, { bubbles: type === 'focusin' || type === 'focusout', cancelable: false, composed: true, relatedTarget: related }));
      });
    };
    if (hadFocus) send(prev, next, leaving);
    // A page that hears the blur can move the focus again.
    if (target && next && focusedEl() === next) send(next, hadFocus ? prev : null, entering);
  }
  function moveFocusForTap(el) {
    var target = hasInertSelfOrAncestor(el) ? null : tapFocusTarget(el);
    if (!target && focusedEl() === el) return;
    // A mouse gives the focus without scrolling.
    moveFocus(target, { preventScroll: true });
  }
  function ancestorChainOf(el) {
    var chain = [];
    walkSelfAndAncestors(el, function (cur) { chain.push(cur); return false; });
    return chain;
  }
  // Between the document of an element and the top page.
  function boxOf(el) {
    var box = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
    for (var frame = frameHostOf(docOf(el)); frame; frame = frameHostOf(docOf(frame))) box = boxInside(frameBoxOf(frame), box);
    return box;
  }
  function toTop(el, x, y) {
    var box = boxOf(el);
    return { x: box.x + x * box.scaleX, y: box.y + y * box.scaleY };
  }
  function fromTop(el, at) {
    var box = boxOf(el);
    // A frame scaled to nothing has no point to go back to: any finite one does.
    return { x: (at.x - box.x) / (box.scaleX || 1), y: (at.y - box.y) / (box.scaleY || 1) };
  }
  // Where the pointer is while it acts on an element, in the coordinates of the
  // top page: the middle of the first part that is on the screen. A link broken
  // over two lines has two parts, and the middle of both can be outside it.
  function pointOf(el) {
    var win = winOf(el);
    var parts = el.getClientRects();
    for (var i = 0; i < parts.length; i++) {
      var left = Math.max(0, parts[i].x);
      var top = Math.max(0, parts[i].y);
      var right = Math.min(win.innerWidth, parts[i].x + parts[i].width);
      var bottom = Math.min(win.innerHeight, parts[i].y + parts[i].height);
      if (right > left && bottom > top) return toTop(el, (left + right) / 2, (top + bottom) / 2);
    }
    var r = el.getBoundingClientRect();
    return toTop(el, r.x + r.width / 2, r.y + r.height / 2);
  }
  // The position is in the target's own document, which differs between the two
  // sides of a frame. Without a view, WebKit computes pageX and offsetX as if
  // the page were not scrolled.
  function firePointer(el, name, type, at, init) {
    var here = fromTop(el, at);
    // The fraction absorbs the rounding error of going to the top page and back.
    function whole(value) { return Math.floor(value + 0.001); }
    var all = { bubbles: true, cancelable: true, composed: true, view: winOf(el), clientX: whole(here.x), clientY: whole(here.y) };
    // Components tell a mouse from a finger by these.
    if (name === 'PointerEvent') { all.pointerId = 1; all.pointerType = 'mouse'; all.isPrimary = true; }
    if (type === 'pointermove') all.button = -1;
    for (var key in init) all[key] = init[key];
    return el.dispatchEvent(new (evOf(el, name))(type, all));
  }
  // Whether the pointer would touch the element, and not something that covers
  // it or its frame. It is asked at the point where the pointer acts.
  function isTouchable(el) {
    var at = pointOf(el);
    for (var cur = el; cur; cur = frameHostOf(docOf(cur))) {
      var here = fromTop(cur, at);
      var hit = cur.getRootNode().elementFromPoint(here.x, here.y);
      // What a component shows in a slot is not among its button's children.
      while (hit && hit !== cur) hit = parentOf(hit);
      if (!hit) return false;
    }
    return true;
  }
  // Whether it scrolled, at once even in a page with smooth scrolling. The page
  // hears of it only after this script, so a menu opened now would close if it
  // closes on scroll. The next frame comes after every scroll event, those of
  // frames and shadow roots included.
  function bringIntoView(el) {
    function place() {
      var r = el.getBoundingClientRect();
      var at = toTop(el, r.x, r.y);
      return at.x + ' ' + at.y;
    }
    var before = place();
    try { el.scrollIntoView({ block: 'nearest', behavior: 'instant' }); } catch (e) {}
    if (place() === before) return false;
    var scroll = { heard: false };
    globalThis.__e2eTauriScroll = scroll;
    requestAnimationFrame(function () { scroll.heard = true; });
    return true;
  }
  function movePointerTo(el, at) {
    // Real boundary sequence for a pointer move (see the header).
    // The previously hovered element lives on the page global so it
    // survives across execute_js calls; a reload starts a fresh
    // page (and a fresh slot) with the pointer nowhere.
    var prev = null;
    try { prev = globalThis.__e2eTauriHoveredEl || null; } catch (e) { prev = null; }
    if (prev === el) {
      firePointer(el, 'PointerEvent', 'pointermove', at, { relatedTarget: null });
      firePointer(el, 'MouseEvent', 'mousemove', at, { relatedTarget: null });
      return;
    }
    var prevChain = prev ? ancestorChainOf(prev) : [];
    var newChain = ancestorChainOf(el);
    var left = [];
    var entered = [];
    var i;
    for (i = 0; i < prevChain.length; i++) { if (newChain.indexOf(prevChain[i]) < 0) left.push(prevChain[i]); }
    for (i = 0; i < newChain.length; i++) { if (prevChain.indexOf(newChain[i]) < 0) entered.push(newChain[i]); }
    if (prev) {
      firePointer(prev, 'PointerEvent', 'pointerout', at, { relatedTarget: el });
      for (i = 0; i < left.length; i++) firePointer(left[i], 'PointerEvent', 'pointerleave', at, { bubbles: false, cancelable: false, composed: false, relatedTarget: el });
      firePointer(prev, 'MouseEvent', 'mouseout', at, { relatedTarget: el });
      for (i = 0; i < left.length; i++) firePointer(left[i], 'MouseEvent', 'mouseleave', at, { bubbles: false, cancelable: false, composed: false, relatedTarget: el });
    }
    firePointer(el, 'PointerEvent', 'pointerover', at, { relatedTarget: prev });
    for (i = entered.length - 1; i >= 0; i--) firePointer(entered[i], 'PointerEvent', 'pointerenter', at, { bubbles: false, cancelable: false, composed: false, relatedTarget: prev });
    firePointer(el, 'MouseEvent', 'mouseover', at, { relatedTarget: prev });
    for (i = entered.length - 1; i >= 0; i--) firePointer(entered[i], 'MouseEvent', 'mouseenter', at, { bubbles: false, cancelable: false, composed: false, relatedTarget: prev });
    // move events carry no related target in a browser;
    // only the boundary events above own that field.
    firePointer(el, 'PointerEvent', 'pointermove', at, { relatedTarget: null });
    firePointer(el, 'MouseEvent', 'mousemove', at, { relatedTarget: null });
    try { globalThis.__e2eTauriHoveredEl = el; } catch (e) {}
  }
  // The element or the control it is drawn in, as the text of a button.
  function isInDisabledControl(el) {
    return walkSelfAndAncestors(el, function (cur) {
      return /^(BUTTON|INPUT|SELECT|TEXTAREA)$/.test(cur.tagName) && cur.matches(':disabled');
    });
  }
  // What the pointer touches at a point of the top page.
  function elementAt(at) {
    var hit = null;
    var scope = document;
    var origin = document.documentElement;
    while (scope) {
      var here = fromTop(origin, at);
      var inner = scope.elementFromPoint(here.x, here.y);
      if (!inner || inner === hit) break;
      hit = inner;
      var doc = frameDocOf(hit);
      origin = doc ? doc.documentElement : hit;
      scope = doc || hit.shadowRoot;
    }
    return hit;
  }
  // The point stays for the whole sequence: the pointer is where it went down,
  // even when the page moves the element.
  function fireClick(el, count, at, isKept) {
    movePointerTo(el, at);
    withCapture(el, at, function (settle) {
      // A page that refuses the pointer gets no mouse events, and no focus moves.
      var mouse = firePointer(el, 'PointerEvent', 'pointerdown', at, { buttons: 1, pressure: 0.5 });
      if (mouse && firePointer(el, 'MouseEvent', 'mousedown', at, { detail: count, buttons: 1 })) {
        var before = focusedEl();
        forgetSelection(el);
        moveFocusForTap(el);
        isKept = isKept || keepsSelection(before);
        if (!isKept) putCaretAt(el, at, count);
      }
      firePointer(settle() || el, 'PointerEvent', 'pointerup', at);
      settle(true);
      if (mouse) firePointer(el, 'MouseEvent', 'mouseup', at, { detail: count });
    });
    // A dispatched click would activate it.
    if (!isInDisabledControl(el)) firePointer(el, 'PointerEvent', 'click', at, { detail: count });
    return isKept;
  }
  // The other button: it gives the focus too. Windows opens the menu when the
  // button goes up, and the other systems when it goes down.
  function fireSecondaryClick(el, at) {
    var late = /^Win/.test(navigator.platform || '');
    function menu() { firePointer(el, 'PointerEvent', 'contextmenu', at, { button: 2, buttons: late ? 0 : 2 }); }
    movePointerTo(el, at);
    withCapture(el, at, function (settle) {
      var mouse = firePointer(el, 'PointerEvent', 'pointerdown', at, { button: 2, buttons: 2, pressure: 0.5 });
      if (!mouse || firePointer(el, 'MouseEvent', 'mousedown', at, { button: 2, buttons: 2, detail: 1 })) moveFocusForTap(el);
      if (!late) menu();
      firePointer(settle() || el, 'PointerEvent', 'pointerup', at, { button: 2 });
      settle(true);
      if (mouse) firePointer(el, 'MouseEvent', 'mouseup', at, { button: 2, detail: 1 });
    });
    if (late) menu();
  }
  // A slider or a drag asks to keep the pointer, which a browser grants only to
  // a real one. For the time of a tap, this is what answers. 'settle' says who
  // has it, and tells the page of a change; with true, the pointer went up.
  function withCapture(el, at, run) {
    var view = winOf(el);
    var proto = view.Element && view.Element.prototype;
    if (!proto || !proto.setPointerCapture) { run(function () { return null; }); return; }
    var wanted = null;
    var holder = null;
    var own = { setPointerCapture: proto.setPointerCapture, releasePointerCapture: proto.releasePointerCapture, hasPointerCapture: proto.hasPointerCapture };
    proto.setPointerCapture = function (id) { if (id === 1) wanted = this; else own.setPointerCapture.call(this, id); };
    proto.releasePointerCapture = function (id) { if (id !== 1) own.releasePointerCapture.call(this, id); else if (wanted === this) wanted = null; };
    proto.hasPointerCapture = function (id) { return id === 1 ? wanted === this : own.hasPointerCapture.call(this, id); };
    try {
      run(function (isUp) {
        if (isUp) wanted = null;
        var next = wanted;
        if (holder && holder !== next) firePointer(holder, 'PointerEvent', 'lostpointercapture', at, { cancelable: false });
        if (next && holder !== next) firePointer(next, 'PointerEvent', 'gotpointercapture', at, { cancelable: false, buttons: 1 });
        holder = next;
        return holder;
      });
    } finally {
      for (var name in own) proto[name] = own[name];
    }
  }
  // A field without the focus remembers what was selected in it, and WebView2
  // brings that back: it would look as if the page had just selected it.
  function forgetSelection(el) {
    var field = isBlink ? tapFocusTarget(el) : null;
    if (field && field !== focusedEl() && isTextLikeEl(field)) setCaret(field, field.selectionStart, field.selectionStart);
  }
  // Whether the field that this tap gave the focus to selected its text by
  // itself, as with select() on focus. WebKit loses that selection to the click.
  function keepsSelection(before) {
    var field = focusedEl();
    if (!isBlink || !field || field === before) return false;
    if (isCEEl(field)) {
      var selection = docOf(field).defaultView.getSelection();
      return !!selection && !selection.isCollapsed && field.contains(selection.anchorNode);
    }
    return isTextLikeEl(field) && field.selectionStart !== field.selectionEnd;
  }
  // How many characters of a line of text come before a position in it.
  function charactersBefore(el, x) {
    var st = winOf(el).getComputedStyle(el);
    var text = String(el.value);
    var pen = docOf(el).createElement('canvas').getContext('2d');
    pen.font = st.font || st.fontStyle + ' ' + st.fontWeight + ' ' + st.fontSize + ' ' + st.fontFamily;
    var left = x - el.getBoundingClientRect().x - (parseFloat(st.borderLeftWidth) || 0) - (parseFloat(st.paddingLeft) || 0) + el.scrollLeft;
    for (var i = 0; i < text.length; i++) {
      if (left < (pen.measureText(text.slice(0, i)).width + pen.measureText(text.slice(0, i + 1)).width) / 2) return i;
    }
    return text.length;
  }
  // Where the word at a position begins and ends, or null between words: "it's"
  // and "12.50" are one, and quotes and dashes are in none.
  function wordAt(text, position) {
    var words = Array.from(new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)).filter(function (part) { return part.isWordLike; });
    function holding(at) { return words.filter(function (part) { return part.index <= at && at < part.index + part.segment.length; })[0]; }
    var word = holding(position) || holding(position - 1);
    return word ? { from: word.index, to: word.index + word.segment.length } : null;
  }
  // The second click of two selects the word under it.
  function selectWordAt(field, position) {
    var text = String(field.value);
    if (inputTypeOf(field) === 'password') { setCaret(field, 0, text.length); return; }
    var word = wordAt(text, position);
    if (word) setCaret(field, word.from, word.to);
  }
  // A click puts the caret where it is. Giving the focus by a script leaves it
  // at the start, or selects all the text in WebKit.
  function putCaretAt(el, at, count) {
    var field = focusedEl();
    if (!field || !walkSelfAndAncestors(el, function (cur) { return cur === field; })) return;
    var here = fromTop(field, at);
    var doc = docOf(field);
    var root = field.getRootNode();
    try {
      // WebKit counts from the start of the line in a text that was there before
      // the field was in the page. Written again, it counts from the start.
      if (!isBlink && field.tagName === 'TEXTAREA' && /\\n/.test(field.value)) {
        var text = field.value;
        var scrolled = field.scrollTop;
        nativeSet(field, text + ' ');
        nativeSet(field, text);
        field.scrollTop = scrolled;
      }
      // What is in a shadow root is found only by who names the root.
      var hit = doc.caretPositionFromPoint ? doc.caretPositionFromPoint(here.x, here.y, root.host ? { shadowRoots: [root] } : {}) : null;
      if (isCEEl(field)) {
        var range = root.host ? hit && { startContainer: hit.offsetNode, startOffset: hit.offset }
          : doc.caretRangeFromPoint ? doc.caretRangeFromPoint(here.x, here.y) : null;
        if (range && field.contains(range.startContainer)) {
          var selection = (root.getSelection ? root : doc.defaultView).getSelection();
          selection.collapse(range.startContainer, range.startOffset);
          // The word can go on in the next piece of text, so the webview finds it.
          var word = count === 2 ? wordAt(String(range.startContainer.data || ''), range.startOffset) : null;
          if (word) {
            if (range.startOffset < word.to) selection.modify('move', 'forward', 'character');
            selection.modify('move', 'backward', 'word');
            selection.modify('extend', 'forward', 'word');
            // Windows takes the space after it too.
            for (var i = 0; i < 9 && /\\s$/.test(String(selection)); i++) selection.modify('extend', 'backward', 'character');
          }
        }
        return;
      }
      if (!isTextLikeEl(field)) return;
      var end = String(field.value).length;
      var position = hit && hit.offsetNode === field ? hit.offset
        : field.tagName === 'TEXTAREA' || inputTypeOf(field) === 'password' ? end : charactersBefore(field, here.x);
      position = Math.min(position, end);
      setCaret(field, position, position);
      if (count === 2) selectWordAt(field, position);
    } catch (e) {}
  }
  // At the point that was asked for, or in the middle of the element.
  function actWithPointer(el) {
    var point = payload.point;
    if (kind === 'hover') movePointerTo(el, point || pointOf(el));
    else if (kind === 'secondaryTap') fireSecondaryClick(el, point || pointOf(el));
    else var isKept = fireClick(el, 1, point || pointOf(el));
    if (kind === 'doubleTap') {
      // The first tap can put something else under the pointer.
      var second = point ? elementAt(point) || el : el;
      fireClick(second, 2, point || pointOf(second), isKept);
      firePointer(second, 'MouseEvent', 'dblclick', point || pointOf(second), { detail: 2 });
    }
    return { ok: true };
  }
  var action = payload.action;
  var kind = action.kind;
  if (payload.refId === 'root' && kind === 'swipe') {
    scrollMain(action.direction);
    return { ok: true };
  }
  if (kind === 'keyboard-type') {
    var target = focusedEl();
    if (action.isRest) {
      // WebKit takes the focus from a field that is disabled, but the keys go to
      // it again once it is not, unless something else has the focus by then.
      var locked = globalThis.__e2eTauriLocked;
      if (!isBlink && locked && locked.isConnected && !takesFocusEvents(target)) target = locked;
      if (!takesText(target)) return { ok: true, left: action.text };
    }
    if (!isEditable(target)) return err('NOT_ACTIONABLE', 'keyboard.type: no editable element has focus (activeElement is ' + (target ? target.tagName : 'none') + ')');
    return whenDone(typeText(target, String(action.text || ''), !!action.replace), function (isTyped) {
      return isTyped ? typed() : err('UNSUPPORTED_CAPABILITY', 'keyboard.type: text insertion into this contenteditable was refused by the editor (insertText failed)');
    });
  }
  if (kind === 'keyboard-press') {
    var kt = focusedEl() || document.body;
    return execPress(kt, payload.parsedKey);
  }
  var point = payload.point;
  if (point) {
    var where = kind + ' at (' + point.x + ', ' + point.y + '): ';
    var touched = elementAt(point);
    if (!touched) return err('NOT_ACTIONABLE', where + 'the point is outside the page');
    if (touched.tagName === 'IFRAME' && !frameDocOf(touched)) return err('UNSUPPORTED_CAPABILITY', where + 'the content of an iframe from another origin is out of reach');
    return actWithPointer(touched);
  }
  var el = findById(payload.refId);
  if (!el) return err('NODE_STALE', 'node ' + payload.refId + ' is gone');
  if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') {
    if (kind === 'tap' || kind === 'doubleTap' || kind === 'secondaryTap' || kind === 'fill' || kind === 'press') {
      return err('NOT_ACTIONABLE', 'node ' + payload.refId + ' is disabled');
    }
  }
  var waiting = null;
  switch (kind) {
    case 'tap':
    case 'doubleTap':
    case 'secondaryTap':
    case 'hover':
      if ((waiting = outOfReach(el))) return waiting;
      if (!payload.scrolled && !isTouchable(el) && bringIntoView(el)) return { ok: true, scrolled: true };
      return actWithPointer(el);
    case 'focus':
      if ((waiting = outOfReach(el))) return el.disabled === true ? err('NOT_ACTIONABLE', 'node ' + payload.refId + ' is disabled') : waiting;
      moveFocus(el);
      if (el.getRootNode().activeElement !== el) return err('NOT_ACTIONABLE', 'focus: node ' + payload.refId + ' did not receive focus');
      return { ok: true };
    case 'scrollIntoView':
      // At once: the CLI reads where it is right after, to tap a position in it.
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return { ok: true };
    case 'fill':
      if (!isEditable(el)) return err('NOT_ACTIONABLE', 'fill: node ' + payload.refId + ' is not an editable input, textarea, or contentEditable');
      if ((waiting = outOfReach(el))) return waiting;
      // Its text would go to the line after it, in Chromium, once it is empty.
      if (isCEEl(el) && editorOf(el) !== el && !el.getBoundingClientRect().height) return err('NOT_ACTIONABLE', 'fill: node ' + payload.refId + ' has no height of its own, so its text could go to the line after it');
      return whenDone(typeText(el, String(action.value == null ? '' : action.value), true), function (isTyped) {
        return isTyped ? typed() : err('UNSUPPORTED_CAPABILITY', 'fill: text insertion into this contenteditable was refused by the editor (insertText failed)');
      });
    case 'clear':
      if (!isEditable(el)) return err('NOT_ACTIONABLE', 'clear: node ' + payload.refId + ' is not editable');
      if ((waiting = outOfReach(el))) return waiting;
      if (isCEEl(el)) focusEditor(editorOf(el));
      else moveFocus(el);
      if (!clearValue(el)) return err('UNSUPPORTED_CAPABILITY', 'clear: deleting this contenteditable was refused by the editor (delete failed)');
      if (isCEEl(el)) announceClear(editorOf(el));
      return { ok: true };
    case 'press': {
      var pressTarget = el;
      if (!isFocusableEl(el)) {
        var owner = activeDescendantOwnerOf(el);
        if (owner) pressTarget = owner;
        else if (isActiveDescendantItemEl(el)) return err('NOT_ACTIONABLE', 'press: node ' + payload.refId + ' is not focusable, has a composite item role relying on aria-activedescendant, and no focusable owner claims it; refusing to dispatch keys to an element that cannot receive keyboard focus');
        // Any other non-focusable target dispatches to itself as
        // at baseline (shortcut/scroll containers).
      }
      if ((waiting = outOfReach(pressTarget))) return waiting;
      moveFocus(pressTarget);
      return execPress(pressTarget, payload.parsedKey);
    }
    case 'swipe':
      scrollContainerOf(el, action.direction);
      return { ok: true };
    default:
      return err('UNSUPPORTED_CAPABILITY', 'action ' + kind + ' is not supported by the tauri engine');
  }
})`;

export function performScript(payload: PerformPayload): string {
  return `${PERFORM_SOURCE}(${JSON.stringify(payload)})`;
}

/**
 * Whether the page has heard of the last scroll, or `'hidden'` when it has not
 * and draws no frame that would tell. A new page has none.
 */
export const SCROLL_HEARD_SOURCE =
  "!globalThis.__e2eTauriScroll || globalThis.__e2eTauriScroll.heard || (document.visibilityState === 'hidden' && 'hidden')";

/** Map an in-page result sentinel to an EngineError (or undefined = ok). */
export function throwIfActionError(result: unknown, ref: NodeRef): void {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new EngineError(
      "ENGINE_FAILURE",
      `tauri engine: perform returned no usable result for node ${ref.id} (got ${result === null ? "null" : Array.isArray(result) ? "array" : typeof result})`,
      { retryable: false },
    );
  }
  const r = result as { __e2eError?: unknown; message?: unknown };
  if (typeof r.__e2eError !== "string") return;
  const code = r.__e2eError as ActionErrorCode;
  const message =
    typeof r.message === "string"
      ? r.message
      : `action failed on node ${ref.id} (${code})`;
  throw new EngineError(
    (["NODE_STALE", "NOT_ACTIONABLE", "UNSUPPORTED_CAPABILITY"].includes(
      code,
    )
      ? code
      : "ENGINE_FAILURE") as ActionErrorCode,
    message,
    { retryable: code === "NODE_STALE" },
  );
}
