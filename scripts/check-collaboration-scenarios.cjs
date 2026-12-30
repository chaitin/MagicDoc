// Browser fixtures use the actual Go sync endpoints with fresh documents and
// separate identities. Read from the API as well as both editors: two clients
// can agree on a broken local state without ever committing it.
const assert = require('node:assert/strict');

async function savedText(page, endpoint, kind) {
  const data = await page.evaluate(async path => {
    const response = await fetch(path);
    if (!response.ok) throw Error('document snapshot HTTP ' + response.status);
    return response.json();
  }, endpoint);
  return kind === 'md' ? data.text : data.content.content[0].content.map(n => n.text).join('');
}

exports.concurrent = async ({left, right, cdp, edge, expectText, endpoint, kind}) => {
  const both = value => Promise.all([expectText(left, value), expectText(right, value)]);
  const preedit = text => cdp.send('Input.imeSetComposition', {text, selectionStart:text.length, selectionEnd:text.length});
  const saved = page => page.getByText('已保存', {exact:true}).first().waitFor();

  // The other writer changes the same line while an IME range is still live.
  await edge(right, false);
  await right.keyboard.insertText('甲🌱乙');
  await both('甲🌱乙');
  await edge(right, true);
  await edge(left, false);
  await left.keyboard.press('ArrowLeft');
  await left.bringToFront();
  await preedit('zhong');
  await expectText(left, '甲🌱zhong乙');
  await right.keyboard.insertText('前');
  await expectText(right, '前甲🌱乙');
  await saved(right);
  assert.equal(await savedText(right, endpoint, kind), '前甲🌱乙');
  await expectText(left, '甲🌱zhong乙');
  await preedit('zhongwen');
  await cdp.send('Input.insertText', {text:'中文'});
  const base = '前甲🌱中文乙';
  await both(base);

  // A network partition leaves both editors inserting at the same offset.
  // Replaying the offline writer must retain both insertions exactly once.
  await edge(left, false);
  await edge(right, false);
  await right.context().setOffline(true);
  await right.waitForFunction(() => !navigator.onLine);
  await right.keyboard.insertText('离线');
  await expectText(right, base + '离线');
  await left.keyboard.insertText('在线');
  await saved(left);
  assert.equal(await savedText(left, endpoint, kind), base + '在线');
  await right.context().setOffline(false);
  await both(base + '在线离线');

  // Continue in both directions after reconnect, then open from storage.
  await edge(right, true);
  await edge(left, false);
  await Promise.all([left.keyboard.insertText('尾'), right.keyboard.insertText('首')]);
  const expected = '首' + base + '在线离线尾';
  await both(expected);
  await Promise.all([saved(left), saved(right)]);
  assert.equal(await savedText(left, endpoint, kind), expected);
  await Promise.all([left.reload(), right.reload()]);
  await both(expected);
};

exports.peers = async ({left, right, join, selector, kind, peer, edge, expectText, endpoint}) => {
  const [third, reader, twin] = await Promise.all([
    join(process.env.THIRD), join(process.env.READER), join(null, left.context()),
  ]);
  const count = (page, n) => page.locator('.doc-presence').filter({hasText:n + ' 人在线'}).waitFor();
  const caret = (page, name) => page.locator(peer).filter({hasText:name});
  const all = [left, right, third, reader, twin];
  await Promise.all(all.map(p => count(p, 4)));
  assert.equal(await reader.locator(selector).evaluate(e => e.isContentEditable), false);

  // Two tabs of one account have independent operation queues, but never
  // show each other as a second user. Two other writers share one position.
  // On an empty ProseMirror document Select All can leave an AllSelection
  // outside the paragraph. Click to put the caret inside the empty text block.
  for (const p of [left, twin, right, third]) await p.locator(selector).click();
  await Promise.all(['协作乙','协作丙'].map(name => caret(left, name).waitFor()));
  await right.waitForFunction(peer => [...document.querySelectorAll(peer)].filter(
    el => el.textContent === '协作甲').length === 2, peer);
  for (const p of [left, twin]) assert.equal(await caret(p, '协作甲').count(), 0);
  await reader.waitForFunction(peer => {
    const labels = [...document.querySelectorAll(peer + ' .peer-label')].map(el => el.getBoundingClientRect());
    return labels.length === 4 && labels.every((a, i) => a.height && labels.slice(i+1).every(b =>
      a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top));
  }, peer);

  await left.keyboard.insertText('双窗');
  await Promise.all(all.map(p => expectText(p, '双窗')));
  await edge(twin, false);
  await twin.keyboard.insertText('🙂');
  await Promise.all(all.map(p => expectText(p, '双窗🙂')));
  await twin.close();
  await right.waitForFunction(peer => [...document.querySelectorAll(peer)].filter(
    el => el.textContent === '协作甲').length === 1, peer);
  await count(right, 4);

  if (kind === 'md') {
    await third.getByRole('button', {name:'预览', exact:true}).click();
    await caret(left, '协作丙').waitFor({state:'detached'});
    await count(left, 4);
    await third.getByRole('button', {name:'分栏', exact:true}).click();
    await caret(left, '协作丙').waitFor();
  }
  await third.close();
  await count(left, 3);
  await caret(left, '协作丙').waitFor({state:'detached'});
  await edge(right, false);
  await right.keyboard.insertText('继续');
  await Promise.all([left, reader].map(p => expectText(p, '双窗🙂继续')));
  assert.equal(await savedText(left, endpoint, kind), '双窗🙂继续');
  await reader.reload();
  await expectText(reader, '双窗🙂继续');
  assert.equal(await reader.locator(selector).evaluate(e => e.isContentEditable), false);
};
