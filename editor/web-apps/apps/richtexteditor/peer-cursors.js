import {Plugin, PluginKey} from '@tiptap/pm/state';
import {sendableSteps} from 'prosemirror-collab';
import {createPeerCaret, watchPeerLabels} from '../common/peer-caret';

const key = new PluginKey('richPeerCursors');
const identity = peer => JSON.stringify([peer.id || '', peer.client]);
const valid = (doc, pos) => Number.isInteger(pos) && pos >= 0 && pos <= doc.content.size && doc.resolve(pos).parent.inlineContent;

function coordinates(view, head) {
  const bar = view.coordsAtPos(head);
  // The overlay doesn't inherit clipping from folded blocks or scrollable text.
  if (bar.bottom <= bar.top) return null;
  const {node} = view.domAtPos(head);
  const container = node.nodeType === 1 ? node : node.parentElement;
  const scroller = container?.closest('.rich-code-body, .tableWrapper');
  if (scroller && scroller.scrollWidth > scroller.clientWidth) {
    const bounds = scroller.getBoundingClientRect();
    // scrollWidth is rounded to whole pixels, text coordinates are not.
    if (bar.left < bounds.left - 1 || bar.left > bounds.right + 1) return null;
  }
  return bar;
}

// A non-editable widget beside the local caret can break Chrome's IME range.
// Keep only positions in ProseMirror. The actual bars and names are siblings
// of the editable DOM, so they never split a text node or enter the selection.
export const peerCursors = new Plugin({
  key,
  state:{
    init:() => new Map(),
    apply(tr, previous) {
      const fresh = tr.getMeta(key);
      if (fresh) return fresh;
      if (!tr.docChanged || !previous.size) return previous;
      const mapped = new Map();
      for (const [id, peer] of previous) {
        const head = tr.mapping.map(peer.head);
        if (valid(tr.doc, head)) mapped.set(id, {...peer, head});
      }
      return mapped;
    },
  },
  view(view) {
    const canvas = view.dom.parentElement;
    const controller = new AbortController();
    const nodes = new Map();
    const schedule = watchPeerLabels(canvas, controller.signal, caret => coordinates(view, Number(caret.dataset.head)));
    function update() {
      const peers = key.getState(view.state);
      for (const [id, node] of nodes) {
        if (peers.get(id)?.key !== node.key) {
          node.caret.remove();
          nodes.delete(id);
        }
      }
      for (const [id, peer] of peers) {
        if (!nodes.has(id)) {
          const caret = createPeerCaret(peer, 'rich');
          canvas.append(caret);
          nodes.set(id, {caret, key:peer.key});
        }
        const {caret} = nodes.get(id);
        if (caret.dataset.head !== String(peer.head)) caret.dataset.head = peer.head;
      }
      schedule();
    }
    update();
    return {
      update(view, prev) {
        if (key.getState(prev) !== key.getState(view.state)) update();
      },
      destroy() {
        controller.abort();
        for (const {caret} of nodes.values()) caret.remove();
      },
    };
  },
});

export function paintCursors(editor, peers, pendingPeers = []) {
  const {doc} = editor.state;
  const previous = key.getState(editor.state);
  const next = new Map();
  // These clients are still focused but haven't confirmed the new version.
  // Reuse the positions mapped by local edits, never their old wire offsets.
  for (const peer of pendingPeers) {
    const id = identity(peer);
    if (previous.has(id)) next.set(id, previous.get(id));
  }
  const pending = sendableSteps(editor.state)?.steps || [];
  for (const peer of peers) {
    let head = peer.head;
    for (const step of pending) head = step.getMap().map(head);
    if (valid(doc, head)) next.set(identity(peer), {...peer, head});
  }
  if (previous.size === next.size && [...next].every(([id, peer]) => {
    const old = previous.get(id);
    return old?.key === peer.key && old.head === peer.head;
  })) return;
  editor.view.dispatch(editor.state.tr.setMeta(key, next).setMeta('addToHistory', false));
}
