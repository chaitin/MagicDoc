import {account, trackDraft, waitForSession} from '../session';
import {loadCurrentUser} from '../im-bridge';
import {connectTransport} from './transport';
import {scheduleSync} from './scheduler';
import {peerColors, stylePeer} from './peers';
import {watchPeerLabels} from '../../../editor/web-apps/apps/common/peer-caret';
import './peers.css';

function bindComposition(root, body, composition, signal) {
  const capture = {capture:true, signal};
  let active;
  function finish() {
    if (!active) return;
    active = null;
    composition(false);
  }
  root.addEventListener('compositionstart', e => {
    active = e.target;
    composition(true);
  }, capture);
  root.addEventListener('compositionend', finish, capture);
  if (!body) return;

  // Chrome can keep the old IME range alive after ProseMirror moves the
  // selection. Let the browser finish it before changing paragraphs. Never
  // time out a live candidate list or intercept Enter used to pick a word.
  body.addEventListener('mousedown', e => {
    if (active === body && e.button === 0 && !e.defaultPrevented) body.blur();
  }, capture);
  body.addEventListener('beforeinput', e => {
    if (active !== body || e.isComposing || e.defaultPrevented ||
        !['insertParagraph', 'insertLineBreak'].includes(e.inputType)) return;
    body.blur();
    body.focus({preventScroll:true});
  }, capture);
  // A lost compositionend must not leave incoming and outgoing sync suspended.
  root.addEventListener('focusout', e => {
    if (e.target === active) finish();
  }, capture);
}

// The editor owns the unconfirmed operations and their position mapping.
// The shared client owns timing, transport, session recovery and presence.
export function connectCollaboration({kind, id, root, http, adapter, hasUploads,
  onStatus, onOnline, onConflict, leaving}) {
  const controller = new AbortController();
  const {signal} = controller;
  let nickname = '', peopleKey = '', cursorKey = '', scheduler;
  let colors = new Map();
  const positionLabels = kind === 'md' ? watchPeerLabels(root, signal) : null;
  const dirty = () => adapter.dirty() || hasUploads();
  const untrack = trackDraft(dirty);
  const transport = connectTransport({kind, id, account, http, signal,
    wake:reason => scheduler?.wake(reason)});

  function presence(result) {
    const people = result.people || [];
    const peopleJSON = JSON.stringify(people);
    if (peopleKey !== peopleJSON) {
      peopleKey = peopleJSON;
      colors = peerColors(people);
      onOnline(people.map(person => ({...person, color:colors.get(person.id)})));
      cursorKey = '';
    }
    const key = JSON.stringify([result.version, result.peers, result.pendingPeers]);
    if (cursorKey !== key) {
      cursorKey = key;
      adapter.paint((result.peers || []).map(peer => stylePeer(peer, colors)), result.pendingPeers);
      positionLabels?.();
    }
  }

  scheduler = scheduleSync({
    ...transport,
    wait:waitForSession,
    status:onStatus,
    dirty:adapter.dirty,
    request:write => adapter.request(write, nickname),
    receive(result, body) {
      const state = adapter.receive(result, body);
      if (!state.behind) presence(result);
      return state;
    },
    disconnected:() => presence({}),
    conflict(code) {
      presence({});
      controller.abort();
      if (!dirty()) location.reload();
      else onConflict(code === 409 ? '文档版本已变化，当前修改尚未保存。' : '文档已删除或权限已变更，当前修改尚未保存。');
    },
  });
  loadCurrentUser(signal).then(user => {
    if (signal.aborted) return;
    nickname = String(user?.name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
    scheduler.cursor();
  }).catch(() => {});

  const {cursor, flush, composition} = scheduler;
  bindComposition(root, adapter.compositionRoot, composition, signal);
  root.addEventListener('focusin', cursor, {signal});
  root.addEventListener('focusout', cursor, {signal});
  window.addEventListener('online', flush, {signal});
  window.addEventListener('pageshow', () => scheduler.wake(), {signal});
  window.addEventListener('blur', () => { if (adapter.dirty()) flush(); }, {signal});
  window.addEventListener('pagehide', () => { if (adapter.dirty()) flush(); }, {signal});
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flush();
    else scheduler.wake();
  }, {signal});
  // Keep the draft warning until unmount even when a conflict closes the socket.
  function beforeUnload(e) {
    if (!leaving?.() && dirty()) {
      e.preventDefault();
      e.returnValue = '';
      flush();
    }
  }
  window.addEventListener('beforeunload', beforeUnload);
  return {
    dirty, flush, cursor, changed:scheduler.changed,
    destroy() {
      scheduler.stop();
      controller.abort();
      window.removeEventListener('beforeunload', beforeUnload);
      untrack();
    },
  };
}
