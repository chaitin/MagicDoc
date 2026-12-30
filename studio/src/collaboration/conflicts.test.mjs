import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Schema} from '@tiptap/pm/model';
import {EditorState,TextSelection} from '@tiptap/pm/state';
import {history, undo, redo} from '@tiptap/pm/history';
import {tableNodes, deleteRow, TableMap} from '@tiptap/pm/tables';
import {Step} from '@tiptap/pm/transform';
import {collab, receiveTransaction, sendableSteps} from 'prosemirror-collab';
import {mergeInline} from './conflicts.js';

const schema = new Schema({
  nodes:{doc:{content:'block+'}, paragraph:{group:'block',content:'text*'}, text:{},
    ...tableNodes({tableGroup:'block',cellContent:'paragraph+',cellAttributes:{}})},
  marks:{strong:{}},
});

const paragraph = text => schema.node('paragraph',null,text ? [schema.text(text)] : []);
const document = (...nodes) => schema.node('doc',null,nodes);
const cell = (...values)=>schema.node('table_cell',null,values.map(paragraph));
const row = (...cells)=>schema.node('table_row',null,cells);
const table = (...rows)=>schema.node('table',null,rows);

function wire(steps) {
  return steps.map(step => {
    const json = JSON.parse(JSON.stringify(step));
    const restored = Step.fromJSON(schema,json);
    assert.equal(json.stepType,'replace');
    assert.deepEqual(JSON.parse(JSON.stringify(restored)),json);
    return restored;
  });
}

function concurrent(local, remote, text = '0123456789', onReply) {
  const plugin = collab({clientID:'left'});
  const doc = typeof text === 'string' ? document(paragraph(text)) : text;
  const base = EditorState.create({doc,plugins:[plugin,history()]});
  const left = base.apply(local(base.tr));
  const other = remote(base.tr);
  const incoming = receiveTransaction(left,other.steps,other.steps.map(()=>'right'));
  const merged = mergeInline(left,plugin,sendableSteps(left).steps,other.steps,incoming);
  const state = merged ? merged.base.apply(merged.replay) : left.apply(incoming);
  // Apply the outgoing steps independently to the authoritative document.
  const pending = wire(sendableSteps(state)?.steps || []);
  const replayed = pending.reduce((doc,step)=>step.apply(doc).doc,other.doc);
  assert(state.doc.eq(replayed));
  onReply?.(pending);
  const ack = state.apply(receiveTransaction(state,pending,pending.map(()=>'left')));
  assert.equal(sendableSteps(ack),null);
  return ack;
}

function checkBoth(doc, remove, type, expected) {
  for (const [local,remote] of [[type,remove],[remove,type]]) {
    let state = concurrent(local,remote,doc);
    state.doc.check();
    assert(state.doc.eq(expected),state.doc.toString());
    const dispatch = tr => { state = state.apply(tr); };
    const changed = undo(state,dispatch);
    assert(state.doc.eq(remote(EditorState.create({doc}).tr).doc),state.doc.toString());
    if (changed) {
      assert(redo(state,dispatch));
      assert(state.doc.eq(expected));
    }
  }
}

test('deleting a paragraph keeps only surviving peer inserts in place, in either order',()=>{
  const first = paragraph('A'), middle = paragraph('旧文'), last = paragraph('B');
  const doc = document(first,middle,last), start = first.nodeSize;
  const remove = tr=>tr.delete(start,start+middle.nodeSize);
  const type = tr=>tr.setSelection(TextSelection.create(doc,start+2)).insertText('新').insertText('🌱');
  checkBoth(doc,remove,type,document(first,paragraph('新🌱'),last));
  const merged = concurrent(type,remove,doc);
  assert.equal(merged.selection.head,start+1+'新🌱'.length);
  assert.equal(merged.tr.insertText('续').doc.child(1).textContent,'新🌱续');
});

test('deleting the sole paragraph retains the replacement text and marks exactly once',()=>{
  const doc = document(paragraph('旧文'));
  const strong = schema.text('新',[schema.mark('strong')]);
  checkBoth(doc,tr=>tr.replaceWith(0,doc.content.size,paragraph('')),
    tr=>tr.replaceWith(1,3,strong),document(schema.node('paragraph',null,[strong])));
});

