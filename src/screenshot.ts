/**
 * What a screenshot must not show: password fields, and what comes from a page
 * the engine cannot look into. The page hides them while the picture is taken.
 * `opacity` keeps the layout and the focus, and inline and `!important` it
 * holds against the styles, the transitions and the animations of the app.
 */
const PAGE_SOURCE = `
  const look = (root, seen) => {
    seen.roots.push(root);
    for (const el of root.querySelectorAll('*')) lookAt(el, seen);
    return seen;
  };
  const lookAt = (el, seen) => {
    if (el.localName === 'input' && el.type === 'password') seen.secret.push(el);
    if (['iframe', 'frame', 'object', 'embed'].includes(el.localName)) {
      let inside = null;
      try { inside = el.contentDocument; } catch (e) {}
      if (inside) look(inside, seen); else seen.secret.push(el);
    }
    if (el.shadowRoot) look(el.shadowRoot, seen);
  };
  const nothing = () => ({ secret: [], roots: [] });
  const opacityOf = (el) => el.ownerDocument.defaultView.getComputedStyle(el).opacity;
  const showAgain = ({ el, css, styled }) => {
    const old = document.createElement('i').style;
    old.cssText = css;
    const ours = (name, value) =>
      el.style.getPropertyValue(name) === value && el.style.getPropertyPriority(name) === 'important';
    const giveBack = (name) => {
      const value = old.getPropertyValue(name);
      if (value) el.style.setProperty(name, value, old.getPropertyPriority(name));
    };
    if (ours('opacity', '0')) {
      el.style.removeProperty('opacity');
      giveBack('opacity');
    }
    // Read in between, or a transition of the app would start from here. The
    // frame it was in can be gone.
    if (el.ownerDocument.defaultView) opacityOf(el);
    if (ours('transition-property', 'none')) {
      el.style.removeProperty('transition');
      ['transition', ...[...old].filter((name) => name.startsWith('transition-'))].forEach(giveBack);
    }
    // Read first: WebKit does not remove an attribute it has yet to write.
    if (!styled && !el.getAttribute('style')) el.removeAttribute('style');
  };
`;

/** Hides them and gives how many there are, once the page has drawn it. */
export const HIDE_SCRIPT = `(async () => {
  ${PAGE_SOURCE}
  // Of a run that ended in the middle, in an app that stayed open.
  const left = window.__e2eTauriHidden;
  if (left) {
    left.watcher.disconnect();
    left.hidden.forEach(showAgain);
  }
  const { secret, roots } = look(document, nothing());
  const hidden = secret.map((el) => {
    const before = { el, css: el.style.cssText, styled: el.hasAttribute('style') };
    el.style.setProperty('transition', 'none', 'important');
    el.style.setProperty('opacity', '0', 'important');
    return before;
  });
  const records = [];
  const watcher = new MutationObserver((some) => records.push(...some));
  for (const root of roots) {
    watcher.observe(root, {
      subtree: true, childList: true, attributeFilter: ['type', 'style'], attributeOldValue: true,
    });
  }
  window.__e2eTauriHidden = { hidden, records, watcher };
  if (hidden.length > 0) {
    const drawn = new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    await Promise.race([drawn, new Promise((done) => setTimeout(done, 500))]);
  }
  return hidden.length;
})()`;

/**
 * Shows them again. Gives whether the picture taken meanwhile is safe: the same
 * page, with everything to hide hidden all the time.
 */
export const SHOW_SCRIPT = `(() => {
  ${PAGE_SOURCE}
  const state = window.__e2eTauriHidden;
  if (!state) return false;
  delete window.__e2eTauriHidden;
  const { hidden, records, watcher } = state;
  watcher.disconnect();
  const known = new Set(hidden.map(({ el }) => el));

  /** Whether the page showed one for a moment. */
  const showed = ({ type, attributeName, oldValue, target, addedNodes }) => {
    if (type === 'childList') {
      const seen = nothing();
      for (const node of addedNodes) {
        if (node.nodeType !== 1) continue;
        lookAt(node, seen);
        for (const el of node.querySelectorAll('*')) lookAt(el, seen);
      }
      return seen.secret.some((el) => !known.has(el));
    }
    if (attributeName === 'type') {
      return target.localName === 'input' && [String(oldValue).toLowerCase(), target.type].includes('password');
    }
    return known.has(target) && !String(oldValue).includes('opacity: 0 !important');
  };

  try {
    return !records.some(showed) &&
      look(document, nothing()).secret.every((el) => known.has(el) && opacityOf(el) === '0');
  } finally {
    hidden.forEach(showAgain);
  }
})()`;
