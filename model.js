export function isSaveable(url) {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:', 'file:', 'chrome:'].includes(parsed.protocol)
      && !/^chrome:\/\/(newtab|new-tab-page)\/?$/.test(url);
  } catch { return false; }
}

export function siteName(url) {
  try { const u = new URL(url); return u.hostname.replace(/^www\./, '') || 'Local files'; }
  catch { return 'Saved tabs'; }
}

export function eligibleTabs(tabs, includePinned = false) {
  return tabs.filter(tab => !tab.incognito && (includePinned || !tab.pinned) && isSaveable(tab.pendingUrl || tab.url));
}

export function buildGroups(tabs, nativeGroups, { grouping = 'auto', name = '' } = {}) {
  const groups = new Map();
  const createdAt = Date.now();
  for (const tab of tabs) {
    const url = tab.pendingUrl || tab.url;
    const native = nativeGroups.find(group => group.id === tab.groupId);
    const key = grouping === 'collection' ? 'collection' : native ? `group:${native.id}` : `site:${siteName(url)}`;
    if (!groups.has(key)) groups.set(key, {
      id: crypto.randomUUID(),
      name: grouping === 'collection' ? name.trim() || 'Saved session' : native?.title || siteName(url),
      color: native?.color || 'blue', createdAt, tabs: []
    });
    const group = groups.get(key);
    // One saved copy per URL within a collection; all source copies can be closed.
    if (!group.tabs.some(item => item.url === url)) group.tabs.push({
      id: crypto.randomUUID(), url, title: tab.title || url, pinned: Boolean(tab.pinned), savedAt: createdAt, lastOpenedAt: null
    });
  }
  return [...groups.values()];
}

function sharedSite(group) {
  const sites = new Set(group.tabs.map(tab => siteName(tab.url)));
  return sites.size === 1 ? [...sites][0] : null;
}

function chooseGroup(groups, incoming) {
  return [...groups].sort((a, b) => {
    const overlap = group => group.tabs.filter(tab => incoming.tabs.some(item => item.url === tab.url)).length;
    return overlap(b) - overlap(a) || (a.createdAt ?? 0) - (b.createdAt ?? 0);
  })[0];
}

function mergeSavedTabs(target, source) {
  target.aliases = [...new Set([...(target.aliases || []), source.name, ...(source.aliases || [])])]
    .filter(name => typeof name === 'string' && name !== target.name);
  const byUrl = new Map(target.tabs.map(tab => [tab.url, tab]));
  for (const tab of source.tabs) {
    const current = byUrl.get(tab.url);
    if (!current) {
      target.tabs.push(tab);
      byUrl.set(tab.url, tab);
    } else {
      // Keep the freshest opening time when older collections are joined.
      if (Number.isFinite(tab.lastOpenedAt) && (!Number.isFinite(current.lastOpenedAt) || tab.lastOpenedAt > current.lastOpenedAt)) {
        current.lastOpenedAt = tab.lastOpenedAt;
      }
      if (Number.isFinite(tab.savedAt) && (!Number.isFinite(current.savedAt) || tab.savedAt < current.savedAt)) {
        current.savedAt = tab.savedAt;
      }
      current.pinned = Boolean(current.pinned || tab.pinned);
    }
  }
}

