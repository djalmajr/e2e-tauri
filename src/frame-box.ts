/**
 * Where an iframe draws its document, shared by the reader and the actions.
 * In-page source: no template literals or `${}` inside.
 */
export const FRAME_BOX_SOURCE = `
  // A box turns a point (x, y) of a document into (box.x + x * box.scaleX, ...).
  function frameBoxOf(frame) {
    var r = frame.getBoundingClientRect();
    var st = frame.ownerDocument.defaultView.getComputedStyle(frame);
    // offsetWidth is the width without transforms, rounded: less than a pixel
    // of difference is not a scale.
    function scale(drawn, laidOut) { return Math.abs(drawn - laidOut) < 1 || !laidOut ? 1 : drawn / laidOut; }
    var scaleX = scale(r.width, frame.offsetWidth);
    var scaleY = scale(r.height, frame.offsetHeight);
    return {
      x: r.x + (frame.clientLeft + parseFloat(st.paddingLeft)) * scaleX,
      y: r.y + (frame.clientTop + parseFloat(st.paddingTop)) * scaleY,
      scaleX: scaleX,
      scaleY: scaleY
    };
  }
  function boxInside(outer, inner) {
    return {
      x: outer.x + inner.x * outer.scaleX,
      y: outer.y + inner.y * outer.scaleY,
      scaleX: outer.scaleX * inner.scaleX,
      scaleY: outer.scaleY * inner.scaleY
    };
  }`;
