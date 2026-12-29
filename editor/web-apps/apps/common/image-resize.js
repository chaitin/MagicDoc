/* SPDX-License-Identifier: AGPL-3.0-only */
// Resize the view while dragging. Only the final width enters history and collaboration.
const grips = [
  ['resize-left', -1, 0, '左侧'], ['resize-right', 1, 0, '右侧'],
  ['corner-nw', -1, -1, '左上角'], ['corner-ne', 1, -1, '右上角'],
  ['corner-sw', -1, 1, '左下角'], ['corner-se', 1, 1, '右下角'],
];

export function createImageResize({frame, img, container, editable, getWidth, commit,
  toolbar, centered = () => false, minWidth = 24, focusEditor}) {
  frame.classList.add('image-resize-frame');
  const ownToolbar = !toolbar;
  let controls, group, badge, field, presets, drag, observer, pane;
  let selected = false;

  function available() {
    const block = typeof container === 'function' ? container() : container;
    const style = getComputedStyle(block);
    return Math.max(1, Math.floor(block.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)));
  }

  function show(width) {
    frame.style.width = width ? width + 'px' : '';
  }

  function apply(width) {
    if (!editable() || !frame.isConnected) return;
    const next = width == null ? null : Math.max(minWidth, Math.min(2400, available(), Math.round(width)));
    if (next !== getWidth()) commit(next);
    sync();
  }

  function layout() {
    if (!toolbar || drag || !frame.isConnected || (!selected && !frame.matches(':hover, :focus-within'))) return;
    const rect = frame.getBoundingClientRect();
    const bounds = pane?.getBoundingClientRect();
    const left = Math.max(0, bounds?.left ?? 0) + 10;
    const right = Math.min(innerWidth, bounds?.right ?? innerWidth) - 10;
    const max = available();
    const width = Math.round(rect.width);
    frame.toggleAttribute('data-small-image', width < 44 || rect.height < 52);
    if (field && document.activeElement !== field) field.value = width;
    presets?.forEach((btn, pct) => btn.setAttribute('aria-pressed', String(width === Math.round(max * pct / 100))));
    toolbar.style.maxWidth = Math.max(0, right - left) + 'px';
    toolbar.toggleAttribute('data-compact', right - left < (ownToolbar ? 236 : 440));
    const w = toolbar.offsetWidth;
    const x = Math.max(left, Math.min(right - w, rect.left + (rect.width - w) / 2));
    toolbar.style.left = Math.round(x - rect.left) + 'px';
    const top = Math.max(0, bounds?.top ?? 0);
    const bottom = Math.min(innerHeight, bounds?.bottom ?? innerHeight);
    const space = toolbar.offsetHeight + 16;
    const above = rect.top - top >= space;
    const below = !above && bottom - rect.bottom >= space;
    toolbar.toggleAttribute('data-below', below);
    // A tall photo can fill the entire scrolling pane.
    toolbar.style.top = above || below ? '' : Math.max(12, top - rect.top + 12) + 'px';
    toolbar.style.bottom = above || below ? '' : 'auto';
  }

  function start(event, x, y) {
    if (drag || !editable() || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    const from = frame.getBoundingClientRect();
    const max = Math.min(2400, available());
    const factor = centered() ? 2 : 1;
    const saved = getWidth();
    let width = Math.round(from.width);
    const id = event.pointerId;
    handle.setPointerCapture(id);
    frame.dataset.resizing = 'true';
    document.body.classList.add('rich-image-is-resizing');
    const listeners = new AbortController();
    const options = {signal:listeners.signal, capture:true};
    function move(e) {
      if (e.pointerId !== id) return;
      const dx = (e.clientX - event.clientX) * x * factor;
      const dy = (e.clientY - event.clientY) * y * from.width / Math.max(1, from.height);
      const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
      width = Math.min(max, Math.max(Math.min(minWidth, Math.round(from.width)), Math.round(from.width + delta)));
      show(width);
      badge.textContent = width + ' × ' + Math.round(width * from.height / Math.max(1, from.width)) + ' px';
      badge.hidden = false;
    }
    function finish(save) {
      listeners.abort();
      drag = null;
      if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
      delete frame.dataset.resizing;
      document.body.classList.remove('rich-image-is-resizing');
      badge.hidden = true;
      if (save && width !== Math.round(from.width) && saved === getWidth()) apply(width);
      else sync();
    }
    drag = {cancel:() => finish(false), saved};
    window.addEventListener('pointermove', move, options);
    window.addEventListener('pointerup', e => { if (e.pointerId === id) finish(true); }, options);
    for (const type of ['pointercancel', 'lostpointercapture']) {
      handle.addEventListener(type, e => { if (e.pointerId === id) finish(false); }, options);
    }
    window.addEventListener('blur', drag.cancel, {signal:listeners.signal});
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    }, options);
  }

  function mount() {
    if (controls) return;
    controls = document.createElement('span');
    controls.className = 'image-size-controls';
    badge = document.createElement('span');
    badge.className = 'rich-image-size-badge';
    badge.hidden = true;
    controls.append(badge);
    for (const [part, x, y, label] of grips) {
      const handle = document.createElement('span');
      handle.className = 'rich-image-' + part.split('-')[0] + ' rich-image-' + part;
      handle.title = '拖动' + label + '等比缩放图片';
      handle.addEventListener('pointerdown', e => start(e, x, y));
      controls.append(handle);
    }
    if (ownToolbar) {
      toolbar = document.createElement('span');
      toolbar.className = 'rich-image-toolbar';
      toolbar.setAttribute('role', 'toolbar');
      toolbar.setAttribute('aria-label', '图片大小');
      controls.append(toolbar);
    }
    frame.append(controls);
    group = document.createElement('span');
    group.className = 'image-size-tools';
    toolbar.append(group);
    const inputWrap = document.createElement('label');
    inputWrap.className = 'image-size-input';
    field = document.createElement('input');
    field.type = 'text';
    field.inputMode = 'numeric';
    field.maxLength = 4;
    field.setAttribute('aria-label', '图片宽度（像素）');
    inputWrap.append(field);
    group.append(inputWrap);
    let original;
    field.addEventListener('focus', () => {
      original = field.value;
      field.select();
    });
    field.addEventListener('pointerdown', e => e.stopPropagation());
    field.addEventListener('blur', () => {
      if (field.value !== original && /^\d+$/.test(field.value) && Number(field.value)) apply(Number(field.value));
      else layout();
    });
    field.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        if (e.key === 'Escape') field.value = original;
        field.blur();
        focusEditor?.();
      }
    });
    function button(title, action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rich-image-tool';
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.addEventListener('mousedown', e => e.preventDefault());
      btn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        action();
      });
      group.append(btn);
      return btn;
    }
    presets = new Map();
    for (const pct of [50, 75, 100]) {
      const btn = button(pct === 100 ? '铺满内容宽度' : '设为 ' + pct + '% 宽度', () => apply(available() * pct / 100));
      btn.classList.add('rich-image-tool-text');
      if (pct !== 100) btn.dataset.optional = '';
      btn.textContent = pct + '%';
      presets.set(pct, btn);
    }
    const reset = button('恢复原始大小', () => apply(null));
    reset.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11a9 9 0 1 1 2 7M3 4v7h7"/></svg>';
    toolbar.addEventListener('click', e => e.stopPropagation());
    observer = new ResizeObserver(layout);
    observer.observe(frame);
  }

  function sync() {
    const enabled = editable();
    frame.toggleAttribute('data-resizable', enabled);
    if (drag && (!enabled || getWidth() !== drag.saved)) return drag.cancel();
    if (!drag) show(getWidth());
    if (controls) {
      controls.hidden = !enabled;
      group.hidden = !enabled;
    }
    if (selected || frame.matches(':hover, :focus-within')) layout();
  }

  function activate() {
    if (editable()) mount();
    if (!pane) {
      pane = frame.closest('.markdown-preview, .rich-scroll, .tableWrapper');
      pane?.addEventListener('scroll', layout, {passive:true});
    }
    layout();
  }
  function deactivate() {
    if (selected || frame.matches(':hover, :focus-within')) return;
    pane?.removeEventListener('scroll', layout);
    pane = null;
  }
  function touch(e) {
    if (e.target === img && !focusEditor && !img.closest('a') && editable()) frame.focus({preventScroll:true});
  }
  if (!focusEditor) frame.tabIndex = 0;
  frame.addEventListener('pointerenter', activate);
  frame.addEventListener('pointerleave', deactivate);
  frame.addEventListener('focusin', activate);
  frame.addEventListener('focusout', deactivate);
  frame.addEventListener('pointerdown', touch);
  if (!ownToolbar) mount();
  sync();
  return {
    sync,
    select(value) {
      selected = value;
      if (selected) activate();
      else deactivate();
    },
    destroy() {
      observer?.disconnect();
      pane?.removeEventListener('scroll', layout);
      frame.removeEventListener('pointerenter', activate);
      frame.removeEventListener('pointerleave', deactivate);
      frame.removeEventListener('focusin', activate);
      frame.removeEventListener('focusout', deactivate);
      frame.removeEventListener('pointerdown', touch);
      drag?.cancel();
    },
  };
}
