import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { buildGroups, eligibleTabs, validateBackup, isSaveable, isStale, reconcileImport } from '../model.js';
import { database, saveGroups, saveLooseTabs, readAll, readLooseTabs, readIcon, deleteGroup } from '../db.js';

const tabs = [
  { id: 1, windowId: 10, url: 'https://example.com/a', title: 'A', groupId: 5, pinned: false },
  { id: 2, windowId: 10, url: 'https://other.com/b', title: 'B', groupId: 5, pinned: false },
  { id: 3, windowId: 10, url: 'https://example.com/c', title: 'C', groupId: -1, pinned: true },
  { id: 4, windowId: 10, url: 'https://example.com/c', title: 'C duplicate', groupId: -1, pinned: false }
];
test('preserves native groups, groups remaining tabs by site, and deduplicates', () => {
  const groups = buildGroups(tabs, [{ id: 5, title: 'My research', color: 'green' }]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, 'My research');
  assert.equal(groups[0].tabs.length, 2);
  assert.equal(groups[1].name, 'example.com');
  assert.equal(groups[1].tabs.length, 1);
  assert.equal(buildGroups(tabs, [], { grouping: 'collection', name: ' Weekend ' })[0].name, 'Weekend');
});
test('filters private, new-tab, unsafe URLs and optionally pinned tabs', () => {
  assert.equal(eligibleTabs([...tabs, { url: 'chrome://newtab/' }, { url: 'https://private.test', incognito: true }], false).length, 3);
  for (const url of ['javascript:alert(1)', 'data:text/html,hey', 'chrome-extension://id/page', 'bad', 'about:blank']) assert.equal(isSaveable(url), false);
  assert.equal(isSaveable('file:///tmp/readme.txt'), true);
  assert.equal(eligibleTabs([{ url: 'chrome://newtab/', pendingUrl: 'https://example.com/' }]).length, 1);
});
test('backup validation rejects executable URLs and regenerates IDs', () => {
  const backup = { format: 'better-tabs', version: 1, groups: buildGroups(tabs, []) };
  assert.notEqual(validateBackup(backup)[0].id, backup.groups[0].id);
  backup.groups[0].tabs[0].url = 'javascript:alert(1)';
  assert.throws(() => validateBackup(backup), /unsupported/);
  assert.throws(() => validateBackup({}), /backup/);
});
test('atomic disk saves and icon garbage collection retain shared icons', async () => {
  const a = { id: 'a', createdAt: 1, tabs: [{ url: 'https://shared.test' }] };
  const b = { id: 'b', createdAt: 2, tabs: [{ url: 'https://shared.test' }, { url: 'https://unique.test' }] };
  await saveGroups([a, b], [['https://shared.test', new Blob(['icon'])], ['https://unique.test', new Blob(['icon2'])]]);
  assert.deepEqual((await readAll()).map(g => g.id), ['b', 'a']);
  await deleteGroup('b');
  assert.ok(await readIcon('https://shared.test'));
  assert.equal(await readIcon('https://unique.test'), undefined);
  await deleteGroup('a');
  assert.equal((await readAll()).length, 0);
  assert.equal(await readIcon('https://shared.test'), undefined);
});

