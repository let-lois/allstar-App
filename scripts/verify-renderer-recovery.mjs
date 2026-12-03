import { readFileSync } from 'node:fs'
import {
  CRASH_WINDOW_MS,
  MAX_AUTO_RESTARTS,
  onRendererDeath,
} from '../apps/mobile/src/lib/renderer-recovery.ts'

/**
 * The shell's answer to the webview's page process dying: a new webview, not a
 * reload of the dead one, and a native screen instead of a loop. See
 * apps/mobile/src/lib/renderer-recovery.ts for why Android needs this.
 */

const fails = []
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`)
  if (!cond) fails.push(msg)
}

const t0 = 1_000_000

let r = onRendererDeath([], t0)
ok(r.action === 'remount', 'a first death rebuilds the webview by itself')
ok(r.history.length === 1 && r.history[0] === t0, 'and is remembered')

r = onRendererDeath([t0], t0 + 10_000)
r = onRendererDeath(r.history, t0 + 20_000)
ok(r.action === 'remount', `up to ${MAX_AUTO_RESTARTS} deaths in a minute still rebuild`)

r = onRendererDeath(r.history, t0 + 30_000)
ok(r.action === 'ask', 'one more inside the window stops and asks, rather than flickering forever')

r = onRendererDeath([t0, t0 + 1, t0 + 2], t0 + CRASH_WINDOW_MS + 5)
ok(r.action === 'remount', 'deaths older than the window do not count')
ok(r.history.length === 1, 'and are dropped from the history')

r = onRendererDeath([t0 + 99_999_999], t0)
ok(r.action === 'remount' && r.history.length === 1, 'a timestamp from the future (clock change) is ignored')

// The route actually uses it, on both platforms, and replaces the webview rather than reloading it.
const route = readFileSync(new URL('../apps/mobile/src/app/index.tsx', import.meta.url), 'utf8')
ok(/onRenderProcessGone\s*[:,]/.test(route), 'the shell handles Android’s onRenderProcessGone itself')
ok(/onContentProcessDidTerminate\s*[:,]/.test(route), 'and iOS’s onContentProcessDidTerminate')
ok(/onRendererDeath\(/.test(route), 'through the rule above')
ok(/key=\{`?shell-?\$?\{?generation/.test(route) || /key=\{generation\}/.test(route), 'by giving the webview a new key, so a new one is created')
ok(!/onRenderProcessGone[^\n]*\.reload\(\)/.test(route), 'never by reloading the dead one')
// The handlers must come after nothing that could override them: they live in `dom`, which Expo spreads last.
const domStart = route.indexOf('dom={{')
const gone = route.indexOf('onRenderProcessGone')
ok(domStart > 0 && gone > domStart, 'inside the dom props, which Expo’s wrapper spreads over its own handlers')

if (fails.length) {
  console.log(`\n${fails.length} failed`)
  process.exit(1)
}
console.log('\n=== a killed page comes back on its own, and never loops ===')
