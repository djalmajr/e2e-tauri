import type { SemanticNode } from "e2e/engine";
import { FRAME_BOX_SOURCE } from "./frame-box.ts";
import { CHILDREN_SOURCE, REACH_SOURCE } from "./reach.ts";

/**
 * Minimal in-page semantic reader. Runs inside the Tauri webview through one `execute_js`:
 * role, accessible name (simplified HTML-AAM: aria-label/labelledby/label,
 * name-from-content for button/heading/link/..., placeholder fallback for
 * text controls), direct text, value, rect, `data-testid`, and states.
 * Every kept element is stamped with `Symbol.for('e2e.observation.ref')`
 * so `perform` can re-find it by id in a later `execute_js`.
 *
 * An `IFRAME` is kept as an `iframe` boundary node (name from
 * `aria-label`/`aria-labelledby`, else its `title`), never skipped:
 * a same-origin frame's `contentDocument` is read into its children
 * (rects offset into the host viewport, nested frames to depth 4),
 * while a cross-origin or sandboxed frame whose document is not
 * accessible carries the text marker `(frame content not readable)`
 * so a pane holding only a frame never reads as an empty success.
 *
 * With `onlyReachable`, for the screen of an agent, it leaves out what is
 * `inert`, or behind the modal dialog on top of its document or what is in
 * fullscreen there, and still looks inside for these, also in what is
 * `aria-hidden`. A name keeps the text of what is left out.
 *
 * The reader is a self-contained string: no imports, no template literals
 * or `${}` inside (it lives in a template literal here).
 *
 * Entry transitions (ui-sdk menus, for example): they mount at opacity 0 with
 * `data-starting-style`, removed on the next animation frame before
 * opacity transitions to 1. `ENTRY_PENDING_SOURCE` counts such entry
 * elements and `ENTRY_SETTLE_SOURCE` waits (bounded, parked on
 * `globalThis.__e2eTauriEntrySettle`) for them to finish, so an
 * observation does not read an open dropdown as empty. The reader
 * itself also treats an opacity-0 element carrying
 * `data-starting-style` or a running opacity animation toward a
 * non-zero value as visible; an element resting at opacity 0 with
 * no running entry transition stays hidden.
 */

/**
 * Shared in-page helper (injected into the reader, pending-probe and
 * settle sources): does this element have a running opacity
 * transition/animation whose end opacity is non-zero? A CSSTransition
 * reports `transitionProperty` and keyframe end values; a WAAPI
 * opacity animation reports keyframes only. A transition restricted
 * to other properties, or keyframes that never mention opacity, is
 * not an opacity entry. When only `transitionProperty: opacity|all`
 * is known, the transition moves toward the element's target style;
 * at computed opacity exactly 0 that is an entry from the floor (a
 * fade-out reaches computed 0 only as it finishes).
 */
const ENTRY_ANIM_HELPER = `function animEndOpacity(a) {
  try {
    var tp = a && typeof a.transitionProperty === 'string' ? a.transitionProperty : '';
    if (tp && tp !== 'opacity' && tp !== 'all') return -1;
    var fx = a && a.effect ? a.effect : null;
    if (fx && typeof fx.getKeyframes === 'function') {
      var kfs = fx.getKeyframes();
      if (kfs && kfs.length) {
        for (var i = kfs.length - 1; i >= 0; i--) {
          var op = kfs[i] ? kfs[i].opacity : undefined;
          if (op !== undefined && op !== null && op !== '') { var v = parseFloat(String(op)); return isNaN(v) ? -1 : v; }
        }
        return -1;
      }
    }
    if (tp === 'opacity' || tp === 'all') return 1;
    return -1;
  } catch (e) { return -1; }
}
function hasOpacityAnimTowardNonzero(el) {
  var list = null;
  try { list = el && typeof el.getAnimations === 'function' ? el.getAnimations() : null; } catch (e) { list = null; }
  if (!list || !list.length) return false;
  for (var i = 0; i < list.length; i++) {
    var a = list[i];
    if (!a) continue;
    // A paused one shows nothing until the page plays it.
    if (a.playState === 'finished' || a.playState === 'idle' || a.playState === 'paused') continue;
    if (animEndOpacity(a) > 0) return true;
  }
  return false;
}`;