let liveTabs = [], removed = [], blankCreated = 0, navigateDuringCapture = false;
const noOp = { addListener() {} };
let contextClick, contextMenu;
const installed = [];
globalThis.chrome = {
  contextMenus: { create(menu) { contextMenu = menu; }, onClicked: { addListener(listener) { contextClick = listener; } } },
  sidePanel: { setPanelBehavior: async () => {}, onOpened: noOp },
  runtime: { id: 'test', onInstalled: { addListener(listener) { installed.push(listener); } }, onStartup: noOp, onMessage: noOp, getURL: path => `https://extension.test${path}`, sendMessage: async () => {} },
  tabGroups: { query: async () => [] },
  tabs: {
    query: async ({ windowId } = {}) => liveTabs.filter(t => windowId === undefined || t.windowId === windowId).map(t => ({ ...t })),
    get: async id => liveTabs.find(tab => tab.id === id),
    create: async ({ windowId, url }) => { blankCreated++; liveTabs.push({ id: 999, windowId, url, active: true }); },
    remove: async id => {
      const tab = liveTabs.find(item => item.id === id);
      if (isSaveable(tab.url)) assert.ok((await readAll()).some(group => group.tabs.some(saved => saved.url === tab.url)), 'must commit saved URL before closing');
      removed.push(id); liveTabs = liveTabs.filter(tab => tab.id !== id);
    }
  }
};
globalThis.fetch = async () => {
  if (navigateDuringCapture) liveTabs[0].url = 'https://navigated.test/';
  return { ok: true, arrayBuffer: async () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer };
};
const { importTabs, handle } = await import('../background.js');
test('registers the tab-strip right-click action', () => {
  installed.forEach(listener => listener());
  assert.equal(contextMenu.id, 'save-single-tab');
  assert.deepEqual(contextMenu.contexts, ['tab']);
  assert.equal(typeof contextClick, 'function');
});
async function reset() {
  const db = await database();
  await new Promise(resolve => { const tx = db.transaction(['groups', 'looseTabs', 'icons'], 'readwrite'); tx.objectStore('groups').clear(); tx.objectStore('looseTabs').clear(); tx.objectStore('icons').clear(); tx.oncomplete = resolve; });
  liveTabs = tabs.map(tab => ({ ...tab })); removed = []; blankCreated = 0; navigateDuringCapture = false;
}
test('one-tab save stays outside collections, keeps the live tab, and skips duplicates', async () => {
  await reset();
  assert.deepEqual(await handle({ type: 'saveSingleTab', tabId: 1 }), { saved: true });
  assert.equal((await readLooseTabs())[0].url, tabs[0].url);
  assert.equal((await readAll()).length, 0);
  assert.equal(removed.length, 0);
  assert.deepEqual(await handle({ type: 'saveSingleTab', tabId: 1 }), { saved: false });
  assert.equal((await readLooseTabs()).length, 1);
  const imported = await importTabs({ scope: 'all', closeTabs: false });
  assert.equal(imported.saved, 2);
  assert.equal((await readLooseTabs()).length, 1);
  assert.ok(!(await readAll()).some(group => group.tabs.some(tab => tab.url === tabs[0].url)));
});
test('uncollected tabs sort by saved time and survive backup, moving, and clear', async () => {
  await reset();
  await saveLooseTabs([
    { id: 'old', url: 'https://loose.test/old', title: 'Old', savedAt: 1 },
    { id: 'new', url: 'https://loose.test/new', title: 'New', savedAt: 2 }
  ], [['https://loose.test/old', new Blob(['icon'])]]);
  assert.deepEqual((await readLooseTabs()).map(tab => tab.id), ['new', 'old']);
  await saveGroups([{ id: 'target', name: 'Target', createdAt: 3, tabs: [{ id: 'existing', url: 'https://target.test' }] }]);
  await handle({ type: 'moveLooseTab', id: 'new', targetGroupId: 'target' });
  assert.deepEqual((await readLooseTabs()).map(tab => tab.id), ['old']);
  assert.ok((await readAll())[0].tabs.some(tab => tab.id === 'new'));
  const backup = { format: 'better-tabs', version: 1, groups: [], looseTabs: await readLooseTabs() };
  await handle({ type: 'clearLibrary' });
  assert.equal((await readLooseTabs()).length, 0);
  assert.equal(await readIcon('https://loose.test/old'), undefined);
  assert.deepEqual(await handle({ type: 'restore', backup }), { count: 1 });
  assert.equal((await readLooseTabs()).length, 1);
});
test('clear library removes every saved collection and icon without closing browser tabs', async () => {
  await reset();
  await saveGroups([
    { id: 'clear-a', name: 'A', tabs: [{ url: 'https://clear.test/a' }] },
    { id: 'clear-b', name: 'B', tabs: [{ url: 'https://clear.test/b' }, { url: 'https://clear.test/c' }] }
  ], [['https://clear.test/a', new Blob(['icon'])]]);
  const liveIds = liveTabs.map(tab => tab.id);
  assert.deepEqual(await handle({ type: 'clearLibrary' }), { removed: 3 });
  assert.deepEqual(await readAll(), []);
  assert.equal(await readIcon('https://clear.test/a'), undefined);
  assert.deepEqual(liveTabs.map(tab => tab.id), liveIds);
  assert.deepEqual(removed, []);
});
test('drag moves tabs within and across collections, removes empty sources, and preserves order', async () => {
  await reset();
  await saveGroups([
    { id: 'move-a', name: 'A', createdAt: 1, tabs: [
      { id: 'a1', url: 'https://move.test/a', title: 'A' },
      { id: 'a2', url: 'https://move.test/b', title: 'B' }
    ] },
    { id: 'move-b', name: 'B', createdAt: 2, tabs: [
      { id: 'b1', url: 'https://move.test/c', title: 'C' }
    ] }
  ]);
  await handle({ type: 'moveTab', sourceGroupId: 'move-a', tabId: 'a2', targetGroupId: 'move-a', targetTabId: 'a1', after: false });
  assert.deepEqual((await readAll()).find(group => group.id === 'move-a').tabs.map(tab => tab.id), ['a2', 'a1']);
  await handle({ type: 'moveTab', sourceGroupId: 'move-a', tabId: 'a2', targetGroupId: 'move-b', targetTabId: 'b1', after: true });
  assert.deepEqual((await readAll()).find(group => group.id === 'move-b').tabs.map(tab => tab.id), ['b1', 'a2']);
  await handle({ type: 'moveTab', sourceGroupId: 'move-a', tabId: 'a1', targetGroupId: 'move-b', targetTabId: 'b1', after: false });
  assert.deepEqual((await readAll()).map(group => group.id), ['move-b']);
  assert.deepEqual((await readAll())[0].tabs.map(tab => tab.id), ['a1', 'b1', 'a2']);
});
test('collection drag order survives edits and new imports', async () => {
  await reset();
  await saveGroups([
    { id: 'order-a', name: 'A', createdAt: 1, tabs: [{ id: 'oa', url: 'https://order.test/a' }] },
    { id: 'order-b', name: 'B', createdAt: 2, tabs: [{ id: 'ob', url: 'https://order.test/b' }] }
  ]);
  await handle({ type: 'reorderGroup', sourceGroupId: 'order-a', targetGroupId: 'order-b', after: false });
  assert.deepEqual((await readAll()).map(group => group.id), ['order-a', 'order-b']);
  await handle({ type: 'rename', id: 'order-b', name: 'Renamed' });
  assert.deepEqual((await readAll()).map(group => group.id), ['order-a', 'order-b']);
  liveTabs = [{ id: 100, windowId: 10, url: 'https://new-import.test/', title: 'New', groupId: -1, pinned: false }];
  await importTabs({ scope: 'all', closeTabs: false });
  assert.equal((await readAll())[0].name, 'new-import.test');
});
test('keep-open import persists without removing any source tabs', async () => {
  await reset();
  const result = await importTabs({ scope: 'all', closeTabs: false });
  assert.equal(result.saved, 3); assert.equal(removed.length, 0); assert.equal(blankCreated, 0);
});
test('close import commits first, closes duplicates and preserves a blank window', async () => {
  await reset();
  const result = await importTabs({ scope: 'all', closeTabs: true, includePinned: true });
  assert.equal(result.saved, 3); assert.equal(result.closed, 4); assert.equal(blankCreated, 1);
});
test('close import keeps one existing new tab per window and removes extra empty tabs', async () => {
  await reset();
  liveTabs.push(
    { id: 20, windowId: 10, url: 'chrome://newtab/', active: false },
    { id: 21, windowId: 10, url: 'chrome://newtab/', active: true },
    { id: 22, windowId: 10, url: 'chrome://newtab/', active: false },
    { id: 23, windowId: 10, url: 'chrome://newtab/', pinned: true },
    { id: 30, windowId: 11, url: 'https://other-window.test/', title: 'Other window', groupId: -1 },
    { id: 31, windowId: 11, url: 'chrome://newtab/' },
    { id: 32, windowId: 11, url: 'chrome://newtab/' }
  );
  const result = await importTabs({ scope: 'all', closeTabs: true, includePinned: true });
  assert.equal(result.cleaned, 3);
  assert.equal(blankCreated, 0);
  assert.deepEqual(liveTabs.filter(tab => tab.windowId === 10 && tab.url === 'chrome://newtab/').map(tab => tab.id), [21, 23]);
  assert.equal(liveTabs.filter(tab => tab.windowId === 11 && tab.url === 'chrome://newtab/').length, 1);
});
test('empty-tab-only import cleans duplicates but keep-open import leaves them', async () => {
  await reset();
  liveTabs = [
    { id: 40, windowId: 10, url: 'chrome://newtab/' },
    { id: 41, windowId: 10, url: 'chrome://newtab/', active: true },
    { id: 42, windowId: 10, url: 'chrome://newtab/' }
  ];
  assert.equal((await handle({ type: 'preview', options: { scope: 'all', closeTabs: true } })).emptyDuplicates, 2);
  await assert.rejects(importTabs({ scope: 'all', closeTabs: false }), /No tabs to import/);
  assert.equal(liveTabs.length, 3);
  const result = await importTabs({ scope: 'all', closeTabs: true });
  assert.equal(result.cleaned, 2);
  assert.deepEqual(liveTabs.map(tab => tab.id), [41]);
});
test('navigation during save leaves the changed tab open', async () => {
  await reset(); navigateDuringCapture = true;
  const result = await importTabs({ scope: 'all', closeTabs: true, includePinned: true });
  assert.equal(result.skipped, 1); assert.ok(!removed.includes(1));
});
test('a failed storage commit never closes tabs', async () => {
  await reset();
  const db = await database(); const original = db.transaction.bind(db);
  db.transaction = (...args) => { if (args[1] === 'readwrite') throw new Error('Disk full'); return original(...args); };
  try { await assert.rejects(importTabs({ scope: 'all', closeTabs: true, includePinned: true }), /Disk full/); }
  finally { db.transaction = original; }
  assert.equal(removed.length, 0); assert.equal(blankCreated, 0);
});

