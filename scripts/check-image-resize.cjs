// Run through TestImageResizeBrowser with disposable author and viewer sessions.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const {DOC_URL: url, KIND, AUTHOR, READER} = process.env;
const md = KIND === 'md';
const source = md ? '.cm-content' : '.tiptap';
const canvas = md ? '.markdown-preview' : '.tiptap';
const image = alt => canvas + ' img[alt="' + alt + '"]';

async function expectWidth(page, alt, width) {
  await page.waitForFunction(({selector, width}) => {
    const img = document.querySelector(selector);
    if (!img?.naturalWidth) return false;
    const box = img.getBoundingClientRect();
    return Math.abs(box.width - width) < 1 && Math.abs(box.height - width / 2) < 1;
  }, {selector:image(alt), width});
}

async function shrink(page, alt) {
  const img = page.locator(image(alt));
  await img.click();
  const frame = page.locator('.image-resize-frame').filter({has:page.locator('img[alt="' + alt + '"]')});
  const before = await img.boundingBox();
  const handle = frame.locator('.rich-image-corner-se');
  await handle.hover();
  const box = await handle.boundingBox();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 64, box.y + box.height / 2 - 32, {steps:6});
  await frame.locator('.rich-image-size-badge').waitFor();
  const preview = await img.boundingBox();
  await page.mouse.up();
  assert(preview.width < before.width - 20, 'drag did not shrink ' + alt);
  await expectWidth(page, alt, preview.width);
  return Math.round(preview.width);
}

(async () => {
  const browser = await chromium.launch({channel:'chrome', args:['--no-proxy-server']});
  const errors = [];
  try {
    const [page, reader] = await Promise.all([AUTHOR, READER].map(async value => {
      const p = await browser.newPage({viewport:{width:1440, height:960}});
      p.setDefaultTimeout(10000);
      p.on('pageerror', e => errors.push(e.message));
      await p.context().addCookies([{url:new URL(url).origin + '/', name:'test', value}]);
      await p.route('**/studio/resize-fixture.svg', r => r.fulfill({
        contentType:'image/svg+xml',
        body:'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160"><rect width="320" height="160" fill="teal"/></svg>',
      }));
      await p.goto(url);
      await p.locator(image('配图')).waitFor();
      return p;
    }));
    await page.bringToFront();
    const original = await page.locator(image('配图')).boundingBox();
    const tools = page.locator('.image-resize-frame').filter({has:page.locator('img[alt="配图"]')});
    await page.locator(image('配图')).click();
    const input = tools.getByLabel('图片宽度（像素）');
    await input.fill('210');
    await input.press('Enter');
    await expectWidth(page, '配图', 210);
    await page.locator(image('配图')).click();
    await tools.getByTitle('铺满内容宽度').click();
    await page.waitForFunction(selector => document.querySelector(selector)?.width > 320, image('配图'));
    await page.locator(image('配图')).click();
    await tools.getByTitle('恢复原始大小').click();
    await expectWidth(page, '配图', original.width);
    await page.locator(image('配图')).click();
    const side = tools.locator('.rich-image-resize-right');
    await side.hover();
    const grip = await side.boundingBox();
    await page.mouse.down();
    await page.mouse.move(grip.x - 30, grip.y + grip.height / 2);
    await tools.locator('.rich-image-size-badge').waitFor();
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expectWidth(page, '配图', original.width);
    await shrink(page, '配图');
    const body = page.locator(source);
    await body.press('ControlOrMeta+z');
    await expectWidth(page, '配图', original.width);

    const width = await shrink(page, '配图');
    const inlineWidth = md ? null : await shrink(page, '行内图');
    await body.press('ControlOrMeta+a');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.insertText('继续输入');
    await reader.locator(canvas).getByText('正文继续输入').first().waitFor();
    await page.reload();
    for (const p of [page, reader]) {
      await expectWidth(p, '配图', width);
      await p.locator(canvas).getByText('正文继续输入').first().waitFor();
      if (md) {
        assert((await p.locator(source).textContent()).includes('![配图](/studio/resize-fixture.svg "原题"){width=' + width + 'px}'));
      } else {
        await expectWidth(p, '行内图', inlineWidth);
        const paragraph = p.locator('.tiptap p').filter({has:p.locator('img[alt="行内图"]')});
        assert.match(await paragraph.textContent(), /左侧.*右侧/);
      }
    }
    await reader.locator(image('配图')).hover();
    assert.equal(await reader.locator('.rich-image-corner-se:visible, .rich-image-resize-right:visible').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
