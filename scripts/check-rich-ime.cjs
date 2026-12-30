// Both sessions start in the same empty document. Seed it from the other
// account so the writer's first undo must restore only the replaced text.
module.exports = async function({left, right, cdp, assert}) {
  const pages = [left, right];
  const rows = ['前🙂旧词后🌱', '', '左右', '甲乙', '相邻'];
  const paragraphs = (page, expected) => page.waitForFunction(expected => {
    const nodes = document.querySelectorAll('.tiptap p');
    return nodes.length === expected.length && expected.every((text, i) => nodes[i].textContent === text);
  }, expected);
  const synced = () => Promise.all(pages.map(page => paragraphs(page, rows)));
  async function checkFormatting() {
    for (const page of pages) {
      assert.equal(await page.locator('.tiptap strong').textContent(), '左中右');
      assert.deepEqual(await page.locator('.tiptap td').allTextContents(), rows.slice(3));
    }
  }

  await right.locator('.tiptap').evaluate(el => el.editor.commands.insertContent(
    '<p>前🙂旧词后🌱</p><p></p><p><strong>左右</strong></p>' +
    '<table><tr><td><p>甲乙</p></td><td><p>相邻</p></td></tr></table>'));
  await synced();
  await left.bringToFront();

  // Use editor positions only to place the two selections. Chrome drives
  // every IME update, cancellation and commit through contenteditable.
  function select(page, row, start, to = start) {
    return page.locator('.tiptap p').nth(row).evaluate((p, {start, to}) => {
      const editor = p.closest('.tiptap').editor;
      const pos = editor.view.posAtDOM(p, 0);
      editor.view.focus();
      editor.commands.setTextSelection({from:pos + start, to:pos + to});
      return pos + to;
    }, {start, to});
  }
  async function overlap(row, from, to) {
    const head = await select(right, row, to);
    assert.equal(await select(left, row, from, to), head);
    await left.locator(`.rich-peer-caret[data-head="${head}"]`).waitFor();
  }
  async function compose(row, from, pinyin, commit, {selected = '', cancelFirst = false} = {}) {
    const to = from + selected.length;
    await overlap(row, from, to);
    assert.equal(await left.evaluate(() => getSelection().toString()), selected);
    const line = text => rows[row].slice(0, from) + text + rows[row].slice(to);
    async function preedit(text) {
      await cdp.send('Input.imeSetComposition', {text, selectionStart:text.length, selectionEnd:text.length});
      const expected = rows.slice();
      expected[row] = line(text);
      await paragraphs(left, expected);
    }
    if (cancelFirst) {
      await preedit('quxiao');
      await preedit('');
      await synced();
    }
    await preedit(pinyin[0]);
    await preedit(pinyin);
    await cdp.send('Input.insertText', {text:commit});
    rows[row] = line(commit);
    await synced();
  }

  // UTF-16 offset 3 is immediately after the first emoji.
  await compose(0, 3, 'xin', '新', {selected:'旧词'});
  await left.keyboard.press('ControlOrMeta+z');
  rows[0] = '前🙂旧词后🌱';
  await synced();
  await left.keyboard.press('ControlOrMeta+Shift+z');
  rows[0] = '前🙂新后🌱';
  await synced();

  await compose(1, 0, 'chongshi', '重试', {cancelFirst:true});
  await compose(2, 1, 'zhong', '中');
  await compose(3, 1, 'biao', '表');
  await checkFormatting();

  // Inserting in the first cell changes the absolute position of the second.
  // Neither writer's edit should move into the adjacent cell on rebase.
  await Promise.all([select(left, 3, rows[3].length), select(right, 4, 0)]);
  await Promise.all([left.keyboard.insertText('一🙂'), right.keyboard.insertText('二')]);
  rows[3] = '甲表乙一🙂';
  rows[4] = '二相邻';
  await synced();
  await checkFormatting();

  await Promise.all(pages.map(page => page.reload()));
  await synced();
  await Promise.all(pages.map(page =>
    page.locator('.doc-presence').filter({hasText:'2 人在线'}).waitFor()));
  await checkFormatting();
};