test('the first writer can undo a whole-document deletion without removing the recovered input',()=>{
  const doc = document(paragraph('旧文'));
  const remove = tr=>tr.delete(0,doc.content.size);
  let first = EditorState.create({doc,plugins:[collab({clientID:'right'}),history()]});
  const sent = remove(first.tr);
  first = first.apply(sent);
  first = first.apply(receiveTransaction(first,sent.steps,sent.steps.map(()=>'right')));
  const second = concurrent(tr=>tr.insertText('新',2),remove,doc,steps=>{
    first = first.apply(receiveTransaction(first,steps,steps.map(()=>'left')));
  });
  assert(first.doc.eq(second.doc));
  const dispatch = tr => { first = first.apply(tr); };
  assert(undo(first,dispatch));
  assert.deepEqual([...first.doc.textContent].sort(),[...'旧文新'].sort());
  assert(redo(first,dispatch));
  assert(first.doc.eq(second.doc));
});

test('undo and redo preserve peer input added after paragraph or row recovery',()=>{
  const tail = row(cell('A'),cell('B'));
  for (const [doc,start,pos,peerPos,afterUndo] of [
    [document(paragraph('旧')),0,1,2,document(paragraph('他'))],
    [document(paragraph('旧'),paragraph('A')),0,1,2,document(paragraph('他'),paragraph('A'))],
    [document(table(row(cell('旧'),cell('文')),tail)),1,4,4+cell('新').nodeSize,
      document(table(row(cell(''),cell('他')),tail))],
  ]) {
    const size = doc.nodeAt(start).nodeSize;
    let state = concurrent(tr=>tr.insertText('新',pos),tr=>tr.delete(start,start+size),doc);
    const dispatch = tr=>{
      const steps = wire(tr.steps);
      assert(steps.reduce((doc,step)=>step.apply(doc).doc,state.doc).eq(tr.doc));
      state = state.apply(tr);
      state = state.apply(receiveTransaction(state,steps,steps.map(()=>'left')));
    };
    // Recreate the shell through history once, then let a third writer use it.
    assert(undo(state,dispatch));
    assert(redo(state,dispatch));
    const peer = state.tr.insertText('他',peerPos);
    state = state.apply(receiveTransaction(state,peer.steps,['third']));
    const expected = state.doc;
    assert(undo(state,dispatch));
    assert(state.doc.eq(afterUndo),state.doc.toString());
    assert(redo(state,dispatch));
    assert(state.doc.eq(expected));
  }
});

test('a multi-block deletion omits cancelled typing and preserves disjoint edits in the batch',()=>{
  const doc = document(paragraph('A'),paragraph('B'),paragraph('C'),paragraph('D'));
  const remove = tr=>tr.delete(0,9).insertText('甲',2);
  const type = tr=>tr.insertText('候',4).delete(4,5).insertText('新',7).insertText('乙',1);
  checkBoth(doc,remove,type,document(paragraph('乙'),paragraph('新'),paragraph('D甲')));
});

test('deleting a table row retains the typed cell at its column without restoring siblings',()=>{
  const first = row(cell('A'),cell('B')), last = row(cell('C'),cell('D'));
  const middle = row(cell('过期'),cell('旧文'));
  const doc = document(table(first,middle,last));
  const pos = 1 + first.nodeSize + middle.firstChild.nodeSize + 4;
  const remove = () => {
    const state = EditorState.create({doc,selection:TextSelection.create(doc,pos)});
    let deleted;
    assert(deleteRow(state,tr=>{deleted=tr;}));
    return deleted;
  };
  const expected = document(table(first,row(cell(''),cell('新🌱')),last));
  assert.equal(TableMap.get(expected.firstChild).problems,null);
  checkBoth(doc,remove,tr=>tr.insertText('新🌱',pos),expected);
});

test('deleting successive rows keeps edits to multiple cells and only the edited paragraphs',()=>{
  const first = row(cell('A'),cell('B')), middle = row(cell('旧','文'),cell('未','改'));
  const last = row(cell('C'),cell('D'));
  const doc = document(table(first,middle,last)), start = 1 + first.nodeSize;
  const remove = tr=>tr.delete(start,start+middle.nodeSize).delete(1,start);
  const type = tr=>tr.insertText('右',start+middle.firstChild.nodeSize+4)
    .insertText('左',start+3+paragraph('旧').nodeSize);
  checkBoth(doc,remove,type,document(table(row(cell('左'),cell('右')),last)));
});

// Enumerate all contiguous ranges, including empty selections for typing.
function* ranges(size) {
  for (let from = 0; from <= size; from++) {
    for (let to = from; to <= size; to++) yield [from,to];
  }
}

