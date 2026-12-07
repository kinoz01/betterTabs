# Better Tabs

A small, local-only Chrome extension that puts your open tabs into searchable collections in Chrome's side panel. Save the links, close the tabs, and reopen just what you need.

## Install in Chrome

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `betterTabs` folder (the folder containing `manifest.json`). No build or npm install is needed to use the extension.
4. Open Chrome's extensions menu (puzzle icon) and pin **Better Tabs**.
5. Click the Better Tabs icon to open the panel; click it again to hide it.
   Press **Alt+C** to toggle it from the keyboard. Search is focused when the panel opens.
6. For a panel on the **right**, open `chrome://settings/appearance` and set the side panel position to **Right**. Chrome controls this position; extensions cannot force it.

You can also unzip `dist/better-tabs.zip` into a permanent folder and load that folder. Keep the extension folder in place after installing it. This is a local unpacked extension, not a Chrome Web Store listing.

Requires Chrome 116 or later on desktop.

## Updating an existing installation

After changing these files, open `chrome://extensions` and click **Reload** on Better Tabs, then close and reopen its panel. Your saved collections remain in place. If you see “Unknown action” or a message about an older version, the old background worker is still running; reload the extension, not just the panel.

## Use

- Click **Import tabs**. Choose the current window or all normal windows, whether to include pinned tabs (off by default), and whether to keep or close the imported tabs. **Close imported tabs** is selected by default.
- Click **+** for a quick import with no dialog: import from all windows, group automatically, skip pinned tabs, and close imported tabs after saving. These defaults are fixed even if you changed options in the full import dialog.
- Right-click a Chrome tab and choose **Save tab to Better Tabs** to save just that tab without closing it. Individual saves appear in the separate **History** view, newest first, with their saved time. You can search, reopen, middle-click to remove, or use **Move** to place one in a collection. A URL already saved anywhere is skipped. **Saved** shows your collections; **Unused** reviews collection tabs older than seven days.
- **Chrome groups + websites** preserves existing Chrome tab group names. Tabs outside Chrome groups are organized by website. On later imports, URLs already saved anywhere are skipped. A new tab joins a saved collection when its import group shares an exact URL with that collection. If there is no exact match, tabs from one website join a saved collection whose tabs are from that same website. Saved collections that already contain the same exact URL are joined when that URL is imported again. The other collection name is shown as **Also from**. It does not infer research topics or read browsing history.
- **Add to existing collection** lets you choose a saved collection to join. Its name and existing tabs are kept; URLs already saved in any collection are skipped. New links appear first. Before you manually reorder collections, the updated collection moves to the top. After saving, search and the unused-only filter are cleared so the imported tabs are visible. If every link is already saved, a message explains that no duplicates were added.
- **One named collection** puts this import into one collection with a name you choose.
- Duplicate URLs are saved once across the library on new imports. If older collections contain the same URL, importing it again joins those collections and removes duplicate copies. Collections that only happen to contain different pages from the same website are kept separate. If all open tabs are already saved, you can still choose **Close imported tabs** to clear them without adding copies.
- Click a saved tab to open it. The saved copy stays in the collection.
- Search titles, URLs, and collection names. Search is focused when the panel opens; press `/` to return to it later.
- The small shortcut badge under the title shows Chrome's current panel shortcut. Click it to change the binding in Chrome.
- Click a collection heading to collapse it. Use its `⋮` menu to rename or delete it.
- Drag a saved tab row to another position or collection. Drag a collection by holding its heading. Keep the pointer near the top or bottom of the panel to scroll while dragging, then release on a distant target. Drop a tab on a collapsed collection to add it at the end. The order is saved on disk and survives a browser restart. For keyboard use, focus a tab or collection heading and press **Alt+↑/↓** to move it.
- **Open all** opens a collection's links immediately, without confirmation.
- Middle-click (press the mouse wheel) on a saved tab to remove it immediately from the library. This does not close any matching live browser tab.
- **Unused** lists saved tabs last opened from Better Tabs more than seven days ago. Never-opened tabs count from their save date. Existing records without opening history count from their original collection date. Opening a URL from Better Tabs resets its age across saved copies; visits made outside the extension are not tracked. Delete individual entries or use **Delete listed tabs** to remove all matching entries after confirmation. Search also filters this view.
- The settings button provides JSON backup export/restore, a link to Chrome's appearance settings, and **Clear all saved tabs**. Backups include collections and uncollected tabs. Clear removes both and their cached favicons after confirmation; it does not close open browser tabs. Restore adds saved links without replacing existing ones. Favicons are local to this installation and are not included in backups.

## What gets saved

URLs, page titles, group names, timestamps, pinned-tab metadata, and small favicon images. The extension uses **IndexedDB on disk inside your Chrome profile**, with `unlimitedStorage` to protect its library from ordinary storage eviction. It does not save website documents, cookies, logins, unsaved forms, scroll positions, or running page sessions.

Only metadata is loaded when showing the library; favicons are loaded as they come into view. Large collections and long collection lists render in batches. The background service worker is event-driven and can sleep when idle. Closing imported tabs is what frees their page memory; keeping them open continues to use normal tab memory.

Data is committed before tabs are closed. If writing fails, no tabs are closed. If a tab navigates during an import, it stays open because its new page was not saved. When you choose to close imported tabs, the extension leaves one empty Chrome new tab per window and removes extra empty new tabs. It never removes pinned new tabs this way. New-tab pages, private tabs, and unsupported URLs are skipped when saving. Cached favicons are copied from Chrome locally; missing ones use a letter placeholder.

Your saved library survives normal browser and computer restarts. Removing the extension, deleting its Chrome profile, or clearing its extension storage removes the library. Export a backup if you need a separate disk copy. Backups contain browsing URLs and titles, so keep them somewhere private.

## Permissions and privacy

- `tabs`: read the URL/title of open tabs and close the tabs you choose to import.
- `contextMenus`: add **Save tab to Better Tabs** to Chrome's tab right-click menu.
- `tabGroups`: preserve existing Chrome group names.
- `sidePanel`: display the persistent panel and enable the toolbar toggle.
- `favicon`: read Chrome's local favicon cache.
- `unlimitedStorage`: keep the library in local IndexedDB without the ordinary storage quota/eviction policy.

No account, server, analytics, cloud synchronization, remote scripts, content scripts, or website host permissions. Favicons are not requested from third-party favicon services.

## Development and verification

Runtime is plain HTML, CSS, and JavaScript; no runtime dependencies or build step.

```sh
npm ci
npm test
npx playwright install chromium
npm run test:browser
```

Unit tests cover grouping, URL validation, backups, atomic storage, icon cleanup, keeping/closing tabs, navigation during saving, and storage failures. Browser tests load the real extension in an isolated Chromium profile and exercise import, search, rename, reopen, local favicon display, backup/restore/delete, narrow layout, and persistence after restarting the browser. They do not touch your personal Chrome profile. Screenshots and a test backup are written to `test-results/`.

The toolbar toggle uses Chrome's native `sidePanel.setPanelBehavior({ openPanelOnActionClick: true })`. Alt+C uses a Chrome extension command and can be changed at `chrome://extensions/shortcuts`. The automated tests verify that Chrome registers Alt+C and that the panel focuses search; toolbar clicks, shortcut activation, and right-side positioning are managed by Chrome's UI.

References: [Chrome side panel API](https://developer.chrome.com/docs/extensions/reference/api/sidePanel), [Chrome commands API](https://developer.chrome.com/docs/extensions/reference/api/commands), [Chrome's local favicon API](https://developer.chrome.com/docs/extensions/how-to/ui/favicons).
