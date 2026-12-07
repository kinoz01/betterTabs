import { chromium, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = process.cwd();
const profile = await mkdtemp(path.join(tmpdir(), 'better-tabs-test-'));
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<html><head><title>${req.url.includes('research') ? 'Research notes' : 'Weekend reading'}</title><link rel="icon" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="></head><body>Test tab</body></html>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const launch = () => chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: { width: 358, height: 920 },
  args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, '--no-sandbox']
});
let context;
const errors = [];
try {
  context = await launch();
  let worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  assert.equal(await worker.evaluate(async () => (await chrome.sidePanel.getPanelBehavior()).openPanelOnActionClick), true);
  assert.equal(await worker.evaluate(async () => (await chrome.commands.getAll()).find(command => command.name === '_execute_action')?.shortcut), 'Alt+C');
  const panel = await context.newPage();
  panel.on('pageerror', error => errors.push(error.message));
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await expect(panel.locator('#search')).toBeFocused();
  await expect(panel.locator('#shortcut-hint')).toHaveText('Alt+C');
  const panelWindowId = await panel.evaluate(async () => (await chrome.windows.getCurrent()).id);
  await panel.locator('#view-all').focus();
  await worker.evaluate(windowId => chrome.runtime.sendMessage({ type: 'focusSearch', windowId }).catch(() => {}), panelWindowId);
  await expect(panel.locator('#search')).toBeFocused();
  await expect(panel.locator('#empty')).toContainText('A place for your open tabs.');
  await mkdir('test-results', { recursive: true });
  await panel.screenshot({ path: 'test-results/empty.png' });
  const shortcutsOpened = context.waitForEvent('page');
  await panel.locator('#shortcut-hint').click();
  const shortcutsPage = await shortcutsOpened;
  await expect(shortcutsPage).toHaveURL(/chrome:\/\/extensions\/shortcuts/);
  await shortcutsPage.close();
  const first = await context.newPage(); await first.goto(`${origin}/research`);
  const second = await context.newPage(); await second.goto(`${origin}/reading`);
  await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const ids = tabs.filter(tab => tab.url.includes('127.0.0.1')).map(tab => tab.id);
    const groupId = await chrome.tabs.group({ tabIds: ids });
    await chrome.tabGroups.update(groupId, { title: 'Research & reading', color: 'green' });
  });
  await panel.bringToFront();
  await panel.locator('#import-button').click();
  await expect(panel.locator('#include-pinned')).not.toBeChecked();
  await expect(panel.locator('input[value=close]')).toBeChecked();
  await expect(panel.locator('#save-button')).toHaveText('Import 2 new tabs');
  await panel.locator('input[value=keep]').check();
  await panel.screenshot({ path: 'test-results/import.png' });
  await panel.locator('#save-button').click();
  await expect(panel.locator('.group-name')).toHaveText('Research & reading');
  await expect(panel.locator('.tab-row')).toHaveCount(2);
  assert.equal(first.isClosed(), false);
  assert.equal(second.isClosed(), false);
  await panel.locator('#import-button').click();
  await expect(panel.locator('#save-button')).toHaveText('All tabs already saved');
  await expect(panel.locator('#save-button')).toBeDisabled();
  await panel.locator('input[value=close]').check();
  await expect(panel.locator('#save-button')).toHaveText('Close 2 already saved tabs');
  await expect(panel.locator('#save-button')).toBeEnabled();
  await panel.getByRole('button', { name: 'Cancel import' }).click();
  await panel.locator('#search').fill('weekend');
  await expect(panel.locator('.tab-row')).toHaveCount(1);
  await panel.locator('#search').fill('no-such-tab');
  await expect(panel.locator('#empty')).toContainText('Nothing here');
  await panel.locator('#search').fill('');
  await panel.getByRole('button', { name: 'Options for Research & reading' }).click();
  await panel.getByRole('button', { name: 'Rename', exact: true }).click();
  await panel.locator('#edit-name').fill('My research');
  await panel.getByRole('button', { name: 'Save name' }).click();
  await expect(panel.locator('.group-name')).toHaveText('My research');
  const fresh = await context.newPage(); await fresh.goto(`${origin}/fresh-second-import`);
  await panel.bringToFront();
  await panel.locator('#import-button').click();
  await panel.locator('#grouping').selectOption('collection');
  await panel.locator('#collection-name').fill('Put away');
  await expect(panel.locator('#save-button')).toContainText('1 new tab');
  await expect(panel.locator('#save-button')).toContainText('2 already saved');
  await panel.locator('input[value=close]').check();
  await panel.locator('#save-button').click();
  await expect(panel.locator('.group')).toHaveCount(2);
  await expect.poll(() => [first, second, fresh].every(page => page.isClosed())).toBe(true);
  await expect(panel.locator('.group').filter({ has: panel.locator('.group-name', { hasText: 'Put away' }) }).locator('.tab-row')).toHaveCount(1);
  const savedIcons = await panel.evaluate(async () => {
    const { readIcon, readAll } = await import('./db.js');
    const groups = await readAll();
    return Boolean(await readIcon(groups[0].tabs[0].url));
  });
  assert.equal(savedIcons, true, 'favicon stored on disk');
  await expect(panel.locator('.favicon img').first()).toBeVisible();
  await expect.poll(() => panel.locator('.favicon img').first().evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
  const newTab = context.waitForEvent('page');
  await panel.locator('.group').filter({ has: panel.locator('.group-name', { hasText: 'My research' }) }).locator('.tab-link').first().click();
  const reopened = await newTab; await reopened.waitForLoadState();
  assert.ok(reopened.url().startsWith(origin));
  await expect(panel.locator('.group')).toHaveCount(2);
  const overlapNew = await context.newPage(); await overlapNew.goto(`${origin}/overlap-new`);
  await worker.evaluate(async origin => {
    const matching = await chrome.tabs.query({});
    const ids = matching.filter(tab => tab.url === `${origin}/research` || tab.url === `${origin}/overlap-new`).map(tab => tab.id);
    await chrome.tabs.group({ tabIds: ids });
  }, origin);
  await panel.bringToFront();
  await panel.locator('#import-button').click();
  await panel.locator('#grouping').selectOption('auto');
  await expect(panel.locator('#save-button')).toContainText('1 new tab');
  await panel.locator('#save-button').click();
  await expect(panel.locator('.group')).toHaveCount(2);
  await expect(panel.locator('.group').filter({ has: panel.locator('.group-name', { hasText: 'My research' }) }).locator('.tab-row')).toHaveCount(3);
  assert.equal(overlapNew.isClosed(), true);
  const sameWebsite = await context.newPage(); await sameWebsite.goto(`${origin}/same-website-new-url`);
  await panel.bringToFront();
  await panel.locator('#import-button').click();
  await expect(panel.locator('#save-button')).toHaveText('Import 1 new tab');
  await panel.locator('#save-button').click();
  await expect(panel.locator('.group')).toHaveCount(2);
  await expect(panel.locator('.group').filter({ has: panel.locator('.group-name', { hasText: 'My research' }) }).locator('.tab-link').filter({ hasText: '/same-website-new-url' })).toHaveCount(1);
  assert.equal(sameWebsite.isClosed(), true);
  await panel.locator('#settings-button').click();
  const downloadPromise = panel.waitForEvent('download');
  await panel.locator('#export-button').click();
  const download = await downloadPromise;
  await download.saveAs('test-results/backup.json');
  await panel.locator('#restore-file').setInputFiles('test-results/backup.json');
  await expect(panel.locator('.group')).toHaveCount(4);
  await panel.getByRole('button', { name: 'Options for Put away' }).first().click();
  await panel.getByRole('button', { name: 'Delete collection' }).first().click();
  await panel.locator('#confirm-ok').click();
  await expect(panel.locator('.group')).toHaveCount(3);
  // Use deliberately aged records to exercise the cleanup view without waiting a week.
  await panel.evaluate(async origin => {
    const old = Date.now() - 8 * 86400000;
    await chrome.runtime.sendMessage({ type: 'restore', backup: { format: 'better-tabs', version: 1, groups: [
      { name: 'Unused fixture', createdAt: old, tabs: [
        { url: origin + '/old-a', title: 'Old A' },
        { url: origin + '/old-b', title: 'Old B' },
        { url: origin + '/old-c', title: 'Old C' },
        { url: origin + '/recent', title: 'Recent', lastOpenedAt: Date.now() }
      ] }
    ] } });
  }, origin);
  await panel.locator('#view-stale').click();
  await expect(panel.locator('.tab-row')).toHaveCount(3);
  await expect(panel.locator('#stale-count')).toHaveText('3');
  const beforeMiddle = context.pages().length;
  await panel.locator('.tab-link').filter({ hasText: 'Old A' }).click({ button: 'middle' });
  await expect(panel.locator('.tab-row')).toHaveCount(2);
  await expect(panel.locator('#confirm-dialog')).not.toBeVisible();
  assert.equal(context.pages().length, beforeMiddle, 'middle-click removes without opening a page');
  await panel.screenshot({ path: 'test-results/unused.png' });
  const beforeAll = context.pages().length;
  await panel.getByRole('button', { name: 'Open all' }).click();
  await expect(panel.locator('.tab-row')).toHaveCount(0);
  await expect(panel.locator('#confirm-dialog')).not.toBeVisible();
  await expect.poll(() => context.pages().length).toBe(beforeAll + 2);
  await expect(panel.locator('#stale-count')).toHaveText('0');
  await panel.evaluate(async origin => {
    await chrome.runtime.sendMessage({ type: 'restore', backup: { format: 'better-tabs', version: 1, groups: [
      { name: 'Cleanup fixture', createdAt: Date.now() - 9 * 86400000, tabs: [{ url: origin + '/cleanup', title: 'Cleanup' }] }
    ] } });
  }, origin);
  await expect(panel.locator('.tab-row')).toHaveCount(1);
  await panel.locator('#delete-stale').click();
  await panel.locator('#confirm-ok').click();
  await expect(panel.locator('.tab-row')).toHaveCount(0);
  await panel.locator('#view-all').click();
  await expect(panel.locator('.group')).toHaveCount(4);
  // Existing collections can be older, collapsed, and longer than one render batch.
  await panel.evaluate(async origin => {
    const { readAll, saveGroups } = await import('./db.js');
    const group = (await readAll()).find(group => group.name === 'Unused fixture');
    group.tabs.push(...Array.from({ length: 65 }, (_, i) => ({ id: `batch-${i}`, url: `${origin}/batch-${i}`, title: `Batch ${i}`, savedAt: Date.now() })));
    await saveGroups([group]);
  }, origin);
  await panel.reload();
  await panel.getByRole('button', { name: 'Unused fixture', exact: true }).click();
  await expect(panel.locator('#delete-stale')).toBeDisabled();
  assert.notEqual(await panel.locator('#delete-stale').evaluate(node => getComputedStyle(node).cursor), 'wait');
  await panel.locator('#view-stale').click();
  await panel.locator('#search').fill('nothing-matches-this-search');
  const joinPage = await context.newPage(); await joinPage.goto(`${origin}/join-new`);
  await panel.bringToFront();
  await panel.locator('#import-button').click();
  await panel.locator('#grouping').selectOption('existing');
  await panel.locator('#existing-group').selectOption(await panel.locator('#existing-group option').filter({ hasText: 'Unused fixture' }).getAttribute('value'));
  await panel.locator('input[value=keep]').check();
  // A stale worker must not silently turn an existing-collection import into new groups.
  await panel.evaluate(() => {
    window.originalSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, ...args) => message.type === 'importIntoCollection'
      ? Promise.resolve({ ok: false, error: 'Unknown action.' }) : window.originalSendMessage(message, ...args);
  });
  await panel.locator('#save-button').click();
  await expect(panel.locator('#import-error')).toContainText('Reload on Better Tabs');
  await expect(panel.locator('#import-dialog')).toBeVisible();
  await panel.evaluate(() => { chrome.runtime.sendMessage = window.originalSendMessage; });
  await panel.locator('#save-button').click();
  await expect(panel.locator('#import-dialog')).not.toBeVisible();
  await expect(panel.locator('.group')).toHaveCount(4);
  const joinedGroup = panel.locator('.group').filter({ has: panel.locator('.group-name', { hasText: 'Unused fixture' }) });
  await expect(panel.locator('#search')).toHaveValue('');
  await expect(panel.locator('#view-all')).toHaveAttribute('aria-pressed', 'true');
  await expect(joinedGroup.locator('.tab-link').filter({ hasText: '/join-new' })).toBeVisible();
  await expect(panel.locator('.group-name').first()).toHaveText('Unused fixture');
  await expect(joinedGroup.locator('.group-toggle')).toHaveAttribute('aria-expanded', 'true');
  assert.equal(joinPage.isClosed(), false);
  await panel.evaluate(async origin => {
    await chrome.runtime.sendMessage({ type: 'restore', backup: { format: 'better-tabs', version: 1, groups: [
      { name: 'Old shared group', createdAt: Date.now() - 2 * 86400000, tabs: [
        { url: `${origin}/legacy-shared`, title: 'Shared' },
        { url: `${origin}/legacy-a`, title: 'A' }
      ] },
      { name: 'New shared group', createdAt: Date.now() - 86400000, tabs: [
        { url: `${origin}/legacy-shared`, title: 'Shared again' },
        { url: `${origin}/legacy-b`, title: 'B' }
      ] }
    ] } });
  }, origin);
  await expect(panel.locator('.group')).toHaveCount(6);
  const sharedTab = await context.newPage(); await sharedTab.goto(`${origin}/legacy-shared`);
  await panel.bringToFront();
  await panel.locator('#import-button').click();
  await panel.locator('#grouping').selectOption('auto');
  await expect(panel.locator('#save-button')).toContainText('Join 2 collections');
  await panel.locator('#save-button').click();
  await expect(panel.locator('.group')).toHaveCount(5);
  const mergedGroup = panel.locator('.group').filter({ has: panel.locator('.group-name', { hasText: 'Old shared group' }) });
  await expect(mergedGroup.locator('.tab-row')).toHaveCount(3);
  await expect(mergedGroup.locator('.group-aliases')).toContainText('New shared group');
  assert.equal(sharedTab.isClosed(), false);
  await mergedGroup.locator('.tab-row').filter({ hasText: '/legacy-b' }).dragTo(mergedGroup.locator('.tab-row').filter({ hasText: '/legacy-shared' }), { targetPosition: { x: 30, y: 3 } });
  await expect(mergedGroup.locator('.tab-row').first()).toContainText('/legacy-b');
  const unusedGroup = panel.locator('.group').filter({ has: panel.locator('.group-name', { hasText: 'Unused fixture' }) });
  assert.equal(await panel.locator('.drag-handle').count(), 0, 'dragging has no grip icons');
  const firstUnusedRow = unusedGroup.locator('.tab-row').first();
  const draggedTabId = await panel.evaluate(async () => (await (await import('./db.js')).readAll()).find(group => group.name === 'Unused fixture').tabs[0].id);
  await firstUnusedRow.scrollIntoViewIfNeeded();
  const start = await firstUnusedRow.boundingBox();
  const scrollBeforeDrag = await panel.evaluate(() => scrollY);
  await panel.mouse.move(start.x + 45, start.y + start.height / 2);
  await panel.mouse.down();
  await panel.mouse.move(start.x + 55, start.y + start.height / 2 + 20, { steps: 4 });
  await panel.mouse.move(100, 885, { steps: 6 });
  await panel.waitForTimeout(500);
  assert.ok(await panel.evaluate(before => scrollY > before + 100, scrollBeforeDrag), 'holding a tab near the bottom scrolls the panel');
  await panel.mouse.move(100, 700, { steps: 3 });
  await panel.mouse.up();
  await expect.poll(() => panel.evaluate(async () => (await (await import('./db.js')).readAll()).find(group => group.name === 'Unused fixture').tabs[0].id)).not.toBe(draggedTabId);
  await mergedGroup.locator('.tab-row').first().dragTo(unusedGroup.locator('.group-heading'));
  await expect.poll(() => panel.evaluate(async () => (await (await import('./db.js')).readAll()).find(group => group.name === 'Unused fixture').tabs.at(-1).url)).toContain('/legacy-b');
  await expect(mergedGroup.locator('.tab-row')).toHaveCount(2);
  await mergedGroup.locator('.group-toggle').dragTo(unusedGroup, { targetPosition: { x: 20, y: 3 } });
  await expect(panel.locator('.group-name').first()).toHaveText('Old shared group');
  await mergedGroup.locator('.group-toggle').focus();
  await panel.keyboard.press('Alt+ArrowDown');
  await expect(panel.locator('.group-name').first()).toHaveText('Unused fixture');
  await panel.keyboard.press('Alt+ArrowUp');
  await expect(panel.locator('.group-name').first()).toHaveText('Old shared group');
  const quickPage = await context.newPage(); await quickPage.goto(`${origin}/quick-import`);
  const pinnedQuickPage = await context.newPage(); await pinnedQuickPage.goto(`${origin}/quick-pinned`);
  const quickWindowId = await worker.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(item => item.url === url);
    for (let index = 0; index < 3; index++) await chrome.tabs.create({ windowId: tab.windowId, url: 'chrome://newtab/' });
    return tab.windowId;
  }, quickPage.url());
  await worker.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(item => item.url === url);
    await chrome.tabs.update(tab.id, { pinned: true });
  }, pinnedQuickPage.url());
  await panel.bringToFront();
  await panel.locator('#import-button').click();
  await panel.locator('#grouping').selectOption('collection');
  await panel.locator('#collection-name').fill('Not the quick-import default');
  await panel.locator('#include-pinned').check();
  await panel.locator('input[value=keep]').check();
  await panel.getByRole('button', { name: 'Cancel import' }).click();
  await panel.locator('#quick-import-button').click();
  await expect(panel.locator('#import-dialog')).not.toBeVisible();
  await expect.poll(() => quickPage.isClosed()).toBe(true);
  await expect.poll(() => worker.evaluate(async windowId => (await chrome.tabs.query({ windowId })).filter(tab => tab.url === 'chrome://newtab/').length, quickWindowId)).toBe(1);
  assert.equal(pinnedQuickPage.isClosed(), false, 'quick import skips pinned tabs');
  assert.equal(await panel.evaluate(async () => {
    const groups = await (await import('./db.js')).readAll();
    return groups.some(group => group.tabs.some(tab => tab.url.endsWith('/quick-import')))
      && !groups.some(group => group.tabs.some(tab => tab.url.endsWith('/quick-pinned')))
      && !groups.some(group => group.name === 'Not the quick-import default');
  }), true, 'quick import uses fixed defaults, not the last dialog selections');
  await worker.evaluate(async windowId => {
    await chrome.tabs.create({ windowId, url: 'chrome://newtab/' });
    await chrome.tabs.create({ windowId, url: 'chrome://newtab/' });
  }, quickWindowId);
  await panel.locator('#quick-import-button').click();
  await expect.poll(() => worker.evaluate(async windowId => (await chrome.tabs.query({ windowId })).filter(tab => tab.url === 'chrome://newtab/').length, quickWindowId)).toBe(1);
  await expect(panel.locator('#toast')).toContainText('Removed 2 extra empty tabs');
  const overflow = await panel.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert.equal(overflow, false, 'no narrow-panel horizontal overflow');
  assert.equal(await panel.evaluate(() => getComputedStyle(document.documentElement).scrollbarWidth), 'thin');
  await panel.locator('#toast').evaluate(node => node.hidden = true);
  await panel.screenshot({ path: 'test-results/library.png' });
  assert.deepEqual(errors, []);
  await context.close();
  context = await launch();
  worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const persisted = await context.newPage();
  await persisted.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await expect(persisted.locator('.group')).toHaveCount(5);
  await expect(persisted.locator('.group-name').first()).toHaveText('Old shared group');
  assert.ok((await persisted.evaluate(async () => (await (await import('./db.js')).readAll()).find(group => group.name === 'Unused fixture').tabs.at(-1).url)).endsWith('/legacy-b'));
  await persisted.locator('#view-stale').click();
  await expect(persisted.locator('.tab-row')).toHaveCount(0);
  await persisted.locator('#view-all').click();
  await expect(persisted.locator('.group')).toHaveCount(5);
  const openPagesBeforeClear = context.pages().length;
  await persisted.locator('#settings-button').click();
  await expect(persisted.locator('#clear-library-button')).toBeEnabled();
  await persisted.locator('#clear-library-button').click();
  await expect(persisted.locator('#confirm-title')).toContainText('Clear all');
  await persisted.locator('#confirm-cancel').click();
  await expect(persisted.locator('.group')).toHaveCount(5);
  await persisted.locator('#clear-library-button').click();
  await persisted.locator('#confirm-ok').click();
  await expect(persisted.locator('.group')).toHaveCount(0);
  await expect(persisted.locator('#count')).toHaveText('0 tabs · 0 groups');
  await expect(persisted.locator('#clear-library-button')).toBeDisabled();
  assert.equal(context.pages().length, openPagesBeforeClear, 'clearing saved tabs does not close browser tabs');
  await persisted.locator('#settings-button').click();
  await persisted.locator('#restore-file').setInputFiles('test-results/backup.json');
  await expect(persisted.locator('.group')).toHaveCount(2);
  assert.ok((await worker.evaluate(() => chrome.runtime.getManifest().permissions)).includes('contextMenus'));
  const solo = await context.newPage(); await solo.goto(`${origin}/solo-save`);
  const soloId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url).id, `${origin}/solo-save`);
  assert.deepEqual(await persisted.evaluate(tabId => chrome.runtime.sendMessage({ type: 'saveSingleTab', tabId }), soloId), { ok: true, result: { saved: true } });
  await expect(persisted.locator('#view-all')).toHaveText('Saved');
  await expect(persisted.locator('#history-section')).toBeHidden();
  await expect(persisted.locator('#groups .group')).toHaveCount(2);
  await persisted.locator('#view-history').click();
  await expect(persisted.locator('#history-section')).toBeVisible();
  await expect(persisted.locator('#collections-section')).toBeHidden();
  await expect(persisted.locator('#loose-tabs .tab-row')).toHaveCount(1);
  await expect(persisted.locator('#loose-count')).toContainText('newest first');
  await persisted.screenshot({ path: 'test-results/history.png' });
  await persisted.evaluate(async () => {
    const { readLooseTabs, saveLooseTabs } = await import('./db.js');
    const [tab] = await readLooseTabs();
    tab.savedAt = Date.now() - 8 * 86400000;
    await saveLooseTabs([tab]);
    await chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
  });
  await expect(persisted.locator('#stale-count')).toHaveText('0');
  await persisted.locator('#view-stale').click();
  await expect(persisted.locator('#groups .tab-row')).toHaveCount(0);
  await persisted.locator('#view-history').click();
  await expect(persisted.locator('#loose-tabs .tab-row')).toHaveCount(1);
  assert.equal(solo.isClosed(), false);
  assert.deepEqual(await persisted.evaluate(tabId => chrome.runtime.sendMessage({ type: 'saveSingleTab', tabId }), soloId), { ok: true, result: { saved: false } });
  await persisted.locator('#search').fill('solo-save');
  await expect(persisted.locator('#loose-tabs .tab-row')).toHaveCount(1);
  await persisted.locator('#search').fill('missing-solo');
  await expect(persisted.locator('#loose-tabs')).toBeHidden();
  await expect(persisted.locator('#empty')).toContainText('Nothing here');
  await persisted.locator('#search').fill('');
  await persisted.locator('#loose-tabs .history-move').click();
  await expect(persisted.locator('#move-dialog')).toBeVisible();
  await persisted.locator('#move-form button[type=submit]').click();
  await expect(persisted.locator('#view-all')).toHaveAttribute('aria-pressed', 'true');
  await expect(persisted.locator('#history-section')).toBeHidden();
  await persisted.locator('#view-history').click();
  await expect(persisted.locator('#empty')).toContainText('Your History is empty');
  assert.ok((await persisted.evaluate(async () => (await (await import('./db.js')).readAll()).some(group => group.tabs.some(tab => tab.url.endsWith('/solo-save'))))));
  console.log('PASS: extension import, grouping, backups, clear, drag, unused cleanup, persistence, and separate Saved/Unused/History views.');
} finally {
  if (context) await context.close();
  server.close();
  await rm(profile, { recursive: true, force: true });
}
