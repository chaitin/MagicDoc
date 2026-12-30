// Invoked by TestCollaborationBrowser with a new document and isolated sessions.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const {DOC_URL: url, KIND: kind, LEFT, RIGHT} = process.env;
const selector = kind === 'md' ? '.cm-content' : '.tiptap';
const peer = kind === 'md' ? '.md-peer-caret' : '.rich-peer-caret';
const endpoint = url.replace('/docs/', kind === 'md' ? '/api/markdown/' : '/api/documents/');
const edit = body => body.steps?.length || body.updates?.length;

async function edge(page, start) {
  // macOS Home/End may scroll rather than move the insertion point.
  await page.locator(selector).press('ControlOrMeta+a');
  await page.keyboard.press(start ? 'ArrowLeft' : 'ArrowRight');
}

async function until(label, condition) {
  const limit = Date.now() + 10000;
  while (!condition()) {
    assert(Date.now() < limit, 'Timed out waiting for ' + label);
    await new Promise(done => setTimeout(done, 40));
  }
}

// Markdown uses inline labels. Rich text positions them outside contenteditable.
const expectText = (page, value) => page.waitForFunction(({selector, peer, value}) => {
  const node = document.querySelector(selector)?.cloneNode(true);
  node?.querySelectorAll(peer).forEach(el => el.remove());
  return node?.textContent === value;
}, {selector, peer, value});

const expectPeerLabel = page => page.waitForFunction(peer => {
  const caret = document.querySelector(peer);
  const label = caret?.querySelector(':scope > span.peer-label');
  return label?.textContent === '协作甲' && !caret.querySelector('img') &&
    getComputedStyle(label).opacity === '1' && label.scrollWidth <= label.clientWidth;
}, peer);

async function checkRichComposition(left, right, cdp, initial) {
  const preedit = async (...parts) => {
    for (const text of parts) {
      await cdp.send('Input.imeSetComposition', {text, selectionStart:text.length, selectionEnd:text.length});
      await left.waitForTimeout(40);
    }
  };
  const lines = (page, expected) => page.waitForFunction(expected =>
    JSON.stringify([...document.querySelectorAll('.tiptap > p')].map(p => p.textContent)) === JSON.stringify(expected), expected);
  await edge(right, false);
  await edge(left, false);
  await left.bringToFront();
  await left.waitForFunction(() => {
    const {state, view} = document.querySelector('.tiptap').editor;
    const pos = view.coordsAtPos(state.selection.head);
    const bar = document.querySelector('.rich-peer-caret')?.getBoundingClientRect();
    return bar?.height && Math.abs(bar.right - pos.left) < 2 && Math.abs(bar.top - pos.top) < 2;
  });
  const label = await left.locator('.rich-peer-caret .peer-label').elementHandle();
  assert.equal(await label.evaluate(el => el.closest('[contenteditable]') === null), true);
  // A final DOM check alone could miss the name disappearing for a frame.
  const frames = await label.evaluateHandle(el => {
    const stats = {seen:0, hidden:0};
    function sample() {
      stats.seen++;
      if (!el.isConnected || !el.checkVisibility({opacityProperty:true, visibilityProperty:true})) stats.hidden++;
      stats.next = requestAnimationFrame(sample);
    }
    sample();
    return stats;
  });
  await preedit('n','ni','nih','nihao');
  await lines(left, [initial + 'nihao']);
  await preedit(''); // Cancel without leaving a stray first letter.
  await lines(left, [initial]);
  await preedit('n','ni','nihao');
  await cdp.send('Input.insertText', {text:'你好'});
  await left.keyboard.type('123456789', {delay:80});
  const first = initial + '你好123456789';
  await lines(right, [first]);
  const {seen, hidden} = await frames.evaluate(stats => {
    cancelAnimationFrame(stats.next);
    return stats;
  });
  assert(seen > 1 && hidden === 0, `peer label hidden in ${hidden} of ${seen} sampled frames`);
  assert(await label.evaluate(el => el.isConnected && el.textContent === '协作乙'),
    'peer label disappeared during local edits');

  // Move away without explicitly ending the IME. A digit can appear locally
  // even when a stuck composition blocks all further sync in both directions.
  await preedit('换行');
  await left.keyboard.press('Enter');
  await left.keyboard.press('2');
  await lines(right, [first + '换行', '2']);
  await preedit('z','zh','zhong');
  await cdp.send('Input.insertText', {text:'中'});
  await lines(right, [first + '换行', '2中']);
  await preedit('文');
  await left.locator('.tiptap > p').first().click({position:{x:1,y:8}});
  await preedit('p','pin');
  await cdp.send('Input.insertText', {text:'拼'});
  const expected = ['拼' + first + '换行', '2中文'];
  await Promise.all([lines(left, expected), lines(right, expected)]);
  await right.reload();
  await lines(right, expected);
  await left.locator(peer).waitFor({state:'detached'});

  // Simulate losing compositionend altogether: leaving the body should still
  // release both a pending local write and a remote edit in another paragraph.
  await left.locator(selector).dispatchEvent('compositionstart', {bubbles:true});
  await left.keyboard.insertText('甲');
  await edge(right, false);
  await right.keyboard.insertText('乙');
  await lines(right, [expected[0], expected[1] + '乙']);
  await left.locator('.rich-title').click();
  const recovered = ['拼甲' + first + '换行', '2中文乙'];
  await Promise.all([lines(left, recovered), lines(right, recovered)]);
  await left.locator(selector).press('ControlOrMeta+a');
  await left.keyboard.insertText(initial);
  await expectText(right, initial);
}