// Reuse a saved collection for matching URLs, and for repeat imports from the
// same website. Collections that already share an imported URL are joined too.
export function reconcileImport(incoming, existing, { grouping = 'auto', targetGroupId } = {}, existingLooseUrls = []) {
  const working = new Map(existing.map(group => [group.id, group]));
  const savedUrls = new Set([...existing.flatMap(group => group.tabs.map(tab => tab.url)), ...existingLooseUrls]);
  const changed = new Map();
  const deletedIds = new Set();
  const matchedIds = new Set();
  let saved = 0;
  let merged = 0;

  const explicitTarget = grouping === 'existing'
    ? existing.find(group => group.id === targetGroupId)
    : null;
  if (grouping === 'existing' && !explicitTarget) {
    throw new Error('Choose an existing collection. It may have been deleted.');
  }

  for (const group of incoming) {
    let target = explicitTarget;
    if (!target && grouping === 'auto') {
      const exact = [...working.values()].filter(candidate => candidate.tabs.some(tab => group.tabs.some(item => item.url === tab.url)));
      if (exact.length) {
        // A website group may contain tabs from several unrelated collections.
        // Only join saved collections that themselves share an exact URL.
        const remaining = new Set(exact);
        const survivors = [];
        while (remaining.size) {
          const component = [remaining.values().next().value];
          remaining.delete(component[0]);
          for (let index = 0; index < component.length; index++) {
            const urls = new Set(component[index].tabs.map(tab => tab.url));
            for (const candidate of [...remaining]) {
              if (!candidate.tabs.some(tab => urls.has(tab.url))) continue;
              remaining.delete(candidate);
              component.push(candidate);
            }
          }
          const survivor = chooseGroup(component, group);
          survivors.push(survivor);
          for (const candidate of component) {
            if (candidate.id === survivor.id) continue;
            mergeSavedTabs(survivor, candidate);
            working.delete(candidate.id);
            changed.delete(candidate.id);
            deletedIds.add(candidate.id);
            merged++;
            survivor.updatedAt = Date.now();
            changed.set(survivor.id, survivor);
          }
        }
        target = chooseGroup(survivors, group);
      } else {
        const site = sharedSite(group);
        if (site) {
          const sameSite = [...working.values()].filter(candidate => sharedSite(candidate) === site);
          target = chooseGroup(sameSite, group);
        }
      }
    }
    if (target) matchedIds.add(target.id);
    const additions = group.tabs.filter(tab => {
      if (savedUrls.has(tab.url)) return false;
      savedUrls.add(tab.url);
      return true;
    });
    if (!additions.length) continue;
    saved += additions.length;
    if (target) {
      target.tabs = [...additions, ...target.tabs];
      target.updatedAt = Date.now();
      changed.set(target.id, target);
    } else {
      group.tabs = additions;
      working.set(group.id, group);
      changed.set(group.id, group);
    }
  }
  return { groups: [...changed.values()], deletedIds: [...deletedIds], saved, merged,
    groupIds: [...new Set([...changed.keys(), ...matchedIds])].filter(id => !deletedIds.has(id)) };
}

export function validateBackup(value) {
  if (value?.format !== 'better-tabs' || value.version !== 1 || !Array.isArray(value.groups)) throw new Error('Choose a Better Tabs backup file.');
  if (value.groups.length > 10000) throw new Error('This backup has too many groups.');
  let count = 0;
  return value.groups.map(group => {
    if (typeof group.name !== 'string' || !Array.isArray(group.tabs) || group.tabs.length === 0) throw new Error('This backup contains an invalid group.');
    const tabs = group.tabs.map(tab => {
      if (++count > 100000 || typeof tab.url !== 'string' || tab.url.length > 100000 || !isSaveable(tab.url)) throw new Error('This backup contains an unsupported URL or too many tabs.');
      return { id: crypto.randomUUID(), url: tab.url, title: String(tab.title || tab.url).slice(0, 2000), pinned: Boolean(tab.pinned), savedAt: Number.isFinite(tab.savedAt) ? tab.savedAt : (Number.isFinite(group.createdAt) ? group.createdAt : Date.now()), lastOpenedAt: Number.isFinite(tab.lastOpenedAt) ? tab.lastOpenedAt : null };
    });
    return { id: crypto.randomUUID(), name: group.name.trim().slice(0, 150) || 'Restored tabs',
      aliases: Array.isArray(group.aliases) ? group.aliases.filter(name => typeof name === 'string').slice(0, 100).map(name => name.slice(0, 150)) : [],
      color: 'blue', createdAt: Number.isFinite(group.createdAt) ? group.createdAt : Date.now(),
      ...(Number.isFinite(group.sortOrder) ? { sortOrder: group.sortOrder } : {}), tabs };
  });
}

export function validateLooseBackup(value) {
  if (value?.format !== 'better-tabs' || value.version !== 1 || !Array.isArray(value.groups) || (value.looseTabs !== undefined && !Array.isArray(value.looseTabs))) throw new Error('Choose a Better Tabs backup file.');
  if ((value.looseTabs?.length || 0) > 100000) throw new Error('This backup has too many tabs.');
  return (value.looseTabs || []).map(tab => {
    if (typeof tab.url !== 'string' || tab.url.length > 100000 || !isSaveable(tab.url)) throw new Error('This backup contains an unsupported URL.');
    return { id: crypto.randomUUID(), url: tab.url, title: String(tab.title || tab.url).slice(0, 2000), pinned: Boolean(tab.pinned), savedAt: Number.isFinite(tab.savedAt) ? tab.savedAt : Date.now(), lastOpenedAt: Number.isFinite(tab.lastOpenedAt) ? tab.lastOpenedAt : null };
  });
}

export function isStale(tab, group, now = Date.now()) {
  const lastUsed = tab.lastOpenedAt ?? tab.savedAt ?? group.createdAt;
  return Number.isFinite(lastUsed) && now - lastUsed > 7 * 86400000;
}
