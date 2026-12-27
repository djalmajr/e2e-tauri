/**
 * Whether a person can reach an element, or it is `inert` or behind the modal
 * dialog on top of its document. Shared by the reader and the actions.
 * It needs `FRAME_BOX_SOURCE` in the same scope.
 * In-page source: no template literals or `${}` inside.
 */
export const REACH_SOURCE = `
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
  // The dialog on top of a document, of all the modal ones that are open.
  function topModalOf(doc, modals) {
    var own = modals.filter(function (modal) { return docOf(modal) === doc; });
    return own.length ? openModal(focusedEl(doc), own) : null;
  }
  // Why a person cannot reach the element now, or nothing when it can be. Only
  // the dialog on top counts, which took the focus as it opened. What contains it
  // can be reached: Escape on <body> closes it.
  function whyUnreachable(el) {
    if (hasInertSelfOrAncestor(el)) return 'is inside an inert subtree';
    var modals = collectAll().filter(isModal);
    for (var cur = el; cur; cur = frameHostOf(docOf(cur))) {
      var top = topModalOf(docOf(cur), modals);
      if (top && isBehind(cur, top) && !walkSelfAndAncestors(top, function (around) { return around === cur; })) return 'is behind an open modal dialog';
    }
    return '';
  }`;
