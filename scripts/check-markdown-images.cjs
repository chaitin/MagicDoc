// Run with node --test scripts/check-markdown-images.cjs after installing studio dependencies.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {buildSync} = require('../studio/node_modules/esbuild');

// Resolve packages from studio as the Vite build does.
const {outputFiles} = buildSync({
  entryPoints:[path.join(__dirname,'../editor/web-apps/apps/markdowneditor/render.mjs')],
  nodePaths:[path.join(__dirname,'../studio/node_modules')],
  bundle:true,platform:'node',write:false,
});
const mod={};
new Function('module','require',outputFiles[0].text)(mod, require);
const {renderMarkdown,imageWidthChange}=mod.exports;
const ranges=html=>Array.from(html.matchAll(/data-md-range="(\d+:\d+)"/g),m=>m[1]);

test('repeated images preserve escaped alt text, full URL, title and surrounding text',()=>{
  const image='![a\\[b\\]](<https://example.org/a b.png?v=1&k=2> "原题")';
  const source='🌱 '+image+' / '+image+'{width=360px}剩余**文字**';
  const html=renderMarkdown(source,true);
  const [first,second]=ranges(html);
  assert.equal(first,source.indexOf(' / ')+':'+source.indexOf(' / '));
  assert.equal(second,source.indexOf('{width=')+':'+source.indexOf('剩余'));
  assert.match(html,/src="https:\/\/example.org\/a%20b.png\?v=1&amp;k=2" alt="a\[b\]" title="原题"/);
  assert.match(html,/剩余<strong>文字<\/strong>/);
  const replace=(text,width)=>{
    const {from,to,insert}=imageWidthChange(ranges(renderMarkdown(text,true))[1],width);
    return text.slice(0,from)+insert+text.slice(to);
  };
  const changed=replace(source,95);
  assert.equal(changed,source.replace('360px','95px'));
  const reset=replace(changed,null);
  assert.equal(reset,source.replace('{width=360px}',''));
  assert.equal(replace(reset,360),source);
});

test('preview uses the saved width on linked and reference images, even in GFM tables',()=>{
  const text='|标题|\n|--|\n|[![图][id]{width=288px}](/page)|\n\n[id]: /image.png "名称"';
  const html=renderMarkdown(text);
  assert.match(html,/<td><a href="\/page"><img width="288" src="\/image.png" alt="图" title="名称" \/><\/a><\/td>/);
  assert.doesNotMatch(html,/data-md-range|\{width=/);
});

test('only rendered images get offsets, even with nested alt text and reordered footnotes',()=>{
  const src='[^注]\n\n[^注]: ![图](a){width=120px}\n\n![外 ![内](b)](c){width=210px}';
  const html=renderMarkdown(src,true);
  const ends=ranges(html).map(range=>Number(range.split(':')[0]));
  assert.deepEqual(ends,[src.indexOf('{width=210'),src.indexOf('{width=120')]);
  assert.match(html,/alt="外 内"/);
});

test('code, invalid sizes, unsafe protocols and raw HTML remain inert',()=>{
  const code='![x](a){width=128px}';
  const html=renderMarkdown('`'+code+'`\n\n~~~\n'+code+'\n~~~\n\n\\'+code,true);
  assert.doesNotMatch(html,/<img|data-md-range/);
  assert.equal(html.split('{width=128px}').length,4);
  for(const marker of ['{width=0px}','{width=2401px}','{width=-2px}','{width=2px onload=x}','\\{width=5px}']){
    const out=renderMarkdown('![a](b)'+marker);
    assert.match(out,/<img src="b" alt="a" \/>\{width=/);
  }
  const unsafe=renderMarkdown('![a](javascript:alert){width=42px}<img src="b" onerror=alert(1)>');
  assert.match(unsafe,/<img width="42" src="" alt="a" \/>&lt;img/);
  assert.doesNotMatch(unsafe,/<img src="b"|javascript:/);
});

test('concurrent resizes render one size and remain resettable in one edit',()=>{
  const {Text,ChangeSet}=require('../studio/node_modules/@codemirror/state');
  const src='![图](x){width=100px}后文';
  const [range]=ranges(renderMarkdown(src,true));
  const a=ChangeSet.of(imageWidthChange(range,24),src.length);
  const b=ChangeSet.of(imageWidthChange(range,208),src.length);
  const merged=b.map(a).apply(a.apply(Text.of([src])));
  const html=renderMarkdown(merged.toString(),true);
  assert.match(html,/width="208"/);
  assert.doesNotMatch(html,/\{width=/);
  const reset=imageWidthChange(ranges(html)[0],null);
  assert.equal(ChangeSet.of(reset,merged.length).apply(merged).toString(),'![图](x)后文');
});
