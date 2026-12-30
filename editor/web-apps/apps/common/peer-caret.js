/* SPDX-License-Identifier: AGPL-3.0-only */
export function createPeerCaret(peer, kind) {
  const caret = document.createElement('span');
  caret.className = 'peer-caret ' + kind + '-peer-caret';
  caret.style.setProperty('--peer', peer.color);
  caret.setAttribute('aria-label', peer.name + '的光标');
  const label = document.createElement('span');
  label.className = 'peer-label';
  label.textContent = peer.name;
  caret.append(label);
  return caret;
}

// Markdown has inline bars. Rich text supplies viewport coordinates for bars
// outside contenteditable. Read all geometry before updating the labels.
export function watchPeerLabels(root, signal, coords) {
  const pane = root.closest('.cm-scroller, .rich-scroll') || root;
  const carets = root.getElementsByClassName('peer-caret');
  let frame;
  function position() {
    frame = null;
    const bounds = pane.getBoundingClientRect();
    const origin = coords && root.getBoundingClientRect();
    let boxes = Array.from(carets, caret => {
      const label = caret.firstElementChild;
      const bar = coords ? coords(caret) : caret.getBoundingClientRect();
      return {caret, label, bar, width:label.offsetWidth, height:label.offsetHeight};
    });
    if (coords) {
      boxes = boxes.filter(({caret, bar}) => {
        caret.style.visibility = bar ? '' : 'hidden';
        if (!bar) caret.style.left = caret.style.top = '0px';
        return bar;
      });
      boxes.sort((a, b) => a.bar.top - b.bar.top || a.bar.left - b.bar.left);
    }
    const placed = [];
    for (const {caret, label, bar, width, height} of boxes) {
      if (coords) {
        caret.style.left = (bar.left - origin.left) + 'px';
        caret.style.top = (bar.top - origin.top) + 'px';
        caret.style.height = (bar.bottom - bar.top) + 'px';
      }
      // Consider every occupied label. Alternating above/below the previous
      // one would put the third name directly on top of the first.
      const anchor = coords ? bar.left : bar.right;
      const alignEnd = anchor + width > bounds.right - 6;
      const left = alignEnd ? anchor - width : anchor - 2;
      const right = left + width;
      const neighbors = placed.filter(p => left < p.right + 2 && right > p.left - 2)
        .sort((a, b) => a.top - b.top);
      const above = bar.top + 1 - height, below = bar.bottom - 1;
      let up = above, down = below;
      // Visit each obstacle in the direction of travel, including labels
      // on adjacent lines and taller names that wrap onto a second line.
      for (let i = neighbors.length - 1; i >= 0; i--) {
        const p = neighbors[i];
        if (p.bottom > up - 2 && p.top < up + height + 2) up = p.top - height - 2;
      }
      for (const p of neighbors) {
        if (p.top < down + height + 2 && p.bottom > down - 2) down = p.bottom + 2;
      }
      const useBelow = up < bounds.top || (down + height <= bounds.bottom && down - below < above - up);
      const top = useBelow ? down : up;
      label.classList.toggle('align-end', alignEnd);
      label.classList.toggle('below', useBelow);
      label.style.transform = 'translateY(' + (top - (useBelow ? below : above)) + 'px)';
      placed.push({left, right, top, bottom:top + height});
    }
  }
  function schedule() {
    if (carets.length && frame == null) frame = requestAnimationFrame(position);
  }
  const resize = new ResizeObserver(schedule);
  resize.observe(pane);
  if (coords) {
    resize.observe(root);
    root.addEventListener('scroll', schedule, {passive:true, capture:true, signal});
    root.addEventListener('load', schedule, {capture:true, signal});
  }
  pane.addEventListener('scroll', schedule, {passive:true, signal});
  signal.addEventListener('abort', () => {
    resize.disconnect();
    cancelAnimationFrame(frame);
  }, {once:true});
  return schedule;
}