test('pinned tabs are excluded by default and stay open on close-import', async () => {
  await reset();
  assert.equal(eligibleTabs(tabs).length, 3);
  const result = await importTabs({ scope: 'all', closeTabs: true });
  assert.equal(result.closed, 3);
  assert.ok(liveTabs.some(tab => tab.id === 3));
});
test('unused cutoff is strictly over seven days and handles old records/backups', () => {
  const now = Date.now(), week = 7 * 86400000;
  assert.equal(isStale({}, { createdAt: now - week }, now), false);
  assert.equal(isStale({}, { createdAt: now - week - 1 }, now), true);
  assert.equal(isStale({ lastOpenedAt: now }, { createdAt: 1 }, now), false);
  assert.equal(isStale({ savedAt: now }, { createdAt: 1 }, now), false);
  const restored = validateBackup({ format: 'better-tabs', version: 1, groups: [{ name: 'Old', createdAt: 1, tabs: [{ url: 'https://test.com', lastOpenedAt: now }] }] });
  assert.equal(restored[0].tabs[0].lastOpenedAt, now);
  assert.equal(isStale(restored[0].tabs[0], restored[0], now), false);
});
test('opening updates duplicate saved URLs and bulk cleanup rechecks recent use', async () => {
  await reset();
  const old = Date.now() - 8 * 86400000;
  await saveGroups([
    { id: 'old', name: 'Old', createdAt: old, tabs: [{ id: 'a', url: 'https://example.com/a' }, { id: 'b', url: 'https://example.com/b' }] },
    { id: 'copy', name: 'Copy', createdAt: old, tabs: [{ id: 'c', url: 'https://example.com/a' }] }
  ]);
  const result = await handle({ type: 'openTabs', groupId: 'old', tabIds: ['a'], windowId: 10 });
  assert.equal(result.opened, 1);
  const saved = await readAll();
  assert.ok(saved.every(group => group.tabs.filter(tab => tab.url.endsWith('/a')).every(tab => !isStale(tab, group))));
  const cleanup = await handle({ type: 'deleteStale', tabs: [{ groupId: 'old', tabId: 'a' }, { groupId: 'old', tabId: 'b' }, { groupId: 'copy', tabId: 'c' }] });
  assert.equal(cleanup.removed, 1);
  assert.equal((await readAll()).flatMap(group => group.tabs).length, 2);
});