for (const inTable of [false,true]) {
  test(`all short ${inTable ? 'row' : 'paragraph'} ranges keep the edited text in place`,()=>{
    const columns = inTable ? [0,1,2] : [0];
    const block = values => inTable ? row(...values.map(value=>cell(value))) : paragraph(values[0]);
    const wrap = nodes => inTable ? document(table(...nodes)) : document(...nodes);
    for (let count = 1; count <= 4; count++) {
      const nodes = Array.from('abcd'.slice(0,count), letter=>block(columns.map(()=>letter.repeat(2))));
      const doc = wrap(nodes);
      const boundary = index => (inTable ? 1 : 0) + index * nodes[0].nodeSize;
      for (const [start,end] of ranges(count)) {
        // A whole table deletion has different semantics and is left to ProseMirror.
        if (start === end || (inTable && end-start === count)) continue;
        const remove = tr=>tr.delete(boundary(start),boundary(end));
        for (const col of columns) {
          const kept = block(columns.map(i=>i === col ? '新🌱' : ''));
          const expected = wrap([...nodes.slice(0,start),kept,...nodes.slice(end)]);
          for (let i = start; i < end; i++) {
            const pos = boundary(i) + (inTable ? 3 + col * nodes[i].firstChild.nodeSize : 1);
            for (const [from,to] of ranges(2)) {
              checkBoth(doc,remove,tr=>tr.insertText('新🌱',pos+from,pos+to),expected);
            }
          }
        }
      }
    }
  });
}

test('deleting through a peer insertion keeps it, including after undo',()=>{
  const state = concurrent(tr=>tr.delete(3,9),tr=>tr.insertText('乙',6));
  assert.equal(state.doc.textContent,'01乙89');
  let result;
  assert(undo(state,tr=>{result=tr.doc.textContent;}));
  assert.equal(result,'01234乙56789');
});

test('replacement keeps peer text and local marks, undo removes only local text',()=>{
  const state = concurrent(tr=>tr.replaceWith(4,7,schema.text('乙',[schema.mark('strong')])),
    tr=>tr.insertText('甲',4,7));
  assert.equal(state.doc.textContent,'012甲乙6789');
  assert.equal(state.doc.nodeAt(5).marks[0].type.name,'strong');
  let result;
  assert(undo(state,tr=>{result=tr.doc.textContent;}));
  assert.equal(result,'012甲6789');
});

test('multi-step UTF-16 insert and a disjoint edit survive a covering deletion',()=>{
  const state = concurrent(tr=>tr.insertText('🙂',6).insertText('文',8).insertText('末',14),tr=>tr.delete(3,9));
  assert.equal(state.doc.textContent,'01🙂文89末');
});

test('every pair of UTF-16 selections preserves both writers and undoes only local edits',()=>{
  const text = 'A🙂BC', boundaries = [0,1,3,4,5]; // Do not split a surrogate pair.
  function edits(...inserts) {
    const ops = [];
    for (const from of boundaries) for (const to of boundaries) {
      if (to < from) continue;
      if (to > from) ops.push({from,to,value:''});
      for (const value of inserts) ops.push({from,to,value});
    }
    return ops;
  }
  const apply = ({from,to,value}) => tr => {
    if (!value) return tr.delete(from+1,to+1);
    // The first character replaces the selection, then typing continues.
    for (const char of value) {
      tr.insertText(char,from+1,to+1);
      from += char.length;
      to = from;
    }
    return tr;
  };
  const left = edits('甲','甲🍍乙'), right = edits('丙','丙🍓丁');
  for (const a of left) for (const b of right) {
    const result = concurrent(apply(a),apply(b),text);
    const merged = result.doc.textContent;
    const label = JSON.stringify({a,b});
    // Either writer may come first at a shared boundary.
    const kept = text.split('').filter((_,i)=>[a,b].every(op=>i<op.from || i>=op.to)).join('');
    assert.equal(merged.replace(/[甲🍍乙丙🍓丁]/gu,''),kept,label);
    assert.equal(merged.replace(/[^甲🍍乙]/gu,''),a.value,label);
    assert.equal(merged.replace(/[^丙🍓丁]/gu,''),b.value,label);

    let state = result;
    const dispatch = tr => { state = state.apply(tr); };
    const changed = undo(state,dispatch);
    assert.equal(state.doc.textContent,text.slice(0,b.from)+b.value+text.slice(b.to),label);
    if (changed) {
      assert(redo(state,dispatch),label);
      assert(state.doc.eq(result.doc),label);
    }
  }
});
