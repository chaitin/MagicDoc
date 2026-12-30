// Run via TestCollaborationLoad. No credentials or documents from a deployment.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const {DOC_URL:url, KIND:kind, TEST_COOKIES} = process.env;
const cookies = JSON.parse(TEST_COOKIES);
const total = cookies.length;
const pageCount = Number(process.env.STUDIO_LOAD_PAGES || (total > 20 ? 4 : total));
assert(Number.isInteger(pageCount) && pageCount >= 2 && pageCount <= total, 'STUDIO_LOAD_PAGES must be 2..STUDIO_LOAD_USERS');
const rich = kind === 'rich';
const root = rich ? '.tiptap' : '.cm-content';
const row = rich ? '.tiptap > p' : '.cm-content > .cm-line';
const keys = 'abcdefghijkl';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function stats(values) {
  values.sort((a,b) => a-b);
  const at = q => values[Math.ceil(values.length*q)-1];
  return {count:values.length, p50:at(.5), p95:at(.95), max:at(1)};
}

async function run() {
  const browser = await chromium.launch({channel:'chrome', args:['--no-proxy-server',
    '--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows']});
  const pages = [], writers = [], errors = [];
  const rtt = {turn:[], write:[], read:[]};
  let measuring = false, pushes = 0, hints = 0;
  try {
    for (const [i, value] of cookies.slice(0,pageCount).entries()) {
      // Keep every row mounted even when CodeMirror virtualizes long documents.
      const p = await browser.newPage({viewport:{width:1024,height:Math.max(720,300+cookies.length*30)}});
      pages.push(p);
      p.on('pageerror', error => errors.push(error.message));
      // Time only the measured typing window. A push is not an ACK.
      p.on('websocket', ws => {
        if (!ws.url().includes('/api/collaboration/')) return;
        let pending;
        ws.on('framesent', ({payload}) => {
          if (!measuring) return;
          const b = JSON.parse(payload);
          const type = b.turn ? 'turn' : b.steps?.length || b.updates?.length ? 'write' : 'read';
          pending = {type, start:Date.now()};
        });
        ws.on('framereceived', ({payload}) => {
          if (!measuring) return;
          const {type} = JSON.parse(payload);
          if (type === 'changed') pushes++;
          else if (type) hints++;
          else if (pending) {
            rtt[pending.type].push(Date.now() - pending.start);
            pending = null;
          }
        });
      });
      await p.context().addCookies([{name:'test',value,url:new URL(url).origin+'/'}]);
      await p.goto(url);
      await p.locator(row).nth(i).waitFor();
      await p.evaluate(root => {
        window.lines = () => {
          const node = document.querySelector(root).cloneNode(true);
          node.querySelectorAll('.rich-peer-caret,.md-peer-caret').forEach(el => el.remove());
          return Array.from(node.children, el => el.textContent);
        };
        window.samples = [];
        let previous = '';
        setInterval(() => {
          const lines = window.lines(), now = Date.now(), key = lines.join('\n');
          if (previous !== key) window.samples.push([now,lines]);
          previous = key;
        },25);
      },root);
    }
    for (const [i,p] of pages.entries()) {
      await p.bringToFront();
      await p.locator(row).nth(i).click();
      await p.keyboard.press('End');
    }
    async function waitWriters(predicate) {
      const deadline = Date.now()+90000;
      while (!writers.every(predicate)) {
        if (Date.now()>deadline) assert.fail('protocol writers did not converge');
        await sleep(20);
      }
    }
    if (pageCount < total) {
      const create = require('./check-collaboration-writer.cjs');
      const accounts = JSON.parse(process.env.ACCOUNTS);
      for (let i = pageCount; i < total; i++) writers.push(await create(i,{url,kind,cookies,accounts}));
      await waitWriters(w => w.ready());
    }
    const clients = [...pages.map(p => p.keyboard), ...writers];
    const warmup = Date.now();
    await Promise.all(clients.map(client => client.press('z')));
    const check = suffix => Promise.all([
      waitWriters(w => {
        const lines = w.lines();
        return lines.length === total && lines.every((s,i) => s === i+'..z'+suffix);
      }),
      ...pages.map(p => p.waitForFunction(({count,suffix}) => {
        const text = lines();
        return text.length === count && text.every((s,i) => s === i+'..z'+suffix);
      }, {count:total,suffix},{timeout:90000})),
    ]);
    await check('');
    const warmupMs = Date.now()-warmup;
    await sleep(700);
    measuring = true;
    const start = Date.now(), times = clients.map(() => []);
    for (let j=0; j<keys.length; j++) {
      await sleep(Math.max(0,start+500*j-Date.now()));
      await Promise.all(clients.map((client,i) => {
        times[i].push(Date.now());
        return client.press(keys[j]);
      }));
    }
    const inputMs = Date.now()-start;
    await check(keys);
    const convergedMs = Date.now()-start;
    measuring = false;
    await sleep(100);
    const local = [], peer = [], protocol = [], browserPair = [];
    for (const [i,p] of [...pages,...writers].entries()) {
      const samples = i < pageCount ? await p.evaluate(() => window.samples) : p.samples;
      for (const [source, stamps] of times.entries()) {
        for (const [j,time] of stamps.entries()) {
          const sample = samples.find(([,lines]) => lines[source]?.includes(keys[j]));
          assert(sample, 'missing keystroke');
          const elapsed = sample[0]-time;
          if (i < pageCount) {
            (i === source ? local : peer).push(elapsed);
            if (source < pageCount && source !== i) browserPair.push(elapsed);
          } else if (i !== source) protocol.push(elapsed);
        }
      }
    }
    await pages[0].reload();
    await pages[0].locator(row).last().waitFor();
    const persisted = await pages[0].locator(root).evaluate(node => {
      const copy = node.cloneNode(true);
      copy.querySelectorAll('.rich-peer-caret,.md-peer-caret').forEach(el => el.remove());
      return Array.from(copy.children, el => el.textContent);
    });
    assert.deepEqual(persisted,clients.map((_,i) => i+'..z'+keys));
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({kind,users:total,browsers:pageCount,warmupMs,inputMs,convergedMs,local:stats(local),peer:stats(peer),
      ...(writers.length ? {protocol:stats(protocol),browserPair:stats(browserPair)} : {}),
      turn:stats(rtt.turn), write:stats(rtt.write), read:stats(rtt.read), pushes, hints}));
  } finally {
    writers.forEach(writer => writer.close());
    await browser.close();
  }
}
run().catch(error => { console.error(error); process.exitCode=1; });
