#!/usr/bin/env node
/**
 * docs/AGENT_API.md → docs/AGENT_API.pdf, the copy we email to a customer.
 *
 * The Markdown is the source of truth and is what changes with the code; this
 * only prints it. Rebuild after editing the spec:
 *
 *   node scripts/agent-api-pdf.mjs
 *
 * Needs pandoc (Markdown → HTML) and Chromium via Playwright (HTML → PDF).
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { chromiumPath } from './lib/browser.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'docs/AGENT_API.md')
const out = join(root, 'docs/AGENT_API.pdf')

const body = execFileSync('pandoc', [src, '-f', 'gfm', '-t', 'html5'], { encoding: 'utf8' })
const version = /\*\*Version (\d+)\*\*/.exec(readFileSync(src, 'utf8'))?.[1] ?? '1'
const issued = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })

const css = `
  @page { size: Letter; margin: 0.75in 0.7in 0.8in; }
  * { box-sizing: border-box; }
  html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { font: 10.5pt/1.5 Carlito, Calibri, 'DejaVu Sans', sans-serif; color: #1f2430; margin: 0; }
  .cover { border-bottom: 3px solid #1d4ed8; padding-bottom: 14px; margin-bottom: 18px; }
  .cover .kicker { font-size: 9pt; letter-spacing: .08em; text-transform: uppercase; color: #1d4ed8; font-weight: 600; }
  .cover .meta { color: #5b6475; font-size: 9pt; margin-top: 4px; }
  h1 { font-size: 22pt; line-height: 1.2; margin: 4px 0 0; color: #0f172a; }
  h2 { font-size: 14pt; color: #0f172a; margin: 26px 0 8px; padding-top: 6px; border-top: 1px solid #e2e6ee; break-after: avoid; }
  h3 { font-size: 11.5pt; color: #0f172a; margin: 18px 0 6px; break-after: avoid; }
  p, ul, ol { margin: 6px 0; }
  li { margin: 2px 0; }
  a { color: #1d4ed8; text-decoration: none; }
  hr { display: none; }
  code { font: 8.6pt/1.45 'JetBrains Mono', 'DejaVu Sans Mono', monospace; background: #f1f4f9; padding: 1px 4px; border-radius: 3px; }
  pre { background: #f6f8fb; border: 1px solid #e2e6ee; border-left: 3px solid #1d4ed8; border-radius: 4px; padding: 9px 11px;
        white-space: pre-wrap; word-break: break-word; break-inside: avoid; margin: 8px 0; }
  code, pre { font-variant-ligatures: none; font-feature-settings: 'liga' 0, 'calt' 0; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 8px 0 10px; font-size: 9pt; break-inside: auto; }
  tr { break-inside: avoid; }
  th { text-align: left; background: #eef2f8; color: #0f172a; font-weight: 600; }
  th, td { border: 1px solid #dde3ec; padding: 5px 7px; vertical-align: top; }
  td code, th code { font-size: 8.2pt; word-break: normal; overflow-wrap: break-word; }
  strong { color: #0f172a; }
`

// The document's own H1 becomes the cover title, with the version and date under it.
// The cover carries the version, so the opening line need not repeat it.
const html = body.replace(/<strong>Version \d+<\/strong> ·\s*/, '').replace(
  /<h1[^>]*>(.*?)<\/h1>/,
  (_, title) =>
    `<div class="cover"><div class="kicker">Integration guide</div><h1>${title}</h1>` +
    `<div class="meta">Version ${version} · Issued ${issued}</div></div>`,
)

const dir = mkdtempSync(join(tmpdir(), 'agent-api-pdf-'))
try {
  const page = join(dir, 'page.html')
  writeFileSync(page, `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Agent API</title><style>${css}</style></head><body>${html}</body></html>`)
  const browser = await chromium.launch({ executablePath: chromiumPath() })
  try {
    const tab = await browser.newPage()
    await tab.goto(`file://${page}`, { waitUntil: 'load' })
    await tab.pdf({
      path: out,
      format: 'Letter',
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate:
        '<div style="width:100%;font:8px Carlito,sans-serif;color:#7a8394;padding:0 0.7in;display:flex;justify-content:space-between">' +
        `<span>AllStar Field App · Agent API v${version}</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
      margin: { top: '0.75in', bottom: '0.8in', left: '0.7in', right: '0.7in' },
    })
  } finally {
    await browser.close()
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log(`wrote ${out}`)