/** Pending-entry scan shared by the probe and settle sources. */
const ENTRY_SCAN_HELPER = `${ENTRY_ANIM_HELPER}${CHILDREN_SOURCE}
function entryPendingCount() {
  var count = 0;
  function visit(el, doc, frameDepth) {
    if (!el || !el.tagName) return;
    var pending = false;
    try { if (el.hasAttribute && el.hasAttribute('data-starting-style')) pending = true; } catch (e) {}
    if (!pending) {
      try {
        var view = doc && doc.defaultView ? doc.defaultView : (typeof window !== 'undefined' ? window : null);
        var st = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(el) : (typeof getComputedStyle === 'function' ? getComputedStyle(el) : null);
        if (st && st.opacity !== undefined && st.opacity !== null && String(st.opacity) !== '' && parseFloat(String(st.opacity)) === 0 && hasOpacityAnimTowardNonzero(el)) pending = true;
      } catch (e) {}
    }
    if (pending) count++;
    var kids = childrenOf(el);
    for (var i = 0; i < kids.length; i++) visit(kids[i], doc, frameDepth);
    var sr = null;
    try { sr = el.shadowRoot; } catch (e) { sr = null; }
    if (sr) { var sk = sr.children || []; for (var j = 0; j < sk.length; j++) visit(sk[j], doc, frameDepth); }
    if (el.tagName === 'IFRAME' && frameDepth < 4) {
      try {
        var fd = el.contentDocument;
        if (fd && fd.documentElement) visit(fd.documentElement, fd, frameDepth + 1);
      } catch (e) {}
    }
  }
  try {
    var homeDoc = typeof document !== 'undefined' ? document : null;
    if (homeDoc && homeDoc.documentElement) visit(homeDoc.documentElement, homeDoc, 0);
  } catch (e) {}
  return count;
}`;
export const READER_SOURCE = `(function (opts) {
  var REF = Symbol.for('e2e.observation.ref');
  var g = globalThis;
  if (typeof g.__e2eTauriNextId !== 'number') g.__e2eTauriNextId = 1;
  var cap = opts.nodeCap;
  var count = 0;
  var truncated = false;
  var SKIP = { SCRIPT: 1, STYLE: 1, TEMPLATE: 1, HEAD: 1, NOSCRIPT: 1, SVG: 1, MATH: 1, CANVAS: 1, VIDEO: 1, AUDIO: 1, OBJECT: 1, EMBED: 1, LINK: 1, META: 1, TITLE: 1, BR: 1, WBR: 1 };
  function norm(s) { return String(s == null ? '' : s).replace(/[ \\t\\r\\n\\u00a0]+/g, ' ').trim(); }
  function cut(s, n) { return s.length > n ? s.slice(0, n) : s; }
  ${ENTRY_ANIM_HELPER}${FRAME_BOX_SOURCE}${REACH_SOURCE}
  // One look at the page, so that one with no modal dialog and nothing inert
  // asks nothing of each element.
  var everything = opts.onlyReachable ? collectAll() : [];
  var modals = everything.filter(isModal);
  var hasInert = everything.some(function (el) { return el.inert === true; });
  // What is over the document being read: the dialog on top, or fullscreen.
  var cover = null;
  // The element alone: what is over the rest can be inside it.
  function isLeftOut(el) {
    return (hasInert && hasInertSelfOrAncestor(el)) || (!!cover && (isCovered(el, cover) || isStillHidden(el)));
  }
  // Whether an aria-hidden that has what is over the page in it comes before that.
  function isStillHidden(el) {
    var hidden = false;
    walkSelfAndAncestors(el, function (cur) {
      if (cover.modals.indexOf(cur) >= 0 || cur === cover.full || docOf(cur) !== docOf(el)) return true;
      return (hidden = cur.getAttribute('aria-hidden') === 'true' && isAroundCover(cur, cover));
    });
    return hidden;
  }
  // Whether nothing in an element is for this read.
  function isAllLeftOut(el) {
    return isLeftOut(el) && !(cover && isAroundCover(el, cover));
  }
  // What this read found, for the text of the nodes a locator matches. The
  // root of the tree is the window, which shows the page.
  var found = g.__e2eTauriFound = { root: document.documentElement };
  function stamp(el) {
    var id = el[REF];
    if (id === undefined) {
      id = 'n' + (g.__e2eTauriNextId++);
      try { el[REF] = id; } catch (e) { Object.defineProperty(el, REF, { value: id, configurable: true }); }
    }
    found[id] = el;
    return id;
  }
  function styleOf(el, doc) {
    try {
      var view = doc && doc.defaultView ? doc.defaultView : null;
      return view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(el) : getComputedStyle(el);
    } catch (e) { return null; }
  }
  // An aria-hidden around what is over the page, or on it, does not hide that.
  function isHiddenHere(el, doc) {
    return isHidden(el, doc) && (isNotDrawn(el, doc) || !cover || !isAroundCover(el, cover));
  }
  // The element alone: a child can be visible inside it.
  function isInvisible(el, doc) {
    var st = styleOf(el, doc);
    return !!st && (st.visibility === 'hidden' || st.visibility === 'collapse');
  }
  // The element and everything in it.
  function isHidden(el, doc) {
    if (el.getAttribute('aria-hidden') === 'true') return true;
    return isNotDrawn(el, doc);
  }
  function isNotDrawn(el, doc) {
    // The property of a form can be a field with this name.
    if (el.tagName === 'FORM' ? el.hasAttribute('hidden') : el.hidden) return true;
    var st = styleOf(el, doc);
    return !!st && st.display === 'none';
  }
  // The element and what is in it, except what is open in the top layer.
  function isTransparent(el, doc) {
    var st = styleOf(el, doc);
    if (!st) return false;
    // Any positive opacity -- a mid-transition value included --
    // stays visible. Entry exceptions: an element still carrying
    // data-starting-style (presence has not removed it yet) or with
    // a running opacity transition/animation toward a non-zero
    // value is entering, not resting hidden; an element resting at
    // opacity 0 with no such transition stays hidden.
    if (st.opacity !== undefined && st.opacity !== null && String(st.opacity) !== '' && parseFloat(String(st.opacity)) === 0) {
      try { if (el.hasAttribute && el.hasAttribute('data-starting-style')) return false; } catch (e) {}
      if (hasOpacityAnimTowardNonzero(el)) return false;
      return true;
    }
    return false;
  }
  // An open popover or modal dialog is drawn over the page, without the
  // opacity of what it is in.
  function isInTopLayer(el) {
    return [':popover-open', ':modal'].some(function (state) {
      try { return el.matches(state); } catch (e) { return false; }
    });
  }
  // The first role that ARIA has, as a browser reads the attribute. The CLI
  // calls an image 'image', also when a test asks for 'img'.
  var ROLES = ' alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid gridcell group heading image img insertion link list listbox listitem log main mark marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph presentation progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem ';
  function explicitRole(el) {
    var asked = norm(el.getAttribute('role')).toLowerCase().split(' ');
    for (var i = 0; i < asked.length; i++) {
      if (asked[i] && ROLES.indexOf(' ' + asked[i] + ' ') >= 0) return asked[i] === 'img' ? 'image' : asked[i];
    }
    return null;
  }
  function isNothing(role) { return role === 'presentation' || role === 'none'; }
  function hasText(el, attribute) { return !!norm(el.getAttribute(attribute)); }
  function isNamed(el) { return hasText(el, 'aria-label') || hasText(el, 'aria-labelledby') || hasText(el, 'title'); }
  var GLOBAL_ARIA = 'atomic busy controls current describedby details dropeffect flowto grabbed hidden keyshortcuts live owns relevant roledescription'.split(' ');
  // What takes the focus, or says something to a screen reader, is there for
  // it whatever 'role="presentation"' says.
  function keepsItsRole(el) {
    if (hasText(el, 'aria-label') || hasText(el, 'aria-labelledby')) return true;
    if (GLOBAL_ARIA.some(function (name) { return el.hasAttribute('aria-' + name); })) return true;
    if (el.hasAttribute('tabindex')) return true;
    if (/^(BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return !isNativelyDisabled(el);
    return el.tagName === 'A' && el.hasAttribute('href');
  }
  // Also from inside a shadow root.
  function closest(el, selector) {
    for (var cur = el; cur && cur.closest; cur = cur.getRootNode ? cur.getRootNode().host : null) {
      var found = cur.closest(selector);
      if (found) return found;
    }
    return null;
  }
  // A list or a table that is only for looks takes the role of its parts too.
  function isPartOfNothing(el, whole) {
    var owner = el.closest ? el.closest(whole) : null;
    return !!owner && isNothing(explicitRole(owner)) && !keepsItsRole(owner);
  }
  function roleOfHeaderCell(el) {
    var scope = (el.getAttribute('scope') || '').toLowerCase();
    if (scope === 'row' || scope === 'rowgroup') return 'rowheader';
    if (scope === 'col' || scope === 'colgroup') return 'columnheader';
    // Beside a cell with data, it is the header of the row.
    return [el.previousElementSibling, el.nextElementSibling].some(function (side) {
      return !!side && side.tagName === 'TD' && !!norm(side.textContent);
    }) ? 'rowheader' : 'columnheader';
  }
  function roleOfInput(el) {
    var type = (el.getAttribute('type') || 'text').toLowerCase();
    switch (type) {
      case 'button': case 'submit': case 'reset': case 'image': case 'file': return 'button';
      case 'checkbox': case 'radio': return type;
      case 'range': return 'slider';
      case 'number': return 'spinbutton';
      case 'hidden': return 'none';
    }
    if (el.list && !/^(password|color|date|datetime-local|month|time|week)$/.test(type)) return 'combobox';
    return type === 'search' ? 'searchbox' : 'textbox';
  }
  var SECTIONS = 'article, aside, main, nav, section, [role=article], [role=complementary], [role=main], [role=navigation], [role=region]';
  function roleOf(el) {
    var ex = explicitRole(el);
    if (ex && !(isNothing(ex) && keepsItsRole(el))) return ex;
    var tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) return 'heading';
    switch (tag) {
      case 'A': return el.hasAttribute('href') ? 'link' : 'generic';
      case 'BUTTON': return 'button';
      case 'INPUT': return roleOfInput(el);
      case 'TEXTAREA': return 'textbox';
      case 'SELECT': return el.hasAttribute('multiple') || el.size > 1 ? 'listbox' : 'combobox';
      case 'OPTION': return 'option';
      case 'NAV': return 'navigation';
      case 'MAIN': return 'main';
      // Those of the page, not of one of its parts.
      case 'HEADER': return closest(el, SECTIONS) ? 'generic' : 'banner';
      case 'FOOTER': return closest(el, SECTIONS) ? 'generic' : 'contentinfo';
      case 'ASIDE': return 'complementary';
      case 'ARTICLE': return 'article';
      case 'UL': case 'OL': return 'list';
      case 'LI': return isPartOfNothing(el, 'ul, ol') ? 'generic' : 'listitem';
      case 'TABLE': return 'table';
      case 'TR': return isPartOfNothing(el, 'table') ? 'generic' : 'row';
      case 'TD': case 'TH': {
        if (isPartOfNothing(el, 'table')) return 'generic';
        if (tag === 'TH') return roleOfHeaderCell(el);
        var table = closest(el, 'table');
        return table && /^(grid|treegrid)$/.test(explicitRole(table) || '') ? 'gridcell' : 'cell';
      }
      case 'IMG': return el.getAttribute('alt') === '' && !hasText(el, 'title') && !keepsItsRole(el) ? 'presentation' : 'image';
      case 'SUMMARY': return 'button';
      case 'PROGRESS': return 'progressbar';
      case 'HR': return 'separator';
      case 'IFRAME': return 'iframe';
      case 'P': return 'paragraph';
    }
    if (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false') return 'textbox';
    switch (tag) {
      case 'OUTPUT': return 'status';
      case 'DIALOG': return 'dialog';
      case 'METER': return 'meter';
      case 'FIGURE': return 'figure';
      case 'MENU': return 'list';
      case 'SEARCH': return 'search';
      case 'FIELDSET': case 'DETAILS': case 'OPTGROUP': case 'ADDRESS': return 'group';
      case 'THEAD': case 'TBODY': case 'TFOOT': return isPartOfNothing(el, 'table') ? 'generic' : 'rowgroup';
      // These two are landmarks only when they have a name.
      case 'SECTION': return isNamed(el) ? 'region' : 'generic';
      case 'FORM': return isNamed(el) ? 'form' : 'generic';
      default: return 'generic';
    }
  }
  // The roles whose name is what they hold, when nothing else names them.
  var NAME_FROM_CONTENT = { button: 1, cell: 1, checkbox: 1, columnheader: 1, gridcell: 1, heading: 1, link: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, option: 1, radio: 1, row: 1, rowheader: 1, switch: 1, tab: 1, tooltip: 1, treeitem: 1 };
  var NO_WORDS = { SCRIPT: 1, STYLE: 1, TEMPLATE: 1, NOSCRIPT: 1, HEAD: 1 };
  function partsOf(el) {
    var shown = null;
    if (el.tagName === 'SLOT' && typeof el.assignedNodes === 'function') shown = el.assignedNodes();
    if (shown && shown.length) return shown;
    try { if (el.shadowRoot) return el.shadowRoot.childNodes; } catch (e) {}
    return el.childNodes;
  }
  // What else adds its content to the name of what it is in. A group or a menu
  // does not: a tree item is not named by the items inside it.
  var ADDS_CONTENT = { caption: 1, code: 1, contentinfo: 1, definition: 1, deletion: 1, emphasis: 1, generic: 1, insertion: 1, list: 1, listitem: 1, mark: 1, none: 1, paragraph: 1, presentation: 1, region: 1, rowgroup: 1, strong: 1, subscript: 1, superscript: 1, table: 1, term: 1, time: 1 };
  // The words in an element, as a screen reader says them: without what is
  // hidden, and with a space where a line or a box ends. 'walk' has
  //   seen: what is being named, so that a label does not repeat its field
  //   hidden: what names is hidden itself, so its parts count all the same
  //   content: the name comes from the content, where only some roles count
  //   referenced: this is what an aria-labelledby points to
  function wordsIn(el, doc, walk) {
    if (walk.seen.indexOf(el) >= 0) return '';
    var inside = { seen: walk.seen.concat([el]), hidden: walk.hidden, content: walk.content, referenced: walk.referenced };
    var silent = (!walk.hidden && isInvisible(el, doc)) || (el.isContentEditable === true && isMasked(el, doc));
    var parts = partsOf(el);
    var out = '';
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (part.nodeType === 3) { if (!silent) out += part.textContent; continue; }
      if (part.nodeType !== 1 || NO_WORDS[part.tagName] || (!walk.hidden && isHidden(part, doc))) continue;
      var words = inside.seen.indexOf(part) >= 0 ? '' : nameOfPart(part, doc, inside);
      var st = styleOf(part, doc);
      var apart = part.tagName === 'BR' || !!st && !!st.display && st.display !== 'inline';
      out += apart ? ' ' + words + ' ' : words;
    }
    return out;
  }
  function childWith(el, tag) {
    var kids = el.children;
    for (var i = 0; i < kids.length; i++) if (String(kids[i].tagName).toUpperCase() === tag) return kids[i];
    return null;
  }
  var CAPTIONS = { FIELDSET: 'LEGEND', FIGURE: 'FIGCAPTION', TABLE: 'CAPTION' };
  // A field that shows dots instead of what is in it.
  function isMasked(el, doc) {
    if ((el.getAttribute('type') || '').toLowerCase() === 'password') return true;
    var st = styleOf(el, doc);
    return !!st && !!st.webkitTextSecurity && st.webkitTextSecurity !== 'none';
  }
  // What an element adds to the name of what it is in.
  function nameOfPart(el, doc, walk) {
    if (!walk.referenced && hasText(el, 'aria-labelledby')) {
      var pointed = namesByReference(el, doc, walk.seen.concat([el]));
      if (pointed) return pointed;
    }
    var tag = String(el.tagName).toUpperCase();
    var type = tag === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    // A field says what is in it, unless that is a secret.
    if ((tag === 'TEXTAREA' || tag === 'INPUT' && !/^(checkbox|radio|none)$/.test(roleOfInput(el))) && !isMasked(el, doc)) {
      if (el.value) return String(el.value);
    }
    if (tag === 'SELECT') {
      var chosen = [];
      var options = el.options || [];
      for (var i = 0; i < options.length; i++) if (options[i] && options[i].selected) chosen.push(norm(options[i].textContent));
      return chosen.join(' ');
    }
    var aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    if (tag === 'IMG' || tag === 'AREA') return norm(el.getAttribute('alt')) || norm(el.getAttribute('title'));
    if (tag === 'SVG') { var drawn = childWith(el, 'TITLE'); return drawn ? drawn.textContent : ''; }
    if (type) return { submit: 'Submit', reset: 'Reset', image: norm(el.getAttribute('alt')) }[type] || (/^(button|checkbox|radio|slider)$/.test(roleOfInput(el)) ? norm(el.getAttribute('title')) : '');
    if (tag === 'TEXTAREA') return '';
    if (walk.content) {
      var role = roleOf(el);
      // So does the text of an editor, and that of an <address>.
      var adds = ADDS_CONTENT[role] || NAME_FROM_CONTENT[role] || role === 'textbox' || role === 'searchbox' || (tag === 'ADDRESS' && !explicitRole(el));
      if (!adds) {
        var caption = CAPTIONS[tag] ? childWith(el, CAPTIONS[tag]) : null;
        return caption ? wordsIn(caption, doc, { seen: walk.seen, hidden: walk.hidden, content: false, referenced: walk.referenced }) : norm(el.getAttribute('title'));
      }
    }
    var words = wordsIn(el, doc, walk);
    return norm(words) ? words : norm(el.getAttribute('title'));
  }
  function labelsOf(el, doc) {
    if (el.labels) return Array.prototype.slice.call(el.labels).filter(function (one) { return !!one && one.nodeType === 1; });
    var label = el.id ? doc.querySelector('label[for="' + el.id.replace(/"/g, '') + '"]') : null;
    if (!label) label = closest(el, 'label');
    return label ? [label] : [];
  }
  // A label can be there only for this, hidden from everybody else.
  function namesOf(els, doc, seen, referenced) {
    return norm(els.map(function (one) {
      return norm(nameOfPart(one, doc, { seen: seen, hidden: isHidden(one, doc) || isInvisible(one, doc), content: false, referenced: referenced }));
    }).join(' '));
  }
  function namesByReference(el, doc, seen) {
    var root = el.getRootNode ? el.getRootNode() : doc;
    if (!root.getElementById) root = doc;
    var refs = norm(el.getAttribute('aria-labelledby')).split(' ').map(function (id) { return id ? root.getElementById(id) : null; });
    return namesOf(refs.filter(function (ref) { return !!ref; }), doc, seen, true);
  }
  function accName(el, role, doc) {
    var joined = namesByReference(el, doc, []);
    if (joined) return joined;
    var aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    var tag = el.tagName;
    var type = tag === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    var found = '';
    if (/^(INPUT|TEXTAREA|SELECT|BUTTON|METER|PROGRESS|OUTPUT)$/.test(tag)) found = namesOf(labelsOf(el, doc), doc, [el]);
    if (!found && /^(submit|reset|button)$/.test(type)) found = norm(el.getAttribute('value'));
    if (!found && (tag === 'IMG' || type === 'image')) found = norm(el.getAttribute('alt'));
    var caption = CAPTIONS[tag];
    if (!found && String(tag).toUpperCase() === 'SVG' && childWith(el, 'TITLE')) found = norm(childWith(el, 'TITLE').textContent);
    if (!found && caption && childWith(el, caption)) found = namesOf([childWith(el, caption)], doc, [el]);
    if (!found && NAME_FROM_CONTENT[role]) found = norm(wordsIn(el, doc, { seen: [], hidden: false, content: true, referenced: false }));
    if (!found && role !== 'generic' && role !== 'paragraph' && !isNothing(role)) found = norm(el.getAttribute('title'));
    if (!found && type === 'submit' || !found && type === 'image') found = 'Submit';
    if (!found && type === 'reset') found = 'Reset';
    if (!found && (tag === 'TEXTAREA' || /^(text|search|tel|url|email|password|number)$/.test(type))) {
      found = norm(el.getAttribute('placeholder')) || norm(el.getAttribute('aria-placeholder'));
    }
    return found;
  }
  function directText(el) {
    var out = '';
    var nodes = el.childNodes;
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].nodeType === 3) out += nodes[i].textContent || '';
    }
    return norm(out);
  }
  function childElements(el) {
    var out = [];
    var kids = childrenOf(el);
    for (var i = 0; i < kids.length; i++) out.push(kids[i]);
    var sr = null;
    try { sr = el.shadowRoot; } catch (e) { sr = null; }
    if (sr) {
      var sk = sr.children;
      for (var j = 0; j < sk.length; j++) out.push(sk[j]);
    }
    return out;
  }
  function buildInto(el, into, depth, doc, box, frameDepth) {
    // Leaving out what nobody sees or reaches does not make the read incomplete.
    if (depth > 48) { truncated = truncated || !(faded || isAllLeftOut(el)); return; }
    var kids = childElements(el);
    for (var i = 0; i < kids.length; i++) {
      if (truncated && count >= cap) return;
      visit(kids[i], into, depth, doc, box, frameDepth);
    }
  }
  // Whether the element being visited is inside a transparent one.
  var faded = false;
  function visit(child, into, depth, doc, box, frameDepth) {
    var tag = child.tagName;
    if (!tag || SKIP[tag]) return;
    if (tag === 'INPUT' && (child.getAttribute('type') || '').toLowerCase() === 'hidden') return;
    if (isHiddenHere(child, doc)) return;
    var around = faded;
    faded = isTransparent(child, doc) || (around && !isInTopLayer(child));
    visitShown(child, into, depth, doc, box, frameDepth);
    faded = around;
  }
  // e2e has no state for aria-current, and a model would see every row of a
  // list as the same. Only for an agent: in a browser, a locator with selected
  // does not match it. In a calendar, date and time are today and now, which
  // nobody chose.
  function isCurrent(el) {
    return !/^(false|date|time)?$/.test((el.getAttribute('aria-current') || '').trim());
  }
  function visitShown(child, into, depth, doc, box, frameDepth) {
    var tag = child.tagName;
    if (faded || isInvisible(child, doc) || isLeftOut(child)) {
      // Its children, not the document of a frame: nothing there can be seen or reached.
      buildInto(child, into, depth + 1, doc, box, frameDepth);
      return;
    }
    var role = roleOf(child);
    var name = '';
    // One element that the page made odd does not cost the whole read.
    try { name = accName(child, role, doc); } catch (e) {}
    var text = directText(child);
    var testId = child.getAttribute('data-testid');
    var current = opts.onlyReachable && isCurrent(child);
    // A frame is read whatever its role says.
    var interesting = tag === 'IFRAME' || !!testId || current || (role !== 'generic' && role !== 'none' && role !== 'presentation') || !!name || !!text;
    if (!interesting) { buildInto(child, into, depth + 1, doc, box, frameDepth); return; }
    count++;
    if (count > cap) { truncated = true; return; }
    var node = { ref: { id: stamp(child), revision: '' } };
    if (role) node.role = role;
    if (name) node.name = cut(name, 256);
    if (text) node.text = cut(text, 512);
    if (testId) node.testId = testId;
    if (/^H[1-6]$/.test(tag)) node.level = Number(tag.slice(1));
    var states = {};
    var r = child.getBoundingClientRect ? child.getBoundingClientRect() : null;
    if (r) node.rect = { x: Math.round(box.x + r.x * box.scaleX), y: Math.round(box.y + r.y * box.scaleY), width: Math.round(r.width * box.scaleX), height: Math.round(r.height * box.scaleY) };
    var itype = tag === 'INPUT' ? (child.getAttribute('type') || 'text').toLowerCase() : '';
    var isSecure = itype === 'password';
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (!isSecure) node.value = cut(String(child.value == null ? '' : child.value), 512);
      // states.empty is never reported on a secure field (contract:
      // absent means the engine does not say) — not even derived
      // from the withheld value.
      if (!isSecure) states.empty = String(child.value == null ? '' : child.value) === '';
      if (child.hasAttribute('readonly')) states.readonly = true;
    } else if (tag === 'SELECT') {
      if (child.value != null) node.value = cut(String(child.value), 512);
      states.empty = !child.value;
    } else {
      states.empty = norm(child.textContent) === '';
    }
    if (isSecure) states.secure = true;
    if (isDisabled(child)) states.disabled = true;
    if (itype === 'checkbox' || itype === 'radio') states.checked = !!child.checked;
    var ac = child.getAttribute('aria-checked');
    if (ac !== null && states.checked === undefined) states.checked = ac === 'true';
    var asel = child.getAttribute('aria-selected');
    if (tag === 'OPTION') states.selected = !!child.selected;
    else if (asel !== null) states.selected = asel === 'true';
    else if (current) states.selected = true;
    var aexp = child.getAttribute('aria-expanded');
    if (aexp !== null) states.expanded = aexp === 'true';
    var ap = child.getAttribute('aria-pressed');
    if (ap !== null) states.pressed = ap === 'true';
    // With nothing focused the active element is <body>.
    if (doc && child === child.getRootNode().activeElement && (child !== doc.body || child.isContentEditable)) states.focused = true;
    if (child.getAttribute('aria-readonly') === 'true') states.readonly = true;
    node.states = states;
    var attrs = {};
    var ph = child.getAttribute('placeholder');
    if (ph !== null) attrs.placeholder = ph;
    if (itype) attrs.type = itype;
    var href = child.getAttribute('href');
    if (href !== null && (tag === 'A')) attrs.href = href;
    if (tag === 'IFRAME') { var src = child.getAttribute('src'); if (src !== null) attrs.src = src; }
    if (Object.keys(attrs).length) node.attributes = attrs;
    if (isSecure) node.inputPurpose = 'password';
    into.push(node);
    var sub = [];
    if (tag === 'IFRAME') {
      var fdoc = null;
      if (frameDepth < 4) {
        try {
          var cd = child.contentDocument;
          if (cd && (cd.body || cd.documentElement)) fdoc = cd;
        } catch (e) { fdoc = null; }
      }
      if (fdoc) {
        visitPage(fdoc, sub, depth + 1, boxInside(box, frameBoxOf(child)), frameDepth + 1);
      } else {
        node.text = cut(frameDepth < 4 ? '(frame content not readable)' : '(nested frame content not read)', 512);
      }
    } else {
      buildInto(child, sub, depth + 1, doc, box, frameDepth);
    }
    if (sub.length) node.children = sub;
  }
  // From the body itself, which can hold text or be an editor. What hides
  // <html> hides the page even when the body is styled visible. depth is that
  // of what the body holds.
  function visitPage(doc, into, depth, box, frameDepth) {
    var html = doc.documentElement;
    if (!html) return;
    var outside = cover;
    cover = opts.onlyReachable ? coverOf(doc, modals) : null;
    if (!isHiddenHere(html, doc)) {
      faded = isTransparent(html, doc);
      visit(doc.body || html, into, depth - 1, doc, box, frameDepth);
    }
    cover = outside;
  }
  var roots = [];
  visitPage(document, roots, 0, { x: 0, y: 0, scaleX: 1, scaleY: 1 }, 0);
  return {
    nodes: roots,
    truncated: truncated,
    title: document.title || '',
    url: location.href,
    viewport: { width: window.innerWidth, height: window.innerHeight }
  };
})`;

