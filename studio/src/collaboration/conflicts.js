import {closeHistory} from '@tiptap/pm/history';
import {ChangeSet} from '@codemirror/state';
import {Fragment, Slice} from '@tiptap/pm/model';
import {ReplaceStep, StepResult} from '@tiptap/pm/transform';
import {TextSelection} from '@tiptap/pm/state';

// CodeMirror splits a deletion around concurrent inserts. Use the same
// ordering for inline ProseMirror replacements, retaining the original
// slices (including marks). The placeholder characters only encode lengths.
function positions(step, length) {
  return ChangeSet.of({from:step.from, to:step.to, insert:' '.repeat(step.slice.size)}, length);
}

function inline(step, doc) {
  return step instanceof ReplaceStep && !step.structure && !step.slice.openStart && !step.slice.openEnd &&
    doc.resolve(step.from).parent.inlineContent && doc.resolve(step.from).sameParent(doc.resolve(step.to)) &&
    step.slice.content.content.every(node => node.isInline);
}

function changes(steps, doc) {
  let set = ChangeSet.empty(doc.content.size);
  for (const step of steps) set = set.compose(positions(step, set.newLength));
  return set;
}

// A recovered paragraph/row belongs to everyone after a peer starts writing
// in it. History may remove the shell only while it is still exactly empty.
// Only local history needs the guard. Accepted steps serialize as "replace".
class ShellStep extends ReplaceStep {
  constructor(from, to, slice, previous = Slice.empty, following = null) {
    super(from,to,slice);
    this.previous = previous;
    this.following = following;
  }
  invert() {
    return new ShellStep(this.from,this.from+this.slice.size,this.previous,this.slice,this.following);
  }
  map(mapping) {
    const step = super.map(mapping);
    return step && new ShellStep(step.from,step.to,step.slice,this.previous,this.following);
  }
  apply(doc) {
    if (!this.previous.eq(doc.slice(this.from,this.to))) return StepResult.fail('Recovered block changed');
    // Undo needs the placeholder back only if it can also remove the shell.
    if (this.following && this.from === this.to && (this.to+this.following.size > doc.content.size ||
        !this.following.eq(doc.slice(this.to,this.to+this.following.size)))) return StepResult.fail('Shell in use');
    return super.apply(doc);
  }
}

// A whole block deletion can be represented as deletion of its *contents*
// when the other writer still needs that block. Keep only the affected text
// blocks and the cells needed to preserve the table's original column layout.
function emptyBlock(node, pos, touched, clear) {
  if (node.isTextblock) {
    if (node.content.size) clear.push(new ReplaceStep(pos+1,pos+node.nodeSize-1,Slice.empty));
    return node.copy();
  }
  if (node.type.spec.tableRole !== 'row') return null;
  const cells = [];
  let start = pos+2; // Start of the first cell's content.
  for (const cell of node.content.content) {
    if (!touched.has(start-1)) {
      const empty = cell.type.createAndFill(cell.attrs);
      if (!empty) return null;
      if (!cell.content.eq(empty.content)) {
        clear.push(new ReplaceStep(start,start+cell.content.size,new Slice(empty.content,0,0)));
      }
      cells.push(empty);
    } else {
      const blocks = [];
      let inner = start;
      for (const block of cell.content.content) {
        if (touched.has(inner)) {
          if (!block.isTextblock) return null;
          blocks.push(emptyBlock(block,inner,touched,clear));
        } else clear.push(new ReplaceStep(inner,inner+block.nodeSize,Slice.empty));
        inner += block.nodeSize;
      }
      cells.push(cell.copy(Fragment.from(blocks)));
    }
    start += cell.nodeSize;
  }
  return node.copy(Fragment.from(cells));
}

