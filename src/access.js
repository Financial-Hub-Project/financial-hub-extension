// app.financial-hub.es is an optional permission: nothing of it is asked for, shown or run until the
// user, already on that site, gives it from the popup. Until then this extension cannot even see the
// address of its tabs. Once given, Chrome keeps it and the site gets the same content script as
// financial-hub.es, registered here because the manifest would ask for it at install time.

import { APP_ORIGIN } from './origins.js';

export const APP_ACCESS = { origins: [`${APP_ORIGIN}/*`] };
const SCRIPT = { id: 'financial-hub-app', matches: APP_ACCESS.origins, js: ['src/financial-hub.js'], runAt: 'document_start' };

export const hasAppAccess = () => chrome.permissions.contains(APP_ACCESS);

/** Whether a site can be reached now: only app.financial-hub.es can be missing its permission. */
export const canReach = async (origin) => origin !== APP_ORIGIN || (await hasAppAccess());

/** Leaves the content script registered only while the permission lasts, and tells whether it does.
 * An update of the extension drops registered scripts, so this also runs then. */
export async function syncAppScript() {
  const [access, registered] = await Promise.all([
    hasAppAccess(),
    chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT.id] }),
  ]);
  if (access && !registered.length) await chrome.scripting.registerContentScripts([SCRIPT]);
  if (!access && registered.length) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT.id] });
  return access;
}

/** Starts the content script in the tabs of that site already open, which loaded without it, and
 * has it tell the page it is here. */
export async function startInOpenTabs() {
  const tabs = await chrome.tabs.query({ url: APP_ACCESS.origins });
  const hello = (tab) => chrome.tabs.sendMessage(tab.id, { type: 'fh-hello' }).then(() => true, () => false);
  await Promise.all(
    tabs.map(async (tab) => {
      if (await hello(tab)) return;
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: SCRIPT.js }).catch(() => {});
      await hello(tab);
    }),
  );
  return tabs;
}