/** Synchronous in-page probe: how many elements are mid-entry
 *  (`data-starting-style` present, or resting at opacity 0 with a
 *  running opacity transition/animation toward a non-zero value),
 *  across the host document, shadow roots and same-origin frames. */
export const ENTRY_PENDING_SOURCE = `(function () {
  ${ENTRY_SCAN_HELPER}
  return entryPendingCount();
})()`;

/**
 * Bounded in-page settle: parks `{done, pending, timedOut, error}` on
 * `globalThis.__e2eTauriEntrySettle`, then polls the pending count
 * every 16ms for at most 300ms while the page's own presence
 * machinery (next animation frame) removes `data-starting-style`
 * and the opacity transition lands. Returns `'started'`
 * synchronously -- the bridge does not reliably await a promise, so
 * the engine polls the parked slot.
 */
export const ENTRY_SETTLE_SOURCE = `(function () {
  var slot = { done: false, pending: null, timedOut: false, error: null };
  try { globalThis.__e2eTauriEntrySettle = slot; } catch (e) {}
  ${ENTRY_SCAN_HELPER}
  (async function () {
    try {
      var deadline = Date.now() + 300;
      var pending = entryPendingCount();
      while (pending > 0 && Date.now() < deadline) {
        await new Promise(function (resolve) { setTimeout(resolve, 16); });
        pending = entryPendingCount();
      }
      slot.pending = pending;
      slot.timedOut = pending > 0;
    } catch (e) { slot.error = String((e && e.message) || e); }
    slot.done = true;
  })();
  return 'started';
})()`;

