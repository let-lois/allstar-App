/**
 * What the shell does when the webview's page process dies.
 *
 * The whole app is one webview, and its page runs in a separate process the
 * operating system may kill whenever it wants the memory back — Android does it
 * routinely to an app sitting in the background (Samsung phones especially), and
 * iOS does it to WKWebView's content process. The app itself stays alive; only
 * the page is gone.
 *
 * Expo's DOM wrapper answers that by calling `reload()` on the same webview. On
 * iOS that works. On Android it cannot: once `onRenderProcessGone` has fired,
 * that WebView instance is finished — Android's documentation says it must not be
 * used again and a new one has to be created — so `reload()` does nothing and the
 * screen stays blank. Reopening the app from the app switcher does not help,
 * because the app never closed. Only force-stopping it did, which no rep or
 * client knows to do: to them the app simply "stopped loading".
 *
 * So the shell replaces the webview outright — a new one, mounted fresh — on both
 * platforms, one path instead of two. Nothing is lost by it: everything the app
 * keeps, the session included, is already in IndexedDB before any screen confirms
 * it, and the new page reads it straight back.
 *
 * One guard: a page that dies again the moment it is rebuilt would otherwise be
 * rebuilt forever, a blank screen that flickers. After MAX_AUTO_RESTARTS deaths
 * inside CRASH_WINDOW_MS the shell stops and shows a plain native screen with a
 * button, so the person always has something to press and nothing loops.
 */

/** How far back a previous death still counts towards the limit. */
export const CRASH_WINDOW_MS = 60_000

/** Automatic rebuilds allowed inside that window before the shell asks instead. */
export const MAX_AUTO_RESTARTS = 3

export type RendererAction = 'remount' | 'ask'

/**
 * Given the times of earlier deaths and the time of this one, whether to rebuild
 * the webview by itself or stop and ask. Returns the history to keep, which holds
 * only deaths still inside the window.
 */
export function onRendererDeath(
  earlier: readonly number[],
  now: number,
): { action: RendererAction; history: number[] } {
  const history = [...earlier.filter((t) => now - t < CRASH_WINDOW_MS && t <= now), now]
  return { action: history.length > MAX_AUTO_RESTARTS ? 'ask' : 'remount', history }
}
