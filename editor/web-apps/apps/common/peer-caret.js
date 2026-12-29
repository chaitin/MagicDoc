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

// Position after both editors have applied their decorations. Keep labels
// inside the scrolling pane and put neighboring names on opposite sides.
export function watchPeerLabels(root, signal) {
  const pane = root.closest('.cm-scroller, .rich-scroll') || root;
  const carets = root.getElementsByClassName('peer-caret');
  let frame;
  function position() {
    frame = null;
    const bounds = pane.getBoundingClientRect();
    const boxes = Array.from(carets, caret => {
      const label = caret.firstElementChild;
      const bar = caret.getBoundingClientRect();
      return {label, bar, width:label.offsetWidth, height:label.offsetHeight};
    });
    let previous;
    for (const {label, bar, width, height} of boxes) {
      const nearRight = bar.left + width > bounds.right - 6;
      const sameLine = previous && Math.abs(bar.top - previous.top) < height;
      const alignEnd = nearRight || (sameLine && previous.right > bar.left && bar.right - width > bounds.left + 6);
      const left = alignEnd ? bar.right - width : bar.left;
      const overlap = sameLine && previous.right > left + 2 && !previous.below;
      const below = bar.top - height < bounds.top || overlap;
      label.classList.toggle('align-end', !!alignEnd);
      label.classList.toggle('below', !!below);
      previous = {top:bar.top, right:left + width, below};
    }
  }
  function schedule() {
    if (carets.length && frame == null) frame = requestAnimationFrame(position);
  }
  const resize = new ResizeObserver(schedule);
  resize.observe(pane);
  pane.addEventListener('scroll', schedule, {passive:true, signal});
  signal.addEventListener('abort', () => {
    resize.disconnect();
    cancelAnimationFrame(frame);
  }, {once:true});
  return schedule;
}