export interface ReaderPayload {
  readonly nodes: SemanticNode[];
  readonly truncated: boolean;
  readonly title: string;
  readonly url: string;
  readonly viewport: { readonly width: number; readonly height: number };
}

/**
 * The rendered text of each node of the last read, by id. `null` where there is
 * none to add: a frame or a field shows none, and an SVG element or the host of
 * a shadow root does not say. `false` for a node of a page that is gone.
 */
export function renderedTextScript(ids: readonly string[]): string {
  return `(function (ids) {
  var found = globalThis.__e2eTauriFound || {};
  return ids.map(function (id) { return id in found && ((found[id] || {}).innerText || null); });
})(${JSON.stringify(ids)})`;
}

/** `onlyReachable` leaves out what is `inert`, or behind a modal dialog or fullscreen. */
export function readerScript(nodeCap: number, onlyReachable = false): string {
  return `${READER_SOURCE}(${JSON.stringify({ nodeCap, onlyReachable })})`;
}

export function parseReaderPayload(data: unknown): ReaderPayload {
  if (data === null || typeof data !== "object") {
    throw new Error("reader returned no payload");
  }
  const p = data as Partial<ReaderPayload>;
  return {
    nodes: Array.isArray(p.nodes) ? (p.nodes as SemanticNode[]) : [],
    truncated: p.truncated === true,
    title: typeof p.title === "string" ? p.title : "",
    url: typeof p.url === "string" ? p.url : "",
    viewport:
      p.viewport &&
      typeof p.viewport.width === "number" &&
      typeof p.viewport.height === "number"
        ? p.viewport
        : { width: 0, height: 0 },
  };
}

/** Observation trees omit `states.empty` (locate-only per the contract). */
export function stripEmptyForObservation(
  nodes: readonly SemanticNode[],
): SemanticNode[] {
  return nodes.map((node) => {
    let states = node.states;
    if (node.states !== undefined && "empty" in node.states) {
      const { empty: _empty, ...rest } = node.states;
      states = rest;
    }
    return {
      ...node,
      ...(states !== undefined ? { states } : {}),
      ...(node.children !== undefined
        ? { children: stripEmptyForObservation(node.children) }
        : {}),
    } as SemanticNode;
  });
}
