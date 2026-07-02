import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { type Graph } from './schema'
import { GRAPH_HTML } from './paths'

// Duplicated atomic write (tmp + rename); webway.json's own copy lives in build.ts. A 5-line helper this small
// is cheaper duplicated than pulled into a shared micro-module.
const writeAtomic = (p: string, data: string): void => {
  const tmp = p + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, p)
}

// statement-leading strip only, so a comment or string containing 'export ' survives verbatim (all graph-core exports are column-0)
export const stripModuleExports = (text: string): string => text.split('\n').map((l) => l.startsWith('export ') ? l.slice(7) : l).join('\n')

// Packages the self-contained offline viewer: inline graph-core (the shared traversal brain) + the graph data
// into the HTML template, then atomically write webway.html. A missing template is a no-op (not fatal).
export const writeViewerHtml = (graph: Graph, toolDir: string, outDir: string): void => {
  const templatePath = path.join(toolDir, 'viewer', 'viewer-template.html')
  if (!fs.existsSync(templatePath)) return

  const corePath = path.join(toolDir, 'src', 'graph-core.mjs')
  const core = fs.existsSync(corePath)
    ? stripModuleExports(fs.readFileSync(corePath, 'utf8')).split('</script').join('<\\/script')
    : ''
  // Neutralize EVERY `<` in the graph JSON to its `<` escape so no file path can break out of the data
  // island — the HTML parser closes `</script>` case-insensitively, so a lowercase-only escape let `</SCRIPT>`
  // (assemblable across a path separator from an untrusted repo) slip through. `<` never appears outside a JSON
  // string value, and `<` round-trips through JSON.parse back to `<`, so this is lossless and case-proof.
  const data = JSON.stringify(graph).split('<').join('\\u003c')

  const html = fs
    .readFileSync(templatePath, 'utf8')
    .replace('/*__GRAPH_CORE__*/', () => core)
    .replace('/*__GRAPH_DATA__*/', () => data)

  writeAtomic(path.join(outDir, GRAPH_HTML), html)
}