test('joining an existing collection preserves it and deduplicates imported URLs', async () => {
  await reset();
  await saveGroups([{ id: 'target', name: 'Keep this name', createdAt: 1, tabs: [{ id: 'original', url: 'https://example.com/a', title: 'Original', lastOpenedAt: 123 }] }]);
  const result = await importTabs({ scope: 'all', grouping: 'existing', targetGroupId: 'target', closeTabs: false });
  const saved = await readAll();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, 'target');
  assert.equal(saved[0].name, 'Keep this name');
  assert.equal(saved[0].tabs.length, 3);
  assert.equal(saved[0].tabs.find(tab => tab.id === 'original').lastOpenedAt, 123);
  assert.equal(result.saved, 2);
  const repeated = await importTabs({ scope: 'all', grouping: 'existing', targetGroupId: 'target', closeTabs: true });
  assert.equal(repeated.saved, 0);
  assert.equal(repeated.closed, 3);
});

test('missing destination never closes source tabs', async () => {
  await reset();
  await assert.rejects(importTabs({ scope: 'all', grouping: 'existing', targetGroupId: 'missing', closeTabs: true }), /existing collection/);
  assert.equal(removed.length, 0);
});

test('automatic repeat import appends new URLs to the strongest overlapping collection', () => {
  const existing = [
    { id: 'older', name: 'Older', createdAt: 1, tabs: [{ url: 'https://a.test/one' }] },
    { id: 'research', name: 'Research', createdAt: 2, tabs: [
      { url: 'https://a.test/one' }, { url: 'https://a.test/two' }
    ] }
  ];
  const incoming = [{ id: 'new', name: 'Browser group', tabs: [
    { url: 'https://a.test/one' }, { url: 'https://a.test/two' }, { url: 'https://a.test/three' }
  ] }];
  const result = reconcileImport(incoming, existing);
  assert.equal(result.saved, 1);
  assert.deepEqual(result.groupIds, ['research']);
  assert.equal(result.groups[0].name, 'Research');
  assert.deepEqual(result.groups[0].tabs.map(tab => tab.url), [
    'https://a.test/three', 'https://a.test/one', 'https://a.test/two'
  ]);
  assert.equal(existing[0].tabs.length, 1);
});

