/* SPDX-License-Identifier: AGPL-3.0-only */
import {isolateHistory} from '@codemirror/commands';
import {createImageResize} from '../common/image-resize';
import {imageWidthChange} from './render.mjs';

export function bindImageSizes(preview,view,canEdit,notify){
    const doc=view.state.doc;
    const pending=new AbortController();
    const controls=[];
    // Never act on offsets belonging to a previous render, even in the frame
    // between a remote transaction and the next requestAnimationFrame.
    const editable=()=>!pending.signal.aborted&&canEdit()&&view.state.doc===doc;
    for(const img of preview.querySelectorAll('img[data-md-range]')){
        const range=img.dataset.mdRange;
        let width=Number(img.getAttribute('width'))||null;
        delete img.dataset.mdRange;
        function mount(){
            if(!editable()||!img.naturalWidth)return;
            const container=img.closest('p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote')||preview;
            const frame=document.createElement('span');
            img.replaceWith(frame);
            frame.append(img);
            // Linked images keep their regular click target. Using a handle
            // or a toolbar button inside the same link must not navigate.
            if(frame.closest('a'))frame.addEventListener('click',event=>{
                if(event.target!==img)event.preventDefault();
            },true);
            controls.push(createImageResize({
                frame,img,container,editable,getWidth:()=>width,
                commit(next){
                    if(!editable()||next===width)return;
                    const changes=imageWidthChange(range,next);
                    const extra=changes.insert.length-(changes.to-changes.from);
                    if(extra>0&&new Blob([doc.toString()]).size+extra>2*1024*1024){
                        notify('调整图片后 Markdown 文件将超过 2 MiB');
                        return;
                    }
                    width=next;
                    view.dispatch({changes,annotations:isolateHistory.of('full'),userEvent:'input.format'});
                    view.focus();
                },
            }));
        }
        if(img.complete)mount();
        else img.addEventListener('load',mount,{once:true,signal:pending.signal});
    }
    return ()=>{
        pending.abort();
        for(const control of controls)control.destroy();
    };
}
