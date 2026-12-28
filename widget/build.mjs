import { build, transform } from 'esbuild'
import { gzipSync } from 'node:zlib'
import { readFileSync } from 'node:fs'

const dev = process.argv.includes('--dev')
const kb = (n) => (n / 1024).toFixed(2)

// esbuild can't see inside the CSS template strings in styles.ts, so minify
// them at build time: evaluate the module and re-emit each string export as
// minified CSS (drops comments and whitespace, ~2.3 KB gzip).
const minifyStyles = {
  name: 'minify-styles',
  setup(b) {
    b.onLoad({ filter: /styles\.ts$/ }, async ({ path }) => {
      const { code } = await transform(readFileSync(path, 'utf8'), { loader: 'ts', format: 'esm' })
      const mod = await import('data:text/javascript,' + encodeURIComponent(code))
      let out = ''
      for (const [k, v] of Object.entries(mod)) {
        const css = (await transform(v, { loader: 'css', minify: true })).code.trim()
        out += `export const ${k} = ${JSON.stringify(css)}\n`
      }
      return { contents: out, loader: 'js' }
    })
  },
}

/** Build one IIFE bundle and enforce its gzip budget. */
async function bundle(entry, outfile, gzipBudgetKB, extra = {}) {
  await build({
    ...extra,
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    target: ['safari15', 'ios15'],
    outfile,
    minify: !dev,
    sourcemap: dev,
    legalComments: 'none',
    charset: 'utf8',
    plugins: dev ? [] : [minifyStyles],
  })

  const buf = readFileSync(outfile)
  const gz = gzipSync(buf, { level: 9 }).length
  console.log(`${outfile}  ${kb(buf.length)} KB raw  ·  ${kb(gz)} KB gzip`)
  if (gz > gzipBudgetKB * 1024) {
    console.error(`\n⚠  over budget: ${kb(gz)} KB gzip > ${gzipBudgetKB} KB`)
    process.exitCode = 1
  }
}

// The shipped widget, and the marketing-site demo bundle (real components,
// scripted fakes). The demo carries scene scripts + timeline so its budget is
// looser; it never ships to a customer's page.
// 32: transcript tool lines (2026-09-04); Docker's zlib measures ~0.2 KB heavier than local.
// 33: the typewriter mark inlined as the corner glyph (~0.8 KB, 2026-09-25).
// 34: Notes button + lazy loader + [[mention]] autocomplete (~1.2 KB, 2026-10-01).
// 35: iOS keyboard fixes (scroll snap-back, keep the latest message in view), 2026-10-01.
// 39: keep expanded command groups open while a turn streams (2026-11-25).
// 39.5: moving a site's one-tap approval with the dry run and opt-ins (spec 20, 2026-11-26).
// 41: the live page swap after a shipped change, stylesheet files too (spec 26, 2026-11-27).
// 39: the CSS strings are minified at build time (−2.3 KB, 2026-11-27).
// 39.1: a closing bar leaves another docked bar's page margin alone (agentbar.md rule 3, 2026-11-28).
// 39.25: yield the corner box to another bar's full-screen sheet; re-announce our dock on hello (agentbar.md rules 1 and 4, 2026-11-28).
// 39.4: the live swap also watches same-origin iframes and reloads just the changed frame (fb_fb04f2750583, 2026-11-28).
// 41.1: the corner typewriter at 3x (78x42, 64 colours) so it's crisp on phones (~1.4 KB, 2026-11-28).
// 41.2: a copy button on chat code blocks (~0.05 KB, 2026-11-28).
// 41.3: re-send messages a server restart cut off (~0.1 KB, 2026-11-28).
// 42.35: key cards to save or reveal a secret without the chat, and a Keys list in the menu (spec 37, ~1 KB, 2026-11-29).
// 42.5: icon buttons on the key cards (~0.15 KB, 2026-11-29).
// 42.65: Remove asks for a second tap; owner-only replace/remove messages on the key cards (~0.1 KB, 2026-11-30).
// 42.85: exact Lucide icon paths, matching anymcp's bar (~0.1 KB, 2026-11-30).
// 43.5: pinch/wheel/double-tap zoom in the photo viewer (~0.6 KB, 2026-11-30).
// 43.8: queued sends handed to the server at once, as anymcp (~0.15 KB, 2026-12-01).
// 44.1: no pull-to-refresh under the transcript + the per-browser mic hint (~0.17 KB, 2026-12-03).
// 44.4: browser dictation keeps listening through Chrome's silence cut-offs until the mic is tapped off (~0.12 KB, 2026-12-06).
// 45.4: Telegram's sandbox links (#ak_join) put it at 45.00 > 45.0 and every server deploy failed from aa71210 (2026-12-14);
//       plus each member's own bot in the menu (spec 42, ~0.05 KB, 2026-12-15). Demo 46.2 for the same.
// 45.8: swipe down closes the photo viewer (~0.11 KB, 2026-12-19). Demo 46.6.
// 45.9: a pasted sign-in link that expired says so (~0.01 KB, 2026-12-25).
// 46: a reconnect no longer repeats the last message and command (~0.1 KB, 2026-12-28).
// 46.4: the copy button survives a streaming reply's redraws, and says when it fails (~0.12 KB, 2026-12-28). Demo 47.
await bundle('src/index.ts', 'dist/widget.js', 46.4)
await bundle('src/demo/index.ts', 'dist/demo.js', 47)

// The notes editor (Milkdown Crepe), lazy-loaded by the widget only when Notes
// opens. Its CSS is bundled separately (resolving Crepe's @imports) and inlined
// as a string the bundle injects into <head>.
const css = await build({
  entryPoints: ['src/notes/style.css'],
  bundle: true,
  minify: !dev,
  write: false,
  outdir: 'dist',
  loader: { '.svg': 'dataurl', '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
})
await bundle('src/notes/index.ts', 'dist/notes.js', 260, {
  define: { __AKN_CSS__: JSON.stringify(css.outputFiles[0].text) },
})
