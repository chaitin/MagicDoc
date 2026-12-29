/* SPDX-License-Identifier: AGPL-3.0-only */
import {StateEffect,StateField} from '@codemirror/state';
import {Decoration,EditorView,WidgetType} from '@codemirror/view';
import {sendableUpdates} from '@codemirror/collab';
import {createPeerCaret} from '../common/peer-caret';

const paint=StateEffect.define();
export const presenceField=StateField.define({
    create:()=>Decoration.none,
    update(set,tr){
        const fresh=tr.effects.find(e=>e.is(paint));
        return fresh?fresh.value:set.map(tr.changes);
    },
    provide:f=>EditorView.decorations.from(f)
});
class Cursor extends WidgetType{
    constructor(peer){super();this.peer=peer;}
    eq(other){return this.peer.key===other.peer.key;}
    toDOM(){return createPeerCaret(this.peer, 'md');}
}
export function showPeers(view,peers){
    // Server positions refer to confirmed text. Map over local unacknowledged
    // changes before overlaying widgets; decorations never enter document data.
    const local=sendableUpdates(view.state),marks=[];
    const confirmedLength=local[0]?.changes.length??view.state.doc.length;
    for(const p of peers){
        let {anchor,head}=p;
        if(anchor>confirmedLength||head>confirmedLength)continue;
        for(const {changes} of local){anchor=changes.mapPos(anchor,1);head=changes.mapPos(head,1);}
        const color=p.color;
        if(anchor!==head)marks.push(Decoration.mark({class:'md-peer-selection',attributes:{style:`--peer:${color}`}}).range(Math.min(anchor,head),Math.max(anchor,head)));
        marks.push(Decoration.widget({widget:new Cursor(p),side:1}).range(head));
    }
    view.dispatch({effects:paint.of(Decoration.set(marks,true))});
}