test('repeat imports never create a second saved copy of a URL', async () => {
  await reset();
  const first = await importTabs({ scope: 'all', closeTabs: false });
  const repeat = await importTabs({ scope: 'all', closeTabs: true });
  assert.equal(first.saved, 3);
  assert.equal(repeat.saved, 0);
  assert.equal(repeat.closed, 3);
  assert.equal((await readAll()).flatMap(group => group.tabs).length, 3);
});

test('explicit destination still skips URLs saved in other collections', () => {
  const incoming = [{ id: 'new', tabs: [
    { url: 'https://saved.test/' }, { url: 'https://fresh.test/' }
  ] }];
  const existing = [
    { id: 'first', name: 'First', tabs: [{ url: 'https://saved.test/' }] },
    { id: 'target', name: 'Target', tabs: [] }
  ];
  const result = reconcileImport(incoming, existing, { grouping: 'existing', targetGroupId: 'target' });
  assert.equal(result.saved, 1);
  assert.deepEqual(result.groups[0].tabs.map(tab => tab.url), ['https://fresh.test/']);
});

test('repeat website import joins different URLs from the same site', () => {
  const existing = [{ id: 'site', name: 'example.com', createdAt: 1,
    tabs: [{ url: 'https://example.com/first' }] }];
  const incoming = [{ id: 'fresh', name: 'example.com', createdAt: 2,
    tabs: [{ url: 'https://example.com/second' }] }];
  const result = reconcileImport(incoming, existing);
  assert.equal(result.saved, 1);
  assert.deepEqual(result.groupIds, ['site']);
  assert.deepEqual(result.groups[0].tabs.map(tab => tab.url), [
    'https://example.com/second', 'https://example.com/first'
  ]);
});

test('reimporting a shared URL joins older collections without losing unique tabs', async () => {
  await reset();
  const shared = 'https://legacy.test/shared';
  await saveGroups([
    { id: 'older', name: 'Older', createdAt: 1, tabs: [
      { id: 'old-shared', url: shared, lastOpenedAt: 5 },
      { id: 'unique-a', url: 'https://legacy.test/a' }
    ] },
    { id: 'newer', name: 'Newer', createdAt: 2, tabs: [
      { id: 'new-shared', url: shared, lastOpenedAt: 9 },
      { id: 'unique-b', url: 'https://legacy.test/b' }
    ] }
  ]);
  liveTabs = [{ id: 11, windowId: 10, url: shared, title: 'Shared', groupId: -1 }];
  const result = await importTabs({ scope: 'all', closeTabs: true });
  const groups = await readAll();
  assert.equal(result.saved, 0);
  assert.equal(result.merged, 1);
  assert.equal(result.closed, 1);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, 'Older');
  assert.deepEqual(groups[0].aliases, ['Newer']);
  assert.deepEqual(new Set(groups[0].tabs.map(tab => tab.url)), new Set([
    shared, 'https://legacy.test/a', 'https://legacy.test/b'
  ]));
  assert.equal(groups[0].tabs.find(tab => tab.url === shared).lastOpenedAt, 9);
});

test('an import spanning unrelated collections joins only collections with duplicate URLs', () => {
  const existing = [
    { id: 'reading', name: 'Reading', createdAt: 1, tabs: [{ url: 'https://example.com/read' }] },
    { id: 'older', name: 'Older', createdAt: 2, tabs: [{ url: 'https://example.com/shared' }] },
    { id: 'newer', name: 'Newer', createdAt: 3, tabs: [{ url: 'https://example.com/shared' }] }
  ];
  const incoming = [{ id: 'site', name: 'example.com', tabs: [
    { url: 'https://example.com/read' }, { url: 'https://example.com/shared' }
  ] }];
  const result = reconcileImport(incoming, existing);
  assert.equal(result.merged, 1);
  assert.deepEqual(result.deletedIds, ['newer']);
  assert.equal(existing[0].tabs.length, 1);
  assert.equal(result.groups[0].id, 'older');
});