(async () => {
  const browser = await chromium.launch({channel:'chrome', args:['--no-proxy-server']});
  try {
    const errors = [];
    const session = async (value, context) => {
      const page = await (context || await browser.newContext()).newPage();
      page.setDefaultTimeout(10000);
      page.on('pageerror', e => errors.push(e.message));
      if (value) await page.context().addCookies([{url:new URL(url).origin+'/', name:'test', value}]);
      return page;
    };
    const [left,right] = await Promise.all([session(LEFT),session(RIGHT)]);
    if (process.env.SUITE) {
      const open = async page => {
        await page.goto(url);
        await page.locator(selector).waitFor();
        return page;
      };
      await Promise.all([open(left), open(right)]);
      const cdp = await left.context().newCDPSession(left);
      const check = {
        input:require('./check-rich-ime.cjs'),
        structure:require('./check-rich-structure.cjs'),
        ...require('./check-collaboration-scenarios.cjs'),
      }[process.env.SUITE];
      await check({left, right, cdp, assert, edge, expectText, kind, selector, peer, endpoint,
        join:async (value, context) => open(await session(value, context))});
      assert.deepEqual(errors, []);
      return;
    }
    const batches = [], pushes = [];
    let connected = 0, drop = false, blocked = false;
    await left.routeWebSocket('**/studio/api/collaboration/**', client => {
      if (blocked) return client.close();
      const server = client.connectToServer();
      let editing = false, ready = false;
      client.onMessage(frame => {
        editing = !!edit(JSON.parse(frame));
        if (editing) batches.push(frame);
        server.send(frame);
      });
      server.onMessage(frame => {
        const message = JSON.parse(frame);
        if (!ready && message.status === 200) { connected++; ready = true; }
        if (drop && editing && !message.type && message.status === 200) {
          // The database has committed, but the client never receives the ACK.
          drop = false;
          blocked = true;
          client.close();
          server.close();
          return;
        }
        client.send(frame);
      });
    });
    right.on('websocket', ws => ws.on('framereceived', ({payload}) => {
      const {type, body} = JSON.parse(payload);
      if (type === 'changed' && body) pushes.push(body);
    }));

    await Promise.all([left.goto(url),right.goto(url)]);
    const body = left.locator(selector);
    await body.click();
    await until('WebSocket sync', () => connected > 0);
    await right.locator(peer).waitFor({state:'attached'});
    await Promise.all([left,right].map(page =>
      page.locator('.doc-presence').filter({hasText:'2 人在线'}).waitFor()));
    const typed = 'abcdefghijklmnopqrstuvwxyz';
    await left.keyboard.type(typed, {delay:70});
    await expectText(right, typed);
    assert(batches.length >= 2 && batches.length <= 14, 'continuous typing sent '+batches.length+' batches');
    assert(pushes.some(data => data.changes?.length || data.updates?.length), 'missing delta push');

    await expectPeerLabel(right);
    // An idle collaborator keeps their name without a hover or another edit.
    await right.mouse.move(0, 0);
    await right.waitForTimeout(3200);
    await expectPeerLabel(right);
    await edge(left, true);
    await right.waitForFunction(peer => {
      const caret = document.querySelector(peer);
      if (!caret) return false;
      if (peer === '.rich-peer-caret') {
        const pos = document.querySelector('.tiptap').editor.view.coordsAtPos(1);
        return Math.abs(caret.getBoundingClientRect().right - pos.left) < 2;
      }
      const range = document.createRange();
      range.setStart(caret.parentNode, 0);
      range.setEndBefore(caret);
      return range.toString() === '';
    }, peer);
    await expectPeerLabel(right);
    await edge(left, false);

    // Keep the browser IME open longer than the typing deadline.
    const cdp = await left.context().newCDPSession(left);
    const before = batches.length;
    await cdp.send('Input.imeSetComposition', {text:'pinyin',selectionStart:6,selectionEnd:6});
    await expectText(left, typed + 'pinyin');
    await left.waitForTimeout(1200);
    assert.equal(batches.length, before, 'sent uncommitted composition');
    await cdp.send('Input.insertText', {text:'拼音'});

    const composed = typed + '拼音';
    await expectText(right, composed);

    if (kind === 'rich') {
      await checkRichComposition(left, right, cdp, composed);
      const title = left.getByRole('textbox', {name:'文档标题'});
      await title.selectText();
      await cdp.send('Input.imeSetComposition', {text:'biaoti',selectionStart:6,selectionEnd:6});
      assert.equal(await title.inputValue(),'biaoti');
      await left.waitForTimeout(400);
      assert.equal(await right.locator('.rich-title').inputValue(),'协同');
      await cdp.send('Input.insertText', {text:'新标题'});
      await right.waitForFunction(()=>document.querySelector('.rich-title').value==='新标题');
      await edge(left,false);
    }
    await cdp.detach();

    // Drop a committed response, force HTTP, then recover the socket in-place.
    const previous = connected;
    drop = true;
    await left.keyboard.insertText('!');
    await until('lost acknowledgement', () => blocked);
    await expectText(right, composed + '!');
    const fallback = left.waitForResponse(r => r.url() === endpoint &&
      r.request().method() === 'POST' && r.request().postData()?.includes('回退') && r.ok());
    await left.keyboard.insertText('回退');
    await fallback;
    const expected = composed + '!回退';
    await expectText(right, expected);
    blocked = false;
    await until('WebSocket recovery', () => connected > previous);
    // Submit two operations based on the same text at opposite ends.
    await edge(left, false);
    await edge(right, true);
    await Promise.all([left.keyboard.insertText('尾'),right.keyboard.insertText('首')]);
    let final = '首' + expected + '尾';
    await Promise.all([expectText(left, final),expectText(right, final)]);
    await Promise.all([left,right].map(page=>page.getByText('已保存',{exact:true}).first().waitFor()));
    await left.reload();
    await expectText(left, final);

    // Both users replace the same range from the same base. Reconnection
    // should preserve both insertions without blocking further edits.
    await right.context().setOffline(true);
    await right.waitForFunction(() => !navigator.onLine);
    await right.locator(selector).press('ControlOrMeta+a');
    await right.keyboard.insertText('本地替换');
    await expectText(right, '本地替换');
    await left.locator(selector).press('ControlOrMeta+a');
    await left.keyboard.insertText('远端替换');
    await expectText(left, '远端替换');
    await left.getByText('已保存',{exact:true}).first().waitFor();
    await right.context().setOffline(false);
    final = '远端替换本地替换';
    await Promise.all([expectText(left, final),expectText(right, final)]);
    assert.equal(await right.locator('dialog[open],.rich-notice,[role=alert]').count(),0);
    await edge(right, false);
    await right.keyboard.insertText('继续输入');
    final += '继续输入';
    await expectText(left, final);
    await right.reload();
    await expectText(right, final);

    // Losing edit permission while disconnected must preserve the local draft
    // for the writer, without ever accepting it into the owner's document.
    await right.context().setOffline(true);
    await right.waitForFunction(() => !navigator.onLine);
    await edge(right, false);
    await right.keyboard.insertText('离线草稿');
    await expectText(right, final + '离线草稿');
    const share = url.replace('/docs/', '/api/personal/share/' + kind + ':');
    const status = await left.evaluate(async ({share, uid}) => (await fetch(share, {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'grant', ids:[uid], role:'viewer'})
    })).status, {share, uid:process.env.WRITER_ID});
    assert.equal(status, 200);
    await right.context().setOffline(false);
    await right.getByText(/当前修改尚未保存/).first().waitFor();
    await expectText(right, final + '离线草稿');
    assert.equal(await right.locator(selector).evaluate(node => node.isContentEditable), false);
    assert(await right.evaluate(()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true}))),
      'draft protection was removed after losing access');
    const snapshot = await left.evaluate(async path => (await fetch(path)).text(), endpoint);
    assert(snapshot.includes(final) && !snapshot.includes('离线草稿'));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch(error => {console.error(error); process.exitCode=1;});
