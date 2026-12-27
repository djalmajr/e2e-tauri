/** The elements directly in one. In-page source, as below. */
export const CHILDREN_SOURCE = `
  // A form gives its fields as properties: one named 'children' hides the rest.
  function childrenOf(el) {
    if (el.tagName !== 'FORM') return el.children || [];
    return Array.prototype.filter.call(el.childNodes, function (node) { return node.nodeType === 1; });
  }`;

/**
 * Whether a person can reach an element, or it is `inert`, or behind the modal
 * dialog on top of its document or what is in fullscreen there. Shared by the reader and the actions.
 * It needs `FRAME_BOX_SOURCE` in the same scope.
 * In-page source: no template literals or `${}` inside.
 */
export const REACH_SOURCE = `${CHILDREN_SOURCE}
  function docOf(el) {
    try { if (el && el.ownerDocument) return el.ownerDocument; } catch (e) {}
    return document;
  }
  function winOf(el) {
    try { var v = docOf(el).defaultView; if (v) return v; } catch (e) {}
    return window;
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
      var kids = childrenOf(el);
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
  // What a person cannot use, as the web engine of e2e says it. The property is
  // of the element alone, or of a component of the app: a fieldset disables what
  // is in it too, except in its first legend.
  function isNativelyDisabled(el) {
    if (el.disabled === true) return true;
    // The browser leaves the fieldset out for these two.
    if (/^(OPTION|OPTGROUP)$/.test(el.tagName)) return el.matches('optgroup[disabled] option, fieldset[disabled] > :not(legend:first-of-type) *');
    // A form gives its fields as properties: one of them can be named 'matches'.
    return el.tagName !== 'FORM' && el.matches(':disabled');
  }
  var DISABLED_ROLES = /^(application|button|composite|gridcell|group|input|link|menuitem|scrollbar|separator|tab|checkbox|columnheader|combobox|grid|listbox|menu|menubar|menuitemcheckbox|menuitemradio|option|radio|radiogroup|row|rowheader|searchbox|select|slider|spinbutton|switch|tablist|textbox|toolbar|tree|treegrid|treeitem)$/;
  // Also by the aria-disabled of what it is in, for a role that can have one.
  function isDisabled(el) {
    if (isNativelyDisabled(el)) return true;
    var said = el.getAttribute('aria-disabled');
    var role = (el.getAttribute('role') || '').trim().split(' ')[0].toLowerCase();
    var takesIt = role ? DISABLED_ROLES.test(role)
      : /^(BUTTON|INPUT|SELECT|TEXTAREA|OPTION|OPTGROUP|FIELDSET|DETAILS|HR|TR|TH)$/.test(el.tagName) || (el.tagName === 'A' && el.hasAttribute('href'));
    var cur = el;
    while (takesIt && cur && said !== 'true' && said !== 'false') {
      cur = cur.parentElement || cur.getRootNode().host;
      said = cur && cur.getAttribute('aria-disabled');
    }
    return said === 'true';
  }
  // What a tap on an element uses: the button it is drawn in, or the field of
  // its label, unless something in the label can take the tap for itself.
  function usedByTap(el) {
    var takesTap = false;
    for (var cur = el; cur; cur = parentOf(cur)) {
      var role = cur.getAttribute('role') || '';
      if (/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(cur.tagName) || /^(button|checkbox|radio)$/.test(role)) return cur;
      if (cur.tagName === 'LABEL') return !takesTap && cur.control || el;
      if (role === 'link' || cur.tagName === 'SUMMARY' || /-/.test(cur.tagName) || cur.isContentEditable || cur.hasAttribute('tabindex')) takesTap = true;
    }
    return el;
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
  function isAround(el, inner) {
    return walkSelfAndAncestors(inner, function (cur) { return cur === el; });
  }
  // The element itself: WebKit says it of the host of a shadow root too, when
  // what is in fullscreen is in there.
  function isFullscreen(el) {
    if (el.shadowRoot && el.shadowRoot.fullscreenElement) return false;
    return [':fullscreen', ':-webkit-full-screen'].some(function (state) {
      try { return el.matches(state); } catch (e) { return false; }
    });
  }
  // What is in fullscreen in a document, also in a shadow root. A form of the page
  // can have the name of the property, or a frame of another origin, which throws.
  function fullscreenIn(doc) {
    try {
      var el = doc.fullscreenElement || doc.webkitFullscreenElement;
      while (el && el.shadowRoot && el.shadowRoot.fullscreenElement) el = el.shadowRoot.fullscreenElement;
      return el && isFullscreen(el) ? el : null;
    } catch (e) { return null; }
  }
  // Whether an element is in one that is in fullscreen in its document, below
  // 'end' when there is one. One can be in fullscreen under another.
  function isInFullscreen(el, end) {
    var inside = false;
    walkSelfAndAncestors(el, function (cur) {
      if (cur === end || docOf(cur) !== docOf(el)) return true;
      inside = isFullscreen(cur);
      return inside;
    });
    return inside;
  }
  // An open modal dialog is out of the inertness of what is around it in its
  // document, and so is what is in fullscreen, though not of its own, nor of that
  // of the frames it is in. Only the property counts: the attribute does nothing
  // on an SVG.
  function hasInertSelfOrAncestor(el) {
    var free = null;
    // The last one of the way in the document of 'cur'.
    var inDoc = el;
    return walkSelfAndAncestors(el, function (cur) {
      if (docOf(cur) !== docOf(inDoc)) inDoc = cur;
      if (cur.inert === true && docOf(cur) !== free && !(fullscreenIn(docOf(cur)) && isInFullscreen(inDoc, cur))) return true;
      if (isModal(cur)) free = docOf(cur);
      return false;
    });
  }
  function isModal(el) {
    try { return el.tagName === 'DIALOG' && el.matches(':modal'); } catch (e) { return false; }
  }
  // A dialog and the first elements in it, level by level: its panel comes early.
  function someOf(modal, limit) {
    var out = [modal];
    for (var i = 0; i < out.length; i++) {
      // An element of the page can have a property of that name.
      var shown = out[i].tagName === 'SLOT' && out[i].assignedElements ? out[i].assignedElements() : [];
      [shown, out[i].children, out[i].shadowRoot ? out[i].shadowRoot.children : []].forEach(function (els) {
        for (var j = 0; j < els.length && out.length <= limit; j++) out.push(els[j]);
      });
    }
    return out;
  }
  // The modal dialogs that a person can use, of those in 'all': the one with the
  // focus, or the one on top, which the pointer reaches. It is asked in the middle
  // of each, and then in what each holds: the middle can be no part of the dialog,
  // as with pointer-events: none. When it reaches none, the last one of the page.
  // More than one only in WebKit, where the pointer still reaches a dialog under
  // another until the page changes a style.
  function openModals(el, all) {
    var modals = all.filter(isModal);
    if (modals.length < 2) return modals;
    function modalOf(inner) {
      var found = null;
      walkSelfAndAncestors(inner, function (cur) {
        if (modals.indexOf(cur) >= 0) found = cur;
        return !!found;
      });
      return found;
    }
    var focused = modalOf(el);
    if (focused) return [focused];
    var reached = [];
    modals.forEach(function (modal) {
      function ask(part) {
        var hit = modalOf(elementAt(pointOf(part)));
        if (hit && reached.indexOf(hit) < 0) reached.push(hit);
        return reached.indexOf(modal) >= 0;
      }
      if (!ask(modal)) someOf(modal, 50).slice(1).some(ask);
    });
    return reached.length ? reached : modals.slice(-1);
  }
  // The one that takes Tab and Escape: the first that was reached. With two of
  // them, as WebKit has at times, it can be the one that is under the other.
  function openModal(el, all) { return openModals(el, all)[0] || null; }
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
  // What is over the rest of a document, of all the modal dialogs that are open:
  // the one on top, or what is in fullscreen. A dialog is over fullscreen too,
  // except in WebKit when it was open before: both can be reached then, one with
  // the pointer and the other with Tab. In WebKit, Tab still goes under a dialog
  // that opened over fullscreen, and that is refused all the same: no click lands
  // there, and an action has to wait for the dialog to close.
  function coverOf(doc, modals) {
    var own = modals.filter(function (modal) { return docOf(modal) === doc; });
    var open = own.length ? openModals(focusedEl(doc), own) : [];
    var full = fullscreenIn(doc);
    if (open.length && full) {
      var isOver = false;
      walkSelfAndAncestors(elementAt(pointOf(full)), function (cur) {
        isOver = cur === full;
        return isOver || open.indexOf(cur) >= 0;
      });
      if (!isOver) full = null;
    }
    return open.length || full ? { modals: open, full: full } : null;
  }
  // Whether it, or a frame it is in, is out of what is in fullscreen there. The
  // document of a modal dialog has that over it instead.
  function isAroundFullscreen(el, modal) {
    for (var cur = el; cur; cur = frameHostOf(docOf(cur))) {
      if (!(modal && docOf(modal) === docOf(cur)) && fullscreenIn(docOf(cur)) && !isInFullscreen(cur)) return true;
    }
    return false;
  }
  // The element alone, in the document of the cover.
  function isCovered(el, cover) {
    if (cover.modals.some(function (modal) { return !isBehind(el, modal); })) return false;
    return !(cover.full && isInFullscreen(el));
  }
  function isAroundCover(el, cover) {
    return cover.modals.some(function (modal) { return isAround(el, modal); }) || !!cover.full && isAround(el, cover.full);
  }
  // Why a person cannot reach the element now, or nothing when it can be. Only
  // the dialog on top counts, which took the focus as it opened. What contains it
  // can be reached: Escape on <body> closes it.
  function whyUnreachable(el) {
    if (hasInertSelfOrAncestor(el)) return 'is inside an inert subtree';
    var modals = collectAll().filter(isModal);
    for (var cur = el; cur; cur = frameHostOf(docOf(cur))) {
      var cover = coverOf(docOf(cur), modals);
      if (cover && isCovered(cur, cover) && !isAroundCover(cur, cover)) {
        return cover.modals.length ? 'is behind an open modal dialog' : 'is behind an element in fullscreen';
      }
    }
    return '';
  }`;
