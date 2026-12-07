import { readAll, readLooseTabs, readIcon } from './db.js';
import { siteName, isStale } from './model.js';
const $ = selector => document.querySelector(selector);
let groups = [], looseTabs = [], windowId, pageLimit = 40, looseLimit = 60, editingId, movingId, toastTimer, view = 'all';
let listedStale = [];
const collapsed = new Set();
const objectUrls = new Set();
let dragged = null;
let dragY = null, scrollFrame = 0;
function scrollWhileDragging() {
  scrollFrame = 0;
  if (!dragged || dragY === null) return;
  const edge = 80;
  const top = Math.max(0, document.querySelector('header').getBoundingClientRect().bottom);
  const bottom = innerHeight - document.querySelector('footer').getBoundingClientRect().height;
  const above = top + edge - dragY;
  const below = dragY - (bottom - edge);
  const speed = above > 0 ? -Math.min(28, Math.max(3, above * .38))
    : below > 0 ? Math.min(28, Math.max(3, below * .38)) : 0;
  if (speed) window.scrollBy(0, speed);
  scrollFrame = requestAnimationFrame(scrollWhileDragging);
}
function stopDrag() {
  dragged = null; dragY = null;
  if (scrollFrame) cancelAnimationFrame(scrollFrame);
  scrollFrame = 0;
  clearDropHints();
  document.querySelectorAll('.dragging').forEach(node => node.classList.remove('dragging'));
}
function trackDraggedPointer(event) {
  if (!dragged) return;
  if (event.type === 'dragover') event.preventDefault();
  if (event.clientX === 0 && event.clientY === 0) return;
  dragY = event.clientY;
  if (!scrollFrame) scrollFrame = requestAnimationFrame(scrollWhileDragging);
}
for (const type of ['drag', 'dragenter', 'dragover']) document.addEventListener(type, trackDraggedPointer, true);
document.addEventListener('drop', stopDrag);
document.addEventListener('dragend', stopDrag);
document.addEventListener('dragleave', event => { if (!event.relatedTarget && (event.clientY < 0 || event.clientY > innerHeight)) { dragY = null; } });
window.addEventListener('blur', () => { dragY = null; });
function clearDropHints() {
  document.querySelectorAll('.drop-before,.drop-after,.drop-inside').forEach(node => node.classList.remove('drop-before', 'drop-after', 'drop-inside'));
}
function startDrag(event, item, node) {
  dragged = item;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', item.kind === 'group' ? item.name : item.url);
  node.classList.add('dragging');
}
function keyboardMove(node, onKey) {
  node.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
  node.addEventListener('keydown', async event => {
    if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    try { await onKey(event.key === 'ArrowDown'); } catch (error) { toast(error.message, true); }
  });
}
async function finishMove(type, data, focusId, revealId) {
  const result = await rpc(type, data);
  if (result.duplicate) { toast('This URL is already saved in that collection.'); return; }
  view = 'all'; $('#search').value = ''; pageLimit = Math.max(pageLimit, groups.length + 1);
  if (revealId) collapsed.delete(revealId);
  await refresh();
  document.getElementById(focusId)?.focus();
}
async function moveGroupByKey(groupId, down) {
  const index = groups.findIndex(group => group.id === groupId);
  const target = groups[index + (down ? 1 : -1)];
  if (!target) return;
  await finishMove('reorderGroup', { sourceGroupId: groupId, targetGroupId: target.id, after: down }, `toggle-${groupId}`);
}
async function moveTabByKey(groupId, tabId, down) {
  const groupIndex = groups.findIndex(group => group.id === groupId);
  const group = groups[groupIndex];
  const index = group?.tabs.findIndex(tab => tab.id === tabId) ?? -1;
  if (index < 0) return;
  const adjacent = group.tabs[index + (down ? 1 : -1)];
  const other = adjacent ? group : groups[groupIndex + (down ? 1 : -1)];
  if (!other) return;
  await finishMove('moveTab', { sourceGroupId: groupId, tabId, targetGroupId: other.id,
    targetTabId: adjacent?.id ?? (down ? other.tabs[0]?.id : other.tabs.at(-1)?.id),
    after: adjacent ? down : !down }, `tab-link-${tabId}`, other.id);
}
const rpc = async (type, data = {}) => {
  const response = await chrome.runtime.sendMessage({ type, ...data });
  if (response?.error === 'Unknown action.') throw new Error('Chrome is running an older version of Better Tabs. Open chrome://extensions, click Reload on Better Tabs, then reopen the panel. Your saved tabs will stay.');
  if (!response?.ok) throw new Error(response?.error || 'Could not reach Better Tabs. Please reopen the panel.');
  return response.result;
};
function toast(message, error = false) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').classList.toggle('error-toast', error);
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => $('#toast').hidden = true, error ? 9000 : 5000);
}
function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function action(label, className, handler) {
  const button = element('button', className, label);
  button.type = 'button';
  button.addEventListener('click', async event => {
    try { await handler(event); } catch (error) { toast(error.message, true); }
  });
  return button;
}
function dateLabel(timestamp) {
  const days = Math.max(0, Math.floor((Date.now() - timestamp) / 86400000));
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : days < 30 ? `${days} days ago` : new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
const observer = new IntersectionObserver(entries => {
  for (const entry of entries) if (entry.isIntersecting) {
    observer.unobserve(entry.target);
    const target = entry.target;
    readIcon(target.dataset.url).then(blob => {
      if (!blob || !target.isConnected) return;
      const url = URL.createObjectURL(blob);
      objectUrls.add(url);
      const image = new Image(); image.alt = ''; image.src = url;
      image.onerror = () => { image.remove(); target.textContent = siteName(target.dataset.url).slice(0, 1).toUpperCase(); };
      target.replaceChildren(image);
    }).catch(() => {});
  }
}, { rootMargin: '200px' });
function render() {
  observer.disconnect();
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls.clear();
  const query = $('#search').value.trim().toLocaleLowerCase();
  const staleCount = groups.reduce((sum, group) => sum + group.tabs.filter(tab => isStale(tab, group)).length, 0);
  $('#stale-count').textContent = staleCount;
  $('#view-all').setAttribute('aria-pressed', String(view === 'all'));
  $('#view-stale').setAttribute('aria-pressed', String(view === 'stale'));
  $('#view-history').setAttribute('aria-pressed', String(view === 'history'));
  $('#stale-info').hidden = view !== 'stale';
  $('#history-section').hidden = view !== 'history';
  $('#collections-section').hidden = view === 'history';
  const source = view === 'history' ? [] : view === 'stale' ? groups.map(group => ({ ...group, tabs: group.tabs.filter(tab => isStale(tab, group)) })) : groups;
  const filtered = source.map(group => ({ ...group, tabs: [group.name, ...(group.aliases || [])].some(name => name.toLocaleLowerCase().includes(query)) ? group.tabs : group.tabs.filter(tab => `${tab.title} ${tab.url}`.toLocaleLowerCase().includes(query)) })).filter(group => group.tabs.length);
  const visibleLoose = view === 'history' ? looseTabs.filter(tab => `${tab.title} ${tab.url}`.toLocaleLowerCase().includes(query)) : [];
  listedStale = filtered.flatMap(group => group.tabs.filter(tab => isStale(tab, group)).map(tab => ({ groupId: group.id, tabId: tab.id })));
  $('#delete-stale').disabled = listedStale.length === 0;
  $('#delete-stale').textContent = listedStale.length ? `Delete ${listedStale.length} listed tabs` : 'No unused tabs to delete';
  const count = source.reduce((sum, group) => sum + group.tabs.length, 0);
  $('#count').textContent = query ? `${filtered.reduce((sum, group) => sum + group.tabs.length, 0)} matches` : `${count} tab${count === 1 ? '' : 's'} · ${source.filter(group => group.tabs.length).length} groups`;
  $('#loose-count').textContent = `${visibleLoose.length} tab${visibleLoose.length === 1 ? '' : 's'} · newest first`;
  $('#loose-tabs').replaceChildren();
  $('#loose-tabs').hidden = visibleLoose.length === 0;
  for (const tab of visibleLoose.slice(0, looseLimit)) {
    const row = element('div', 'tab-row loose-row');
    const link = action('', 'tab-link', async () => { await rpc('openLooseTab', { id: tab.id, windowId }); await refresh(); });
    link.id = `tab-link-${tab.id}`;
    link.title = `${tab.title}\n${tab.url}\nSaved ${new Date(tab.savedAt).toLocaleString()} · Middle-click to remove`;
    const favicon = element('span', 'favicon', siteName(tab.url).slice(0, 1).toUpperCase());
    favicon.dataset.url = tab.url; favicon.setAttribute('aria-hidden', 'true');
    const info = element('span', 'tab-info');
    info.append(element('span', 'tab-title', tab.title), element('span', 'tab-url', tab.url.replace(/^https?:\/\//, '').replace(/^www\./, '')));
    link.append(favicon, info);
    const saved = element('time', 'loose-date', `Saved ${new Date(tab.savedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`);
    saved.dateTime = new Date(tab.savedAt).toISOString(); saved.title = new Date(tab.savedAt).toLocaleString();
    info.append(saved);
    row.addEventListener('mousedown', event => { if (event.button === 1) event.preventDefault(); });
    row.addEventListener('auxclick', async event => {
      if (event.button !== 1) return;
      event.preventDefault();
      try { await rpc('removeLooseTab', { id: tab.id }); await refresh(); } catch (error) { toast(error.message, true); }
    });
    const remove = action('×', 'icon-button tab-remove', async () => {
      if (!await confirmAction('Remove this saved tab?', tab.title, 'Remove')) return;
      await rpc('removeLooseTab', { id: tab.id }); await refresh();
    });
    remove.setAttribute('aria-label', `Remove ${tab.title}`);
    row.append(link);
    if (groups.length) {
      const move = action('Move', 'text-button history-move', () => {
        movingId = tab.id;
        $('#move-target').replaceChildren();
        for (const group of groups) {
          const option = document.createElement('option'); option.value = group.id; option.textContent = group.name;
          $('#move-target').append(option);
        }
        $('#move-dialog').showModal(); $('#move-target').focus();
      });
      move.setAttribute('aria-label', `Move ${tab.title} to a collection`);
      row.append(move);
    }
    row.append(remove); $('#loose-tabs').append(row); observer.observe(favicon);
  }
  if (visibleLoose.length > looseLimit) $('#loose-tabs').append(action('Show more tabs', 'text-button loose-more', () => { looseLimit += 60; render(); }));
  $('#groups').replaceChildren();
  for (const group of filtered.slice(0, pageLimit)) {
    const card = element('section', 'group');
    card.id = `group-${group.id}`;
    card.addEventListener('dragover', event => {
      if (!dragged || (dragged.kind === 'group' && dragged.groupId === group.id)) return;
      event.preventDefault(); event.dataTransfer.dropEffect = 'move';
      clearDropHints();
      card.classList.add(dragged.kind === 'tab' ? 'drop-inside' : event.clientY < card.getBoundingClientRect().top + card.offsetHeight / 2 ? 'drop-before' : 'drop-after');
    });
    card.addEventListener('drop', async event => {
      if (!dragged) return;
      event.preventDefault();
      const item = dragged;
      const after = card.classList.contains('drop-after');
      stopDrag();
      try {
        if (item.kind === 'group') await finishMove('reorderGroup', { sourceGroupId: item.groupId, targetGroupId: group.id, after }, `toggle-${item.groupId}`);
        else if (item.kind === 'loose') await finishMove('moveLooseTab', { id: item.id, targetGroupId: group.id }, `tab-link-${item.id}`, group.id);
        else await finishMove('moveTab', { sourceGroupId: item.groupId, tabId: item.tabId, targetGroupId: group.id }, `tab-link-${item.tabId}`, group.id);
      } catch (error) { toast(error.message, true); }
    });
    const heading = element('div', 'group-heading');
    const isCollapsed = !query && collapsed.has(group.id);
    const toggle = action('', 'group-toggle', () => {
      collapsed.has(group.id) ? collapsed.delete(group.id) : collapsed.add(group.id);
      render();
      document.getElementById(`toggle-${group.id}`)?.focus();
    });
    toggle.id = `toggle-${group.id}`;
    toggle.setAttribute('aria-expanded', String(!isCollapsed));
    toggle.setAttribute('aria-controls', `tabs-${group.id}`);
    toggle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
    toggle.append(element('span', 'group-name', group.name));
    toggle.title = `${group.name}${group.aliases?.length ? `\nAlso from: ${group.aliases.join(', ')}` : ''}\nDrag to move · Alt+↑/↓`;
    toggle.draggable = true;
    toggle.addEventListener('dragstart', event => startDrag(event, { kind: 'group', groupId: group.id, name: group.name }, card));
    keyboardMove(toggle, down => moveGroupByKey(group.id, down));
    const date = element('span', 'group-date', dateLabel(group.createdAt));
    date.title = new Date(group.createdAt).toLocaleString();
    const menu = element('div', 'group-menu'); menu.hidden = true;
    const more = action('⋮', 'icon-button', () => { menu.hidden = !menu.hidden; more.setAttribute('aria-expanded', String(!menu.hidden)); });
    more.setAttribute('aria-label', `Options for ${group.name}`); more.setAttribute('aria-expanded', 'false');
    menu.append(action('Rename', '', () => { editingId = group.id; $('#edit-name').value = group.name; $('#edit-dialog').showModal(); $('#edit-name').select(); }));
    menu.append(action('Delete collection', '', async () => {
      if (!await confirmAction('Delete this collection?', `“${group.name}” will be removed from your saved tabs. Open tabs won't be affected.`, 'Delete')) return;
      await rpc('delete', { id: group.id }); await refresh(); toast('Collection deleted.');
    }));
    heading.append(toggle, date, more); card.append(heading, menu);
    if (group.aliases?.length) card.append(element('div', 'group-aliases', `Also from: ${group.aliases.join(', ')}`));
    const list = element('div', 'tab-list'); list.id = `tabs-${group.id}`; list.hidden = isCollapsed;
    // Large groups render in chunks to keep the panel responsive.
    let shown = 0;
    const appendRows = () => {
      for (const tab of group.tabs.slice(shown, shown + 60)) {
        const row = element('div', 'tab-row');
        row.draggable = true;
        row.addEventListener('dragstart', event => startDrag(event, { kind: 'tab', groupId: group.id, tabId: tab.id, url: tab.url }, row));
        row.addEventListener('dragend', stopDrag);
        row.addEventListener('dragover', event => {
          if (!['tab', 'loose'].includes(dragged?.kind) || (dragged.groupId === group.id && dragged.tabId === tab.id)) return;
          event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move';
          clearDropHints();
          row.classList.add(event.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2 ? 'drop-before' : 'drop-after');
        });
        row.addEventListener('drop', async event => {
          if (!['tab', 'loose'].includes(dragged?.kind)) return;
          event.preventDefault(); event.stopPropagation();
          const item = dragged, after = row.classList.contains('drop-after');
          stopDrag();
          try { await finishMove(item.kind === 'loose' ? 'moveLooseTab' : 'moveTab', item.kind === 'loose' ? { id: item.id, targetGroupId: group.id, targetTabId: tab.id, after } : { sourceGroupId: item.groupId, tabId: item.tabId, targetGroupId: group.id, targetTabId: tab.id, after }, `tab-link-${item.tabId || item.id}`, group.id); }
          catch (error) { toast(error.message, true); }
        });
        const link = action('', 'tab-link', () => openSaved(group.id, [tab.id], true));
        link.id = `tab-link-${tab.id}`;
        link.title = `${tab.title}\n${tab.url}\nDrag to move · Alt+↑/↓ · Middle-click to remove`;
        keyboardMove(link, down => moveTabByKey(group.id, tab.id, down));
        row.addEventListener('mousedown', event => { if (event.button === 1) event.preventDefault(); });
        row.addEventListener('auxclick', async event => {
          if (event.button !== 1) return;
          event.preventDefault();
          try { await rpc('removeTab', { groupId: group.id, tabId: tab.id }); await refresh(); }
          catch (error) { toast(error.message, true); }
        });
        const favicon = element('span', 'favicon', siteName(tab.url).slice(0, 1).toUpperCase());
        favicon.dataset.url = tab.url; favicon.setAttribute('aria-hidden', 'true');
        const info = element('span', 'tab-info');
        info.append(element('span', 'tab-title', tab.title), element('span', 'tab-url', tab.url.replace(/^https?:\/\//, '').replace(/^www\./, '')));
        link.append(favicon, info);
        const remove = action('×', 'icon-button tab-remove', async () => {
          if (!await confirmAction('Remove this saved tab?', tab.title, 'Remove')) return;
          await rpc('removeTab', { groupId: group.id, tabId: tab.id }); await refresh();
        });
        remove.setAttribute('aria-label', `Remove ${tab.title}`);
        row.append(link, remove); list.append(row); observer.observe(favicon);
      }
      shown += 60;
      if (shown < group.tabs.length) {
        const moreRows = action('Show more tabs', 'text-button', () => { moreRows.remove(); appendRows(); });
        list.append(moreRows);
      }
    };
    if (!isCollapsed) appendRows();
    const bottom = element('div', 'group-bottom'); bottom.hidden = isCollapsed;
    bottom.append(element('span', '', `${group.tabs.length} saved tab${group.tabs.length === 1 ? '' : 's'}`), action('Open all ↗', 'text-button', async () => {
      await openSaved(group.id, group.tabs.map(tab => tab.id), false);
    }));
    card.append(list, bottom); $('#groups').append(card);
  }
  $('#load-more').hidden = filtered.length <= pageLimit;
  $('#empty').hidden = view === 'history' ? visibleLoose.length > 0 : filtered.length > 0;
  $('#empty').replaceChildren(element('span', 'empty-art', query ? '⌕' : '▤'), element('h3', '', query ? 'Nothing here just yet.' : view === 'history' ? 'Your History is empty.' : view === 'stale' ? 'Nothing gathering dust.' : 'A place for your open tabs.'), element('p', '', query ? 'Try a different title, website or collection name.' : view === 'history' ? 'Right-click a browser tab and choose Save tab to Better Tabs to keep it here.' : view === 'stale' ? 'Saved tabs you haven’t opened in over 7 days will appear here for review.' : 'Import your tabs into tidy collections. Close the clutter, and pick up where you left off.'));
}
async function openSaved(groupId, tabIds, active) {
  const result = await rpc('openTabs', { groupId, tabIds, windowId, active });
  await refresh();
  if (!active || result.failed) toast(`Opened ${result.opened} tabs.${result.failed ? ` ${result.failed} could not be opened.` : ''}`, Boolean(result.failed));
}
for (const name of ['all', 'stale', 'history']) $(`#view-${name}`).onclick = () => { view = name; pageLimit = 40; looseLimit = 60; render(); };
$('#delete-stale').onclick = async () => {
  const tabs = [...listedStale];
  if (!tabs.length || !await confirmAction(`Delete ${tabs.length} unused saved tabs?`, 'Only the unused tabs in this filtered view will be removed. Open browser tabs stay open.', 'Delete tabs')) return;
  try {
    const result = await rpc('deleteStale', { tabs }); await refresh(); toast(`Deleted ${result.removed} unused saved tabs.`);
  } catch (error) { toast(error.message, true); }
};
// Recheck age when returning to a panel that has been left open overnight.
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh().catch(error => toast(error.message, true)); });
setInterval(() => {
  if (!document.hidden && Number($('#stale-count').textContent) !== groups.reduce((sum, group) => sum + group.tabs.filter(tab => isStale(tab, group)).length, 0)) render();
}, 60000);
let refreshVersion = 0;
async function refresh() {
  const version = ++refreshVersion;
  const focusedMoveTarget = document.activeElement?.matches?.('.group-toggle,.tab-link') ? document.activeElement.id : null;
  const [data, loose] = await Promise.all([readAll(), readLooseTabs()]);
  if (version !== refreshVersion) return;
  groups = data; looseTabs = loose; render();
  $('#clear-library-button').disabled = groups.length === 0 && looseTabs.length === 0;
  if (focusedMoveTarget) document.getElementById(focusedMoveTarget)?.focus();
  navigator.storage.estimate().then(({ usage = 0 }) => { $('#disk-size').textContent = usage < 1048576 ? `${Math.max(1, Math.round(usage / 1024))} KB` : `${(usage / 1048576).toFixed(1)} MB`; }).catch(() => {});
}
function options() {
  return { windowId, scope: $('#scope').value, grouping: $('#grouping').value, name: $('#collection-name').value, targetGroupId: $('#existing-group').value, includePinned: $('#include-pinned').checked, closeTabs: $('input[name=after]:checked').value === 'close' };
}
let previewVersion = 0;
async function preview() {
  const version = ++previewVersion;
  try {
    const { count, newCount, mergedCount = 0, emptyDuplicates = 0 } = await rpc('preview', { options: options() });
    if (version !== previewVersion) return;
    const willClose = $('input[name=after]:checked').value === 'close';
    $('#save-button').textContent = !count && emptyDuplicates ? `Remove ${emptyDuplicates} extra empty tab${emptyDuplicates === 1 ? '' : 's'}`
      : !count ? 'No tabs to import'
      : !newCount && mergedCount ? `Join ${mergedCount + 1} collections${willClose ? ` · close ${count} tabs` : ''}`
      : !newCount && willClose ? `Close ${count} already saved tab${count === 1 ? '' : 's'}`
      : !newCount ? 'All tabs already saved'
      : `${$('#grouping').value === 'existing' ? 'Add' : 'Import'} ${newCount} new tab${newCount === 1 ? '' : 's'}${count > newCount ? ` · ${count - newCount} already saved` : ''}`;
    $('#save-button').disabled = (count === 0 && emptyDuplicates === 0) || (newCount === 0 && mergedCount === 0 && !willClose);
    $('#import-error').hidden = true;
  } catch (error) { $('#import-error').textContent = error.message; $('#import-error').hidden = false; $('#save-button').disabled = true; $('#save-button').textContent = 'Unable to import'; }
}
function confirmAction(title, description, label) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title; $('#confirm-description').textContent = description; $('#confirm-ok').textContent = label;
  return new Promise(resolve => {
    dialog.returnValue = '';
    $('#confirm-ok').onclick = () => dialog.close('yes');
    $('#confirm-cancel').onclick = () => dialog.close('no');
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true });
    dialog.showModal(); $('#confirm-cancel').focus();
  });
}
$('#import-button').onclick = async () => {
  try { await refresh(); } catch (error) { toast(error.message, true); return; }
  $('#import-error').hidden = true;
  const selected = $('#existing-group').value;
  $('#existing-group').replaceChildren();
  for (const group of groups) {
    const option = document.createElement('option'); option.value = group.id; option.textContent = `${group.name} (${group.tabs.length} tabs)`;
    $('#existing-group').append(option);
  }
  if (groups.some(group => group.id === selected)) $('#existing-group').value = selected;
  $('#grouping option[value=existing]').disabled = groups.length === 0;
  if (!groups.length && $('#grouping').value === 'existing') $('#grouping').value = 'auto';
  updateGrouping();
  $('#import-dialog').showModal(); await preview();
};
const quickImportOptions = () => ({ windowId, scope: 'all', grouping: 'auto', name: '', targetGroupId: '', includePinned: false, closeTabs: true });
async function showImportResult(result, selected) {
  view = 'all'; $('#search').value = ''; pageLimit = 40;
  for (const id of result.groupIds || []) collapsed.delete(id);
  await refresh();
  document.getElementById(`group-${result.groupIds?.[0]}`)?.scrollIntoView({ block: 'nearest' });
  toast(`${!result.saved && !result.closed && !result.merged && result.cleaned ? 'Kept one empty new tab per window.' : result.saved ? selected.grouping === 'existing' ? `Added ${result.saved} new tabs to your collection.` : `Saved ${result.saved} new tabs.` : 'All imported links were already saved; no duplicates added.'}${result.merged ? ` Joined ${result.merged + 1} collections.` : ''}${selected.closeTabs && result.closed ? ` Closed ${result.closed} tabs.` : ''}${result.cleaned ? ` Removed ${result.cleaned} extra empty tab${result.cleaned === 1 ? '' : 's'}.` : ''}${selected.closeTabs && result.skipped ? ` ${result.skipped} tabs changed or couldn't be closed.` : ''}`);
}
$('#quick-import-button').onclick = async () => {
  const button = $('#quick-import-button');
  button.disabled = true; button.setAttribute('aria-busy', 'true');
  try {
    const selected = quickImportOptions();
    const result = await rpc('import', { options: selected });
    await showImportResult(result, selected);
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; button.removeAttribute('aria-busy'); }
};
$('#settings-button').onclick = () => $('#settings-dialog').showModal();
for (const button of document.querySelectorAll('.close-dialog')) button.onclick = () => button.closest('dialog').close();
$('#scope').onchange = preview;
$('#include-pinned').onchange = preview;
for (const radio of document.querySelectorAll('input[name=after]')) radio.onchange = preview;
function updateGrouping() {
  $('#name-field').hidden = $('#grouping').value !== 'collection';
  $('#existing-field').hidden = $('#grouping').value !== 'existing';
}
$('#grouping').onchange = () => { updateGrouping(); preview(); };
$('#import-form').onsubmit = async event => {
  event.preventDefault();
  const controls = [...$('#import-form').elements];
  const selected = options();
  controls.forEach(control => control.disabled = true);
  $('#save-button').setAttribute('aria-busy', 'true');
  $('#save-button').textContent = 'Saving to your disk…'; $('#import-error').hidden = true;
  previewVersion++;
  try {
    const result = await rpc(selected.grouping === 'existing' ? 'importIntoCollection' : 'import', { options: selected });
    $('#import-dialog').close();
    await showImportResult(result, selected);
  } catch (error) { $('#import-error').textContent = error.message; $('#import-error').hidden = false; }
  finally { controls.forEach(control => control.disabled = false); $('#save-button').removeAttribute('aria-busy'); await preview(); }
};
$('#import-dialog').addEventListener('cancel', event => { if ($('#save-button').disabled && $('#save-button').textContent.includes('Saving')) event.preventDefault(); });
$('#edit-form').onsubmit = async event => {
  event.preventDefault();
  try { await rpc('rename', { id: editingId, name: $('#edit-name').value }); $('#edit-dialog').close(); await refresh(); }
  catch (error) { toast(error.message, true); }
};
$('#move-form').onsubmit = async event => {
  event.preventDefault();
  try {
    const id = movingId, targetGroupId = $('#move-target').value;
    await finishMove('moveLooseTab', { id, targetGroupId }, `tab-link-${id}`, targetGroupId);
    $('#move-dialog').close();
  } catch (error) { toast(error.message, true); }
};
$('#search').oninput = () => { pageLimit = 40; looseLimit = 60; render(); };
$('#load-more').onclick = () => { pageLimit += 40; render(); };
document.addEventListener('keydown', event => {
  if (event.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && !document.querySelector('dialog[open]')) { event.preventDefault(); $('#search').focus(); }
});
$('#export-button').onclick = async () => {
  try {
    const backup = { format: 'better-tabs', version: 1, exportedAt: new Date().toISOString(), groups: await readAll(), looseTabs: await readLooseTabs() };
    const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = `better-tabs-${new Date().toISOString().slice(0, 10)}.json`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000); toast('Backup download started.');
  } catch (error) { toast(error.message, true); }
};
$('#restore-button').onclick = () => $('#restore-file').click();
$('#clear-library-button').onclick = async () => {
  try {
    await refresh();
    const count = groups.reduce((sum, group) => sum + group.tabs.length, looseTabs.length);
    if (!count || !await confirmAction(`Clear all ${count} saved tabs?`, 'Every saved collection and favicon will be removed. Open browser tabs stay open. Export a backup first if you may need these links later.', 'Clear library')) return;
    const button = $('#clear-library-button');
    button.disabled = true; button.setAttribute('aria-busy', 'true');
    try {
      const result = await rpc('clearLibrary');
      $('#settings-dialog').close();
      view = 'all'; $('#search').value = ''; collapsed.clear(); pageLimit = 40;
      await refresh();
      toast(`Cleared ${result.removed} saved tab${result.removed === 1 ? '' : 's'}.`);
    } finally { button.removeAttribute('aria-busy'); button.disabled = groups.length === 0 && looseTabs.length === 0; }
  } catch (error) { toast(error.message, true); }
};
$('#restore-file').onchange = async event => {
  const file = event.target.files[0]; if (!file) return;
  try {
    if (file.size > 30 * 1024 * 1024) throw new Error('Choose a backup smaller than 30 MB.');
    const backup = JSON.parse(await file.text());
    const result = await rpc('restore', { backup });
    $('#settings-dialog').close(); await refresh(); toast(`Restored ${result.count} tabs. Existing collections were kept.`);
  } catch (error) { $('#settings-dialog').close(); toast(error.message, true); }
  finally { event.target.value = ''; }
};
$('#appearance-button').onclick = () => chrome.tabs.create({ url: 'chrome://settings/appearance' });
$('#shortcut-hint').onclick = () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
chrome.commands.getAll().then(commands => {
  const shortcut = commands.find(command => command.name === '_execute_action')?.shortcut;
  $('#shortcut-hint').textContent = shortcut || 'Set key';
}).catch(() => {});
function focusSearch() {
  if (!document.querySelector('dialog[open]')) $('#search').focus();
}
chrome.runtime.onMessage.addListener(message => {
  if (message.type === 'changed') refresh().catch(error => toast(error.message, true));
  if (message.type === 'focusSearch' && message.windowId === windowId) focusSearch();
});
try { windowId = (await chrome.windows.getCurrent()).id; focusSearch(); await refresh(); }
catch (error) { toast(error.message, true); $('#count').textContent = 'Unable to load'; }
