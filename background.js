import { buildGroups, eligibleTabs, validateBackup, validateLooseBackup, isStale, reconcileImport } from './model.js';
import { readAll, readLooseTabs, readIcon, saveGroups, saveLooseTabs, deleteGroup, deleteLooseTab, moveLooseToGroup, clearLibrary } from './db.js';

const configure = () => chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
chrome.runtime.onInstalled.addListener(configure);
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'save-single-tab', title: 'Save tab to Better Tabs', contexts: ['tab'] });
});
chrome.runtime.onStartup.addListener(configure);
configure();

chrome.sidePanel.onOpened?.addListener(({ windowId }) => {
  chrome.runtime.sendMessage({ type: 'focusSearch', windowId }).catch(() => {});
});

async function captureIcons(tabs) {
  const urls = [...new Set(tabs.map(tab => tab.pendingUrl || tab.url))];
  const icons = [];
  // Small local Chrome favicon-cache reads, with bounded concurrency. No remote requests.
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, urls.length) }, async () => {
    while (next < urls.length) {
      const url = urls[next++];
      try {
        if (await readIcon(url)) continue;
        const endpoint = new URL(chrome.runtime.getURL('/_favicon/'));
        endpoint.searchParams.set('pageUrl', url);
        endpoint.searchParams.set('size', '32');
        const response = await fetch(endpoint, { signal: AbortSignal.timeout(1500) });
        if (response.ok) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          // Chrome's local endpoint may omit Content-Type; its favicon payload is PNG.
          if (bytes.length <= 32768 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) {
            icons.push([url, new Blob([bytes], { type: 'image/png' })]);
          }
        }
      } catch { /* A missing favicon never prevents saving a URL. */ }
    }
  }));
  return icons;
}

async function queryTabs(options) {
  const query = options.scope === 'all' ? {} : { windowId: options.windowId };
  return eligibleTabs(await chrome.tabs.query(query), options.includePinned);
}

const isEmptyNewTab = tab => !tab.pinned && ['chrome://newtab/', 'chrome://new-tab-page/'].includes(tab.pendingUrl || tab.url);
async function extraNewTabs(options, remove = false) {
  const query = options.scope === 'all' ? {} : { windowId: options.windowId };
  const tabs = await chrome.tabs.query(query);
  const byWindow = new Map();
  for (const tab of tabs) if (isEmptyNewTab(tab)) {
    if (!byWindow.has(tab.windowId)) byWindow.set(tab.windowId, []);
    byWindow.get(tab.windowId).push(tab);
  }
  let count = 0;
  for (const [windowId, blanks] of byWindow) {
    const keep = blanks.find(tab => tab.active) || blanks[0];
    for (const tab of blanks) {
      if (tab.id === keep.id) continue;
      if (!remove) { count++; continue; }
      try {
        const current = await chrome.tabs.get(tab.id);
        if (!current || current.windowId !== windowId || !isEmptyNewTab(current)) continue;
        await chrome.tabs.remove(tab.id);
        count++;
      } catch { /* A tab that changed or closed during cleanup is left alone. */ }
    }
  }
  return count;
}

export async function importTabs(options) {
  const tabs = await queryTabs(options);
  if (!tabs.length) {
    const cleaned = options.closeTabs ? await extraNewTabs(options, true) : 0;
    if (cleaned) return { saved: 0, merged: 0, groups: 0, groupIds: [], closed: 0, skipped: 0, cleaned };
    throw new Error('No tabs to import. Open a website and try again.');
  }
  const native = await chrome.tabGroups.query({});
  const incoming = buildGroups(tabs, native, options);
  const existing = await readAll();
  const { groups, deletedIds, saved, merged, groupIds } = reconcileImport(incoming, existing, options, (await readLooseTabs()).map(tab => tab.url));
  const knownIds = new Set(existing.map(group => group.id));
  const ordered = existing.filter(group => Number.isFinite(group.sortOrder));
  if (ordered.length) {
    let next = Math.min(...ordered.map(group => group.sortOrder)) - 1;
    for (const group of groups) if (!knownIds.has(group.id)) group.sortOrder = next--;
  }
  if (saved || merged) await saveGroups(groups, saved ? await captureIcons(tabs) : [], deletedIds);
  let closed = 0;
  let skipped = 0;
  let cleaned = 0;
  if (options.closeTabs) {
    // Leave a blank tab in each affected window when every tab is being put away.
    const windows = [...new Set(tabs.map(tab => tab.windowId))];
    for (const windowId of windows) {
      const current = await chrome.tabs.query({ windowId }).catch(() => []);
      if (current.length && current.every(tab => tabs.some(source => source.id === tab.id))) {
        try { await chrome.tabs.create({ windowId, url: 'chrome://newtab/', active: true }); }
        catch { skipped += tabs.filter(tab => tab.windowId === windowId).length; continue; }
      }
      for (const source of tabs.filter(tab => tab.windowId === windowId)) {
        try {
          const currentTab = await chrome.tabs.get(source.id);
          // A tab navigated during import must stay open: that new page wasn't saved.
          if ((currentTab.pendingUrl || currentTab.url) !== (source.pendingUrl || source.url)) { skipped++; continue; }
          await chrome.tabs.remove(source.id);
          closed++;
        } catch { skipped++; }
      }
    }
    cleaned = await extraNewTabs(options, true);
  }
  return { saved, merged, groups: groups.length, groupIds, closed, skipped, cleaned };
}

