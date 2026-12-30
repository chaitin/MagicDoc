// Keep block and cell boundaries in the assertions. Matching plain text alone
// would miss a recovered insertion landing in a neighbouring row or paragraph.
module.exports = async function({left, right, assert, endpoint}) {
  const pages = [left, right];
  const originalRow = ['旧左', '旧右'];
  const shape = (paragraph, row, tail = '尾') => [
    '首', ...(paragraph ? [paragraph] : []), '分隔',
    [['上甲', '上乙'], ...(row ? [row] : []), ['下甲', '下乙']], tail,
  ];
  function contents(node) {
    if (node.type === 'paragraph') return (node.content || []).map(n => n.text).join('');
    if (node.type === 'tableCell') {
      assert.equal(node.content.length, 1);
      return contents(node.content[0]);
    }
    return node.content.map(contents);
  }
  async function expectEditor(page, expected) {
    try {
      await page.waitForFunction(text => document.querySelector('.tiptap')?.textContent === text,
        expected.flat(Infinity).join(''));
    } catch (error) {
      const actual = await page.locator('.tiptap').allTextContents();
      assert.deepEqual(actual, [expected.flat(Infinity).join('')], page === left ? 'online editor' : 'reconnecting editor');
      throw error;
    }
    const doc = await page.locator('.tiptap').evaluate(el => el.editor.getJSON());
    assert.deepEqual(contents(doc), expected);
  }
  const saved = page => page.getByText('已保存', {exact:true}).first().waitFor();
  const synced = expected => Promise.all(pages.map(async page => {
    await expectEditor(page, expected);
    await saved(page);
  }));
  async function stored(expected) {
    const doc = await left.evaluate(async url => {
      const response = await fetch(url);
      if (!response.ok) throw Error('document snapshot HTTP ' + response.status);
      return (await response.json()).content;
    }, endpoint);
    assert.deepEqual(contents(doc), expected);
  }

  async function change(page, row, remove) {
    const target = row ? '.tiptap tr:nth-child(2) td:nth-child(2) p' : '.tiptap > p:nth-of-type(2)';
    assert(await page.locator(target).evaluate((p, {row, remove}) => {
      const editor = p.closest('.tiptap').editor;
      const {view} = editor;
      const pos = view.posAtDOM(p, 0);
      view.focus();
      if (remove && !row) {
        // Match the block menu's whole-node deletion, including both boundaries.
        const start = pos - 1;
        view.dispatch(view.state.tr.delete(start, start + view.state.doc.nodeAt(start).nodeSize));
        return true;
      }
      editor.commands.setTextSelection(pos + 1);
      return !remove || editor.commands.deleteRow();
    }, {row, remove}));
    if (!remove) await page.keyboard.insertText('新🌱');
  }

  // The right browser always submits second. Check the server before
  // reconnecting so both commit orders are deterministic even on localhost.
  async function conflict(target, deleteFirst, deleted, edited, merged) {
    const row = target === 'row';
    const first = deleteFirst ? deleted : edited;
    await right.context().setOffline(true);
    try {
      await right.waitForFunction(() => !navigator.onLine);
      await change(right, row, !deleteFirst);
      await expectEditor(right, deleteFirst ? edited : deleted);
      await change(left, row, deleteFirst);
      await expectEditor(left, first);
      await saved(left);
      await stored(first);
    } finally {
      await right.context().setOffline(false);
    }
    await synced(merged);
    await right.locator('.tiptap').press('ControlOrMeta+z');
    await synced(first);
    await right.keyboard.press('ControlOrMeta+Shift+z');
    await synced(merged);
  }

  for (const deleteFirst of [true, false]) {
    await left.locator('.tiptap').evaluate(el => el.editor.commands.setContent(
      '<p>首</p><p>旧段</p><p>分隔</p><table>' +
      '<tr><td>上甲</td><td>上乙</td></tr><tr><td>旧左</td><td>旧右</td></tr>' +
      '<tr><td>下甲</td><td>下乙</td></tr></table><p>尾</p>'));
    await synced(shape('旧段', originalRow));
    await conflict('paragraph', deleteFirst, shape(null, originalRow),
      shape('旧新🌱段', originalRow), shape('新🌱', originalRow));
    const recoveredRow = ['', '新🌱'];
    await conflict('row', deleteFirst, shape('新🌱', null),
      shape('新🌱', ['旧左', '旧新🌱右']), shape('新🌱', recoveredRow));

    await right.locator('.tiptap').evaluate(el => {
      el.editor.view.focus();
      el.editor.commands.setTextSelection(el.editor.state.doc.content.size - 1);
    });
    await right.keyboard.insertText('继续');
    const expected = shape('新🌱', recoveredRow, '尾继续');
    await synced(expected);
    await stored(expected);
    await Promise.all(pages.map(page => page.reload()));
    await synced(expected);
  }
};
