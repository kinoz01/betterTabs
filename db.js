let connection;
export function database() {
  if (!connection) connection = new Promise((resolve, reject) => {
    const request = indexedDB.open('better-tabs', 2);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('groups')) request.result.createObjectStore('groups', { keyPath: 'id' });
      if (!request.result.objectStoreNames.contains('icons')) request.result.createObjectStore('icons');
      request.result.createObjectStore('looseTabs', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { connection = undefined; reject(request.error); };
  });
  return connection;
}

export async function readLooseTabs() {
  const db = await database();
  return new Promise((resolve, reject) => {
    const request = db.transaction('looseTabs').objectStore('looseTabs').getAll();
    request.onsuccess = () => resolve(request.result.sort((a, b) => b.savedAt - a.savedAt || a.id.localeCompare(b.id)));
    request.onerror = () => reject(request.error);
  });
}

export async function saveLooseTabs(tabs, icons = []) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['looseTabs', 'icons'], 'readwrite', { durability: 'strict' });
    for (const tab of tabs) tx.objectStore('looseTabs').put(tab);
    for (const [url, blob] of icons) tx.objectStore('icons').put(blob, url);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('Could not save your tab to disk.'));
  });
}

function cleanIcons(tx) {
  const groups = tx.objectStore('groups').getAll();
  const loose = tx.objectStore('looseTabs').getAll();
  let ready = 0;
  const clean = () => {
    if (++ready !== 2) return;
    const used = new Set([...groups.result.flatMap(group => group.tabs.map(tab => tab.url)), ...loose.result.map(tab => tab.url)]);
    const cursor = tx.objectStore('icons').openCursor();
    cursor.onsuccess = () => {
      const entry = cursor.result;
      if (!entry) return;
      if (!used.has(entry.key)) entry.delete();
      entry.continue();
    };
  };
  groups.onsuccess = clean;
  loose.onsuccess = clean;
}

export async function deleteLooseTab(id) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['groups', 'looseTabs', 'icons'], 'readwrite');
    tx.objectStore('looseTabs').delete(id);
    cleanIcons(tx);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export async function moveLooseToGroup(tab, group) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['looseTabs', 'groups'], 'readwrite', { durability: 'strict' });
    tx.objectStore('groups').put(group);
    tx.objectStore('looseTabs').delete(tab.id);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('Could not move the saved tab.'));
  });
}

export async function readAll() {
  const db = await database();
  return new Promise((resolve, reject) => {
    const request = db.transaction('groups').objectStore('groups').getAll();
    request.onsuccess = () => resolve(request.result.sort((a, b) => {
      const aOrdered = Number.isFinite(a.sortOrder), bOrdered = Number.isFinite(b.sortOrder);
      if (aOrdered && bOrdered) return a.sortOrder - b.sortOrder;
      if (aOrdered !== bOrdered) return aOrdered ? 1 : -1;
      return (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt);
    }));
    request.onerror = () => reject(request.error);
  });
}

export async function readIcon(url) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const request = db.transaction('icons').objectStore('icons').get(url);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Resolve only once the disk transaction commits. Never close tabs before this.
export async function saveGroups(groups, icons = [], deletedIds = []) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['groups', 'icons'], 'readwrite', { durability: 'strict' });
    for (const group of groups) tx.objectStore('groups').put(group);
    for (const id of deletedIds) tx.objectStore('groups').delete(id);
    for (const [url, blob] of icons) tx.objectStore('icons').put(blob, url);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('Could not save your tabs to disk.'));
    tx.onerror = () => {};
  });
}

export async function deleteGroup(id, replacement) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['groups', 'looseTabs', 'icons'], 'readwrite');
    const store = tx.objectStore('groups');
    if (replacement) store.put(replacement); else store.delete(id);
    cleanIcons(tx);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export async function clearLibrary() {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['groups', 'looseTabs', 'icons'], 'readwrite', { durability: 'strict' });
    tx.objectStore('groups').clear();
    tx.objectStore('looseTabs').clear();
    tx.objectStore('icons').clear();
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('Could not clear your saved tabs.'));
    tx.onerror = () => {};
  });
}
