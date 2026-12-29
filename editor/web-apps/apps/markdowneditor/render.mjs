/* SPDX-License-Identifier: AGPL-3.0-only */
import {micromark,compile,parse,postprocess,preprocess} from 'micromark';
import {gfm,gfmHtml} from 'micromark-extension-gfm';

// Buffer only the HTML produced by micromark's own image handler. It handles
// references, escaped alt text, titles and the safe URL protocol allowlist.
const imageSizing={
    enter:{sizedImage(){this.buffer();}},
    exit:{
        sizedImage({width,range}){
            const attrs=(width?' width="'+width+'"':'')+(range?' data-md-range="'+range+'"':'');
            this.raw(this.resume().replace(/^<img /,'<img'+attrs+' '));
        },
        imageTail(token){
            this.raw(this.encode(this.sliceSerialize(token).slice(token.skip)));
        },
    },
};
const options={extensions:[gfm()],htmlExtensions:[gfmHtml(),imageSizing]};

export function imageWidthChange(range,width){
    const [from,to]=range.split(':').map(Number);
    return {from,to,insert:width==null?'':'{width='+width+'px}'};
}

export function renderMarkdown(text,editable=false){
    if(!text.includes('!['))return micromark(text,options);
    const events=postprocess(parse(options).document().write(preprocess()(text,undefined,true)));
    const marker=/\{width=([1-9]\d{0,3})px\}/y;
    const output=[];
    let depth=0;
    for(let i=0;i<events.length;i++){
        const [direction,token,context]=events[i];
        if(token.type==='image'&&direction==='enter')depth++;
        // Images inside another image's alt text have no corresponding DOM node.
        if(token.type==='image'&&direction==='exit'&&--depth===0){
            const from=token.end.offset,next=events[i+1]?.[1];
            let to=from,width=null;
            // Concurrent edits can merge into consecutive markers. Use the
            // last width and replace the entire run on the next local edit.
            if(next?.type==='data'&&next.start.offset===from){
                while(to<next.end.offset){
                    marker.lastIndex=to;
                    const match=marker.exec(text);
                    if(!match||marker.lastIndex>next.end.offset||Number(match[1])>2400)break;
                    width=Number(match[1]);
                    to=marker.lastIndex;
                }
            }
            if(width){
                next.type='imageTail';
                next.skip=to-from;
            }
            if(width||editable){
                const wrapper={type:'sizedImage',width,range:editable?from+':'+to:null};
                output.push(['enter',wrapper,context],events[i],['exit',wrapper,context]);
                continue;
            }
        }
        output.push(events[i]);
    }
    return compile(options)(output);
}
