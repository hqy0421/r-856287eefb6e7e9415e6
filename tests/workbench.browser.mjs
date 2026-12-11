
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createFolioServer, listenLocal } from '../origin/http.mjs';
import { browserExecutable } from './browser-env.mjs';

const built = (relative) => fileURLToPath(new URL('../dist/' + relative, import.meta.url));
let browser;
let server;
let site;

before(async () => {
  server = await createFolioServer({ siteRoot: built('site/'), dataRoot: built('data/') });
  site = await listenLocal(server);
  browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  console.log('Chromium ' + browser.version());
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function workbench(scenario, hash = '') {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(site + '/' + hash);
    await page.locator('.sheet[data-state="ready"]').first().waitFor();
    await scenario(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

test('real Chromium requests only the visible range, draws a sheet and reopens its downloaded handoff', async () => {
  await workbench(async (page) => {
    await page.locator('.sheet[data-sheet="N-01"][data-state="ready"] figure canvas').waitFor();
    const body = await page.locator('.sheet[data-sheet="N-01"] .sheet-details').textContent();
    assert.match(body, /北汊进港导线/);

    const trace = await page.locator('#trace-rows tr[data-source="卷 HTTP"]').allTextContents();
    assert.equal(trace.length, 1);
    assert.ok(trace.every((row) => row.includes('206')));
    assert.match(await page.locator('#available').textContent(), /N01/);

    const download = page.waitForEvent('download');
    await page.locator('#handoff-window').click();
    const file = await download;
    const path = await file.path();
    const packet = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(packet.count.included, 1);
    await page.locator('#check-file').setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/json', buffer: await readFile(path) });
    await page.locator('#handoff-check [data-check="checked"]').first().waitFor();
    assert.equal(await page.locator('#handoff-check [data-check="checked"]').count(), 1);
  });
});

test('real Chromium opens a native local volume and renders a changed edition’s alias choices', async () => {
  await workbench(async (page) => {
    const file = page.waitForEvent('download');
    await page.locator('#download-volume').click();
    const artifact = await file;
    await page.locator('#volume-file').setInputFiles({
      name: artifact.suggestedFilename(), mimeType: 'application/octet-stream', buffer: await readFile(await artifact.path()),
    });
    await page.locator('#trace-rows tr[data-source="本地文件"]').waitFor();
    assert.match(await page.locator('#edition-summary').textContent(), /range-folio-spring.rfv/);

    await page.locator('#edition').selectOption('autumn');
    await page.getByText(/北湾测绘卷 · 秋测复核版/).first().waitFor();
    await page.locator('#label-input').fill('N02');
    await page.locator('#label-form button').click();
    await page.locator('#label-matches button').first().waitFor();
    assert.equal(await page.locator('#label-matches button').count(), 2);
  });
});

test('real Chromium observes a short response and the user recovers through the existing retry', async () => {
  await workbench(async (page) => {
    await page.locator('.sheet[data-sheet="N-01"][data-state="ready"]').waitFor();
    await page.locator('#line').selectOption('short');
    await page.locator('.sheet[data-sheet="N-01"][data-state="ready"]').waitFor();
    assert.equal(await page.locator('#trace-rows tr[data-source="卷 HTTP"]').count(), 1);

    await scrollSheetToTop(page, 2);
    const failure = page.locator('.sheet[data-sheet="N-02"][data-state="error"]');
    await failure.waitFor();
    assert.match(await failure.textContent(), /交付连接提前关闭/);
    await failure.getByRole('button', { name: '重读该页' }).click();
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"]').waitFor();
    assert.match(await page.locator('#available').textContent(), /N01–N02/);
  });
});

async function scrollInfo(page) {
  return page.evaluate(() => {
    const viewport = document.getElementById('viewport');
    const top = viewport.getBoundingClientRect().top
      + viewport.clientTop + parseFloat(getComputedStyle(viewport).paddingTop);
    const active = [...viewport.querySelectorAll('.sheet')].find(
      (sheet) => sheet.getBoundingClientRect().bottom > top,
    );
    return {
      ordinal: Number(active?.dataset.ordinal),
      offset: Math.round(top - (active?.getBoundingClientRect().top ?? top)),
      scrollTop: Math.round(viewport.scrollTop),
    };
  });
}

async function readSaved(page) {
  return page.evaluate(() => {
    const keys = Object.keys(localStorage).filter((key) => key.startsWith('range-folio-position:'));
    return JSON.parse(localStorage.getItem(keys[0]));
  });
}

async function scrollSheetToTop(page, ordinal, extra = 0) {
  await page.evaluate(({ ordinal, extra }) => {
    const viewport = document.getElementById('viewport');
    const sheet = viewport.querySelector('.sheet[data-ordinal="' + ordinal + '"]');
    const paddingTop = parseFloat(getComputedStyle(viewport).paddingTop);
    // Document-relative target: current scroll + the sheet's current gap to the content line.
    const contentTop = viewport.getBoundingClientRect().top + viewport.clientTop + paddingTop;
    viewport.scrollTop = viewport.scrollTop + sheet.getBoundingClientRect().top - contentTop + extra;
  }, { ordinal, extra });
  await page.waitForTimeout(120);
  // Content arriving can reflow later sheets; re-apply the same target against settled layout.
  await page.evaluate(({ ordinal, extra }) => {
    const viewport = document.getElementById('viewport');
    const sheet = viewport.querySelector('.sheet[data-ordinal="' + ordinal + '"]');
    const paddingTop = parseFloat(getComputedStyle(viewport).paddingTop);
    const contentTop = viewport.getBoundingClientRect().top + viewport.clientTop + paddingTop;
    viewport.scrollTop = viewport.scrollTop + sheet.getBoundingClientRect().top - contentTop + extra;
  }, { ordinal, extra });
  await page.waitForTimeout(120);
}

test('real Chromium reads pages one by one as they enter the viewport', async () => {
  await workbench(async (page) => {
    await page.locator('.sheet[data-sheet="N-01"][data-state="ready"]').waitFor();
    assert.equal(await page.locator('#trace-rows tr[data-source="卷 HTTP"]').count(), 1);
    assert.equal(await page.locator('.sheet[data-sheet="N-02"][data-state="cold"]').count(), 1);
    assert.equal(await page.locator('.sheet[data-sheet="N-03"][data-state="cold"]').count(), 1);

    await scrollSheetToTop(page, 2);
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"]').waitFor();
    assert.equal(await page.locator('#trace-rows tr[data-source="卷 HTTP"]').count(), 2);
    assert.equal(await page.locator('.sheet[data-sheet="N-03"][data-state="cold"]').count(), 1);

    await scrollSheetToTop(page, 3);
    await page.locator('.sheet[data-sheet="N-03"][data-state="ready"]').waitFor();
    assert.equal(await page.locator('#trace-rows tr[data-source="卷 HTTP"]').count(), 3);
  });
});

test('real Chromium resumes at the exact sheet and in-page position that was left', async () => {
  await workbench(async (page) => {
    await page.locator('.sheet[data-sheet="N-01"][data-state="ready"]').waitFor();
    await scrollSheetToTop(page, 2);
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"]').waitFor();
    await scrollSheetToTop(page, 2, 120);

    const before = await scrollInfo(page);
    assert.equal(before.ordinal, 2);
    assert.ok(before.offset > 100, 'scrolled inside sheet 2, got offset ' + before.offset);
    const saved = await readSaved(page);
    assert.equal(saved.ordinal, 2);
    assert.ok(Math.abs(saved.offset - before.offset) <= 1);

    await page.locator('#resume').click();
    await page.waitForTimeout(250);
    const after = await scrollInfo(page);
    assert.equal(after.ordinal, 2);
    assert.ok(Math.abs(after.offset - before.offset) <= 2,
      'resume kept in-page position, got offset ' + after.offset + ' vs ' + before.offset);
  });
});

test('real Chromium keeps the reading position across window length changes and a fresh workbench', async () => {
  const context = await browser.newContext({ acceptDownloads: true });
  const errors = [];
  try {
    const first = await context.newPage();
    first.on('pageerror', (error) => errors.push(error.message));
    await first.goto(site + '/');
    await first.locator('.sheet[data-sheet="N-01"][data-state="ready"]').waitFor();
    await scrollSheetToTop(first, 2);
    await first.locator('.sheet[data-sheet="N-02"][data-state="ready"]').waitFor();
    await scrollSheetToTop(first, 2, 90);
    const before = await scrollInfo(first);
    assert.equal(before.ordinal, 2);

    await first.locator('#window-length').selectOption('6');
    await first.waitForTimeout(250);
    const afterResize = await scrollInfo(first);
    assert.equal(afterResize.ordinal, 2);
    assert.ok(Math.abs(afterResize.offset - before.offset) <= 2,
      'length change kept position, got ' + afterResize.offset + ' vs ' + before.offset);

    const reopened = await context.newPage();
    reopened.on('pageerror', (error) => errors.push(error.message));
    await reopened.goto(site + '/');
    await reopened.locator('.sheet[data-sheet="N-02"][data-state="ready"]').waitFor();
    const restored = await scrollInfo(reopened);
    const saved = await readSaved(reopened);
    assert.equal(restored.ordinal, 2);
    assert.ok(Math.abs(restored.offset - saved.offset) <= 2,
      'reopened workbench restored saved offset, got ' + restored.offset + ' vs ' + saved.offset);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