export async function handle(message) {
  switch (message.type) {
    case 'preview': {
      const tabs = await queryTabs(message.options);
      const emptyDuplicates = message.options.closeTabs ? await extraNewTabs(message.options) : 0;
      if (!tabs.length) return { count: 0, newCount: 0, emptyDuplicates };
      const incoming = buildGroups(tabs, await chrome.tabGroups.query({}), message.options);
      const result = reconcileImport(incoming, await readAll(), message.options, (await readLooseTabs()).map(tab => tab.url));
      return { count: tabs.length, newCount: result.saved, mergedCount: result.merged, emptyDuplicates };
    }
    case 'import': return importTabs(message.options);
    case 'importIntoCollection': return importTabs({ ...message.options, grouping: 'existing' });
    case 'saveSingleTab': {
      const tab = await chrome.tabs.get(message.tabId);
      if (!tab || !eligibleTabs([tab], true).length) throw new Error('This tab cannot be saved.');
      const url = tab.pendingUrl || tab.url;
      const [groups, loose] = await Promise.all([readAll(), readLooseTabs()]);
      if (loose.some(saved => saved.url === url) || groups.some(group => group.tabs.some(saved => saved.url === url))) return { saved: false };
      const saved = { id: crypto.randomUUID(), url, title: tab.title || url, pinned: Boolean(tab.pinned), savedAt: Date.now(), lastOpenedAt: null };
      await saveLooseTabs([saved], await captureIcons([tab]));
      return { saved: true };
    }
    case 'openLooseTab': {
      const tab = (await readLooseTabs()).find(item => item.id === message.id);
      if (!tab) throw new Error('This saved tab no longer exists.');
      await chrome.tabs.create({ windowId: message.windowId, url: tab.url, active: true });
      tab.lastOpenedAt = Date.now();
      await saveLooseTabs([tab]);
      return { opened: 1 };
    }
    case 'removeLooseTab': await deleteLooseTab(message.id); return {};
    case 'moveLooseTab': {
      const [groups, loose] = await Promise.all([readAll(), readLooseTabs()]);
      const group = groups.find(item => item.id === message.targetGroupId);
      const tab = loose.find(item => item.id === message.id);
      if (!group || !tab) throw new Error('A saved tab or collection no longer exists.');
      if (group.tabs.some(item => item.url === tab.url)) return { duplicate: true };
      const index = message.targetTabId == null ? group.tabs.length : group.tabs.findIndex(item => item.id === message.targetTabId);
      if (index < 0) throw new Error('The destination tab no longer exists.');
      group.tabs.splice(index + (message.after ? 1 : 0), 0, tab);
      await moveLooseToGroup(tab, group);
      return {};
    }
    case 'openTabs': {
      const groups = await readAll();
      const group = groups.find(item => item.id === message.groupId);
      const requested = new Set(message.tabIds);
      const tabs = group?.tabs.filter(tab => requested.has(tab.id)) || [];
      const openedUrls = new Set();
      let opened = 0, failed = 0;
      for (const tab of tabs) {
        try {
          await chrome.tabs.create({ windowId: message.windowId, url: tab.url, active: Boolean(message.active) });
          openedUrls.add(tab.url); opened++;
        } catch { failed++; }
      }
      const updated = [];
      const now = Date.now();
      for (const savedGroup of groups) {
        let changed = false;
        for (const tab of savedGroup.tabs) if (openedUrls.has(tab.url)) { tab.lastOpenedAt = now; changed = true; }
        if (changed) updated.push(savedGroup);
      }
      if (updated.length) await saveGroups(updated);
      const loose = (await readLooseTabs()).filter(tab => openedUrls.has(tab.url));
      if (loose.length) { for (const tab of loose) tab.lastOpenedAt = now; await saveLooseTabs(loose); }
      return { opened, failed };
    }
    case 'deleteStale': {
      let removed = 0;
      for (const group of await readAll()) {
        const ids = new Set(message.tabs.filter(tab => tab.groupId === group.id).map(tab => tab.tabId));
        const keep = group.tabs.filter(tab => !(ids.has(tab.id) && isStale(tab, group)));
        if (keep.length === group.tabs.length) continue;
        removed += group.tabs.length - keep.length;
        group.tabs = keep;
        await deleteGroup(group.id, keep.length ? group : undefined);
      }
      const looseIds = new Set(message.tabs.filter(tab => tab.loose).map(tab => tab.tabId));
      for (const tab of await readLooseTabs()) if (looseIds.has(tab.id) && isStale(tab, { createdAt: tab.savedAt })) { await deleteLooseTab(tab.id); removed++; }
      return { removed };
    }
    case 'rename': {
      const group = (await readAll()).find(item => item.id === message.id);
      if (!group) throw new Error('This group no longer exists.');
      group.name = String(message.name).trim().slice(0, 150);
      if (!group.name) throw new Error('Enter a group name.');
      await saveGroups([group]); return {};
    }
    case 'delete': await deleteGroup(message.id); return {};
    case 'clearLibrary': {
      const groups = await readAll();
      const loose = await readLooseTabs();
      await clearLibrary();
      return { removed: groups.reduce((count, group) => count + group.tabs.length, loose.length) };
    }
    case 'removeTab': {
      const group = (await readAll()).find(item => item.id === message.groupId);
      if (!group) return {};
      group.tabs = group.tabs.filter(tab => tab.id !== message.tabId);
      await deleteGroup(group.id, group.tabs.length ? group : undefined);
      return {};
    }
    case 'moveTab': {
      const groups = await readAll();
      const source = groups.find(group => group.id === message.sourceGroupId);
      const target = groups.find(group => group.id === message.targetGroupId);
      if (!source || !target) throw new Error('A collection no longer exists. Refresh and try again.');
      const sourceIndex = source.tabs.findIndex(tab => tab.id === message.tabId);
      if (sourceIndex < 0) throw new Error('This saved tab no longer exists.');
      if (message.targetTabId === message.tabId && source === target) return {};
      const targetIndex = message.targetTabId == null ? target.tabs.length : target.tabs.findIndex(tab => tab.id === message.targetTabId);
      if (targetIndex < 0) throw new Error('The destination tab no longer exists.');
      const [tab] = source.tabs.splice(sourceIndex, 1);
      if (source !== target && target.tabs.some(saved => saved.url === tab.url)) {
        source.tabs.splice(sourceIndex, 0, tab);
        return { duplicate: true };
      }
      let position = targetIndex + (message.after ? 1 : 0);
      if (source === target && sourceIndex < position) position--;
      target.tabs.splice(position, 0, tab);
      await saveGroups(source === target || source.tabs.length ? [...new Set([source, target])] : [target], [], source.tabs.length ? [] : [source.id]);
      return {};
    }
    case 'reorderGroup': {
      const groups = await readAll();
      const sourceIndex = groups.findIndex(group => group.id === message.sourceGroupId);
      const targetIndex = groups.findIndex(group => group.id === message.targetGroupId);
      if (sourceIndex < 0 || targetIndex < 0) throw new Error('A collection no longer exists. Refresh and try again.');
      if (sourceIndex === targetIndex) return {};
      const [source] = groups.splice(sourceIndex, 1);
      const destination = groups.findIndex(group => group.id === message.targetGroupId);
      groups.splice(destination + (message.after ? 1 : 0), 0, source);
      groups.forEach((group, index) => { group.sortOrder = index; });
      await saveGroups(groups);
      return {};
    }
    case 'restore': {
      const groups = validateBackup(message.backup);
      const loose = validateLooseBackup(message.backup);
      const existing = await readAll();
      if (existing.some(group => Number.isFinite(group.sortOrder)) || groups.some(group => Number.isFinite(group.sortOrder))) {
        const all = [...groups, ...existing];
        all.forEach((group, index) => { group.sortOrder = index; });
        await saveGroups(all);
      } else {
        await saveGroups(groups);
      }
      const existingUrls = new Set([...(await readAll()).flatMap(group => group.tabs.map(tab => tab.url)), ...(await readLooseTabs()).map(tab => tab.url)]);
      const additions = loose.filter(tab => { if (existingUrls.has(tab.url)) return false; existingUrls.add(tab.url); return true; });
      if (additions.length) await saveLooseTabs(additions);
      return { count: groups.reduce((sum, group) => sum + group.tabs.length, additions.length) };
    }
    default: throw new Error('Unknown action.');
  }
}

// Serialize writes from panels in different windows so imports and edits cannot race.
let queue = Promise.resolve();
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'save-single-tab' || !tab?.id) return;
  const operation = queue.then(() => handle({ type: 'saveSingleTab', tabId: tab.id }));
  queue = operation.catch(error => console.error('Better Tabs: could not save tab:', error));
  operation.then(() => chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {}));
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (message.type === 'focusSearch' || message.type === 'changed') return false;
  const run = () => handle(message);
  const operation = message.type === 'preview' ? run() : queue.then(run);
  if (message.type !== 'preview') queue = operation.catch(() => {});
  operation.then(result => {
    reply({ ok: true, result });
    if (message.type !== 'preview') chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
  }, error => reply({ ok: false, error: error.message || 'Something went wrong.' }));
  return true;
});