// Work in the common base coordinates, including for multi-row deletions.
// Only actual surviving inserts require a container. A backspace alone, or
// typing followed by deleting the same text, must not resurrect a block.
function preserveBlocks(doc, deletes, deletedDoc, typing, typedDoc) {
  const touched = new Set(), surviving = [];
  changes(typing,doc).iterChangedRanges((from, to, start, end) => {
    // Do not replay intermediate composition into a block that no longer exists.
    if (typedDoc) surviving.push(new ReplaceStep(from,to,typedDoc.slice(start,end)));
    if (end === start) return;
    const pos = doc.resolve(from);
    for (let d = pos.depth; d > 0; d--) touched.add(pos.before(d));
  });
  if (!touched.size) return null;
  const clear = [], restore = [];
  let valid = true;
  changes(deletes,doc).iterChangedRanges((from,to,start,end) => {
    const before = doc.slice(from,to), after = deletedDoc.slice(start,end);
    if (doc.resolve(from).parent.inlineContent) {
      clear.push(new ReplaceStep(from,to,after));
      return;
    }
    if (!emptyReplacement(after)) valid = false;
    const kept = [];
    const edits = [];
    before.content.forEach((block, offset) => {
      const pos = from + offset;
      if (!touched.has(pos)) {
        edits.push(new ReplaceStep(pos,pos+block.nodeSize,Slice.empty));
      } else {
        const empty = emptyBlock(block,pos,touched,edits);
        if (empty) kept.push(empty);
        else valid = false;
      }
    });
    if (!kept.length) clear.push(new ReplaceStep(from,to,after));
    else {
      clear.push(...edits);
      // Applied in reverse, so insert beside the placeholder before removing
      // it. Direct replacement lets the first writer's undo erase the new text.
      const shell = new Slice(Fragment.from(kept),0,0);
      if (start < end) restore.push(new ShellStep(start,end,Slice.empty,after,shell));
      restore.push(new ShellStep(end,end,shell));
    }
  });
  if (!valid || !restore.length) return null;
  return {clear:clear.reverse(), restore:restore.reverse(), surviving:surviving.reverse()};
}

// Deleting the only paragraph in a block+ container leaves an empty one.
function emptyReplacement({content}) {
  return !content.size || (content.childCount === 1 &&
    content.firstChild.type.name === 'paragraph' && !content.firstChild.content.size);
}

function deletesBlock(step, doc) {
  if (!(step instanceof ReplaceStep) || step.structure || step.from >= step.to ||
      step.slice.openStart || step.slice.openEnd) return false;
  const from = doc.resolve(step.from);
  return !from.parent.inlineContent && from.sameParent(doc.resolve(step.to)) && emptyReplacement(step.slice);
}

export function mergeInline(state, plugin, local, remote, native) {
  if (!local.some(s => s.from < s.to) && !remote.some(s => s.from < s.to)) return null;
  // receiveTransaction rolls back pending steps, applies remote steps, then
  // replays mapped edits. Never guess how to rewrite joins, moves or spans.
  const n = local.length, end = n + remote.length;
  const common = native.docs[n], confirmed = native.docs[end] ?? native.doc;
  const localText = local.every((step,i) => inline(step,native.docs[n-i]));
  const remoteText = remote.every((step,i) => inline(step,native.docs[n+i]));
  const mapped = [];
  let {anchor,head} = state.selection;
  if (!localText || !remoteText) {
    if (!localText && !remoteText) return null;
    const deletes = localText ? remote : local;
    if (!deletes.every((step,i) => {
      const doc = native.docs[localText ? n+i : n-i];
      return inline(step,doc) || deletesBlock(step,doc);
    })) return null;
    const plan = preserveBlocks(common,deletes,localText ? confirmed : state.doc,
      localText ? local : remote,localText ? state.doc : null);
    if (!plan) return null;
    if (localText) {
      // The server already removed the container. Recreate its empty shell
      // before replaying the local text into its original paragraph/cell.
      mapped.push(...plan.restore);
      remote = plan.clear;
      local = plan.surviving;
    } else {
      // The server has the text. Delete around it so undo and future typing
      // still refer to that very same text, not a copy of the whole row.
      local = plan.clear;
      for (const step of plan.restore) {
        anchor = step.getMap().map(anchor);
        head = step.getMap().map(head);
      }
    }
  }

  let over = changes(remote,common);
  for (const step of local) {
    const change = positions(step,over.length);
    change.map(over).iterChanges((from,to,start,_,text) => {
      mapped.push(new ReplaceStep(start, start+to-from, text.length ? step.slice : Slice.empty));
    });
    over = over.map(change,true);
  }
  let doc = confirmed;
  for (const step of mapped) {
    const result = step.apply(doc);
    if (result.failed) return null;
    doc = result.doc;
  }
  if (doc.eq(native.doc)) return null;

  // Discard only the old pending queue. Remap history and decorations through
  // the rollback and remote steps, then record the transformed local changes
  // as ordinary undoable edits. Wire versions are maintained by rich-sync.
  const without = state.reconfigure({plugins:state.plugins.filter(p => p !== plugin)});
  const reset = without.tr.setMeta('addToHistory',false).setMeta('rebased',n);
  for (const step of native.steps.slice(0,end)) reset.step(step);
  const base = without.apply(reset).reconfigure({plugins:state.plugins});
  const replay = closeHistory(base.tr);
  for (const step of mapped) replay.step(step);
  replay.setSelection(TextSelection.between(replay.doc.resolve(over.mapPos(anchor)),replay.doc.resolve(over.mapPos(head))));
  return {base,replay};
}
