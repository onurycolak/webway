import * as ts from 'typescript'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { buildManifest, isIgnoredSource } from './manifest'
import { computeContinuityKey, computeContinuityParts } from './continuity'
import { computeCycles } from './scc'
import { writeViewerHtml } from './inline-viewer'
import { resolveRoot } from './root'
import { TOOL_DIR } from './runner'
import { buildOutDir, GRAPH_JSON, WEBWAY_DIRNAME } from './paths'
import { SCHEMA_VERSION, type NodeKind, type EdgeKind, type Confidence, type GNode, type GEdge, type Graph } from './schema'

const ROOT = resolveRoot(process.argv[2])
const configPath = path.join(ROOT, 'tsconfig.json')
if (!fs.existsSync(configPath)) {
  throw new Error('tsconfig.json not found at ' + configPath + ' - pass the project root as the first argument')
}

// TOOL_DIR (from runner: the package root, resolved from src/ under tsx or dist/ from a bundle) is where the
// tool's own assets live (viewer/ template, src/ graph-core + extractor files for the continuity key). OUT_DIR
// (where webway.json/.html are WRITTEN, WEBWAY_OUT-overridable for temp-dir test builds) is owned by paths.ts.
const OUT_DIR = buildOutDir(ROOT)

const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, ROOT)
if (!parsed.options.baseUrl) parsed.options.baseUrl = ROOT

const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
const checker = program.getTypeChecker()

const rel = (abs: string): string => path.relative(ROOT, abs).split(path.sep).join('/')

const isOursPath = (abs: string): boolean => {
  const p = abs.split(path.sep).join('/')
  if (!p.startsWith(ROOT.split(path.sep).join('/'))) return false
  return !isIgnoredSource(p)
}

const isOurs = (sf: ts.SourceFile): boolean => !sf.isDeclarationFile && isOursPath(sf.fileName)

const isTestPath = (relPath: string): boolean => {
  if (relPath.startsWith('tests/')) return true
  if (relPath.includes('.test.')) return true
  if (relPath.includes('.spec.')) return true

  return false
}

const dirOf = (relPath: string): string => {
  const i = relPath.lastIndexOf('/')

  return i === -1 ? '.' : relPath.slice(0, i)
}

const moduleOf = (relPath: string): string => {
  const seg = relPath.split('/')

  return seg.length > 1 ? seg[0]! : '(root)'
}

const lineOf = (sf: ts.SourceFile, node: ts.Node): number =>
  sf.getLineAndCharacterOfPosition(node.getStart()).line + 1

const hasExport = (node: ts.Node): boolean => {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined

  return !!mods && mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
}

const nodes = new Map<string, GNode>()
const edgeMap = new Map<string, GEdge>()
const edges: GEdge[] = []
const declToId = new Map<ts.Node, string>()

const fileTested = new Set<string>()
const symbolTested = new Set<string>()

const addEdge = (from: string, to: string, kind: EdgeKind, confidence: Confidence, flags?: { typeOnly?: boolean; reexport?: boolean }): void => {
  if (from === to) return

  const key = from + '|' + to + '|' + kind
  const existing = edgeMap.get(key)
  if (existing) {
    // A value contribution clears type-only (over-approximating runtime is the safe direction); any star marks the pair.
    if (!flags?.typeOnly) delete existing.typeOnly
    if (flags?.reexport) existing.reexport = true
    return
  }

  const edge: GEdge = { from, to, kind, confidence }
  if (flags?.typeOnly) edge.typeOnly = true
  if (flags?.reexport) edge.reexport = true
  edges.push(edge)
  edgeMap.set(key, edge)
}

const sources = program.getSourceFiles().filter(isOurs)

for (const sf of sources) {
  const relPath = rel(sf.fileName)
  const test = isTestPath(relPath)

  nodes.set(relPath, {
    id: relPath,
    kind: test ? 'test' : 'file',
    name: relPath.split('/').pop()!,
    file: relPath,
    dir: dirOf(relPath),
    module: moduleOf(relPath),
    line: 1,
    exported: true,
    isTest: test,
    tested: false,
    testedHow: 'none',
  })
}

const resolveSpecifier = (spec: string, fromFile: string): string | null => {
  const r = ts.resolveModuleName(spec, fromFile, parsed.options, ts.sys)
  const target = r.resolvedModule?.resolvedFileName

  return target && isOursPath(target) ? rel(target) : null
}

const recordSymbolNode = (decl: ts.Node, name: string, kind: NodeKind, sf: ts.SourceFile, exported: boolean): void => {
  const relPath = rel(sf.fileName)
  const id = relPath + '#' + name

  if (nodes.has(id)) return

  nodes.set(id, {
    id,
    kind,
    name,
    file: relPath,
    dir: dirOf(relPath),
    module: moduleOf(relPath),
    line: lineOf(sf, decl),
    endLine: sf.getLineAndCharacterOfPosition(decl.getEnd()).line + 1, // span end, for diff->symbol mapping
    exported,
    isTest: false,
    tested: false,
    testedHow: 'none',
  })
  declToId.set(decl, id)
}

// One owner of import-statement interpretation: emits the file-level imports edge AND, per named specifier, a
// file->symbol uses edge. Code files only (called in the non-test loop) — a test-file uses edge would share
// its pair with the tests edge and indexGraph's exact-wins would silently relabel symbol-tests exact.
const collectModuleEdges = (sf: ts.SourceFile, relPath: string): void => {
  ts.forEachChild(sf, (node) => {
    let spec: string | null = null
    let stmtTypeOnly = false
    let reexport = false
    let importNamed: readonly ts.ImportSpecifier[] | null = null
    let exportNamed: readonly ts.ExportSpecifier[] | null = null

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      spec = node.moduleSpecifier.text
      const bindings = node.importClause?.namedBindings
      importNamed = bindings && ts.isNamedImports(bindings) ? bindings.elements : null
      stmtTypeOnly = !!node.importClause?.isTypeOnly ||
        (!node.importClause?.name && importNamed !== null && importNamed.length > 0 && importNamed.every((el) => el.isTypeOnly))
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      spec = node.moduleSpecifier.text
      exportNamed = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : null
      stmtTypeOnly = node.isTypeOnly || (exportNamed !== null && exportNamed.length > 0 && exportNamed.every((el) => el.isTypeOnly))
      // export * from / export * as ns from republish the whole module — dead must see the chain; NAMED
      // re-exports do not set it, their per-symbol uses edges are the precise protection.
      reexport = !node.exportClause || ts.isNamespaceExport(node.exportClause)
    }

    if (!spec) return

    const target = resolveSpecifier(spec, sf.fileName)
    if (target && nodes.has(target)) addEdge(relPath, target, 'imports', 'exact', { typeOnly: stmtTypeOnly, reexport })

    // 'uses' is EXACT because its claim is only "references by name" (static ES binding) — the confidence
    // grades the claim, not the mechanism; the checker resolves through barrel aliases to the origin decl.
    if (importNamed) {
      for (const el of importNamed) {
        const r = resolveImportedSymbol(el.name)
        if (r) {
          const sid = r.file + '#' + r.name
          if (nodes.has(sid)) addEdge(relPath, sid, 'uses', 'exact', { typeOnly: stmtTypeOnly || !!el.isTypeOnly })
        }
      }
    } else if (exportNamed) {
      for (const el of exportNamed) {
        const ref = el.propertyName ?? el.name // TS5 allows string-literal export names — skip those
        if (!ts.isIdentifier(ref)) continue
        const r = resolveImportedSymbol(ref)
        if (r) {
          const sid = r.file + '#' + r.name
          if (nodes.has(sid)) addEdge(relPath, sid, 'uses', 'exact', { typeOnly: stmtTypeOnly || !!el.isTypeOnly })
        }
      }
    }
  })
}

const resolveImportedSymbol = (nameNode: ts.Identifier): { file: string; name: string } | null => {
  let sym = checker.getSymbolAtLocation(nameNode)
  if (!sym) return null

  if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)

  const decl = sym.declarations?.[0]
  if (!decl) return null

  const declFile = decl.getSourceFile()
  if (!isOursPath(declFile.fileName)) return null

  return { file: rel(declFile.fileName), name: sym.getName() }
}

const markFileTested = (relPath: string, target: string): void => {
  fileTested.add(target)
  if (nodes.has(target)) addEdge(relPath, target, 'tests', 'exact')
}

const markSymbolTested = (relPath: string, file: string, name: string): void => {
  fileTested.add(file)

  const sid = file + '#' + name
  if (nodes.has(sid)) {
    symbolTested.add(sid)
    addEdge(relPath, sid, 'tests', 'inferred')
  }
}

const collectTestRefs = (sf: ts.SourceFile, relPath: string): void => {
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const lit = resolveSpecifier(node.moduleSpecifier.text, sf.fileName)
      if (lit) markFileTested(relPath, lit)

      const clause = node.importClause
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : null

      if (named) {
        for (const el of named) {
          const r = resolveImportedSymbol(el.name)
          if (r) markSymbolTested(relPath, r.file, r.name)
        }
      }
    } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isViMock = ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === 'mock' || node.expression.name.text === 'doMock')

      if (isDynImport || isViMock) {
        const t = resolveSpecifier(node.arguments[0].text, sf.fileName)
        if (t) markFileTested(relPath, t)
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
}

const collectSymbols = (sf: ts.SourceFile): void => {
  ts.forEachChild(sf, (node) => {
    if (ts.isFunctionDeclaration(node)) {
      recordSymbolNode(node, node.name?.text ?? 'default', 'function', sf, hasExport(node))
    } else if (ts.isClassDeclaration(node)) {
      recordSymbolNode(node, node.name?.text ?? 'default', 'class', sf, hasExport(node))
    } else if (ts.isVariableStatement(node)) {
      const exported = hasExport(node)

      for (const d of node.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue

        const init = d.initializer
        const isFn = !!init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))

        if (isFn) recordSymbolNode(d, d.name.text, 'function', sf, exported)
        else if (exported) recordSymbolNode(d, d.name.text, 'const', sf, exported)
      }
    }
  })
}

// Two passes: uses edges resolve each specifier to file + '#' + name and check nodes.has(sid), so every
// symbol node must exist before any module edge is collected.
for (const sf of sources) {
  if (isTestPath(rel(sf.fileName))) continue
  collectSymbols(sf)
}

for (const sf of sources) {
  const relPath = rel(sf.fileName)
  if (isTestPath(relPath)) continue
  collectModuleEdges(sf, relPath)
}

for (const sf of sources) {
  const relPath = rel(sf.fileName)
  if (isTestPath(relPath)) collectTestRefs(sf, relPath)
}

for (const node of nodes.values()) {
  if (node.kind === 'file' || node.kind === 'test') {
    node.tested = fileTested.has(node.id)
    node.testedHow = node.tested ? 'file' : 'none'
  } else {
    if (symbolTested.has(node.id)) {
      node.tested = true
      node.testedHow = 'symbol'
    } else if (fileTested.has(node.file)) {
      node.tested = true
      node.testedHow = 'file'
    }
  }
}

// decl-keyed: the string id `file + '#' + name` collides an object-literal method with a same-file top-level
// symbol of the same name -> false calls edge; declToId can only return recorded declarations.
const calleeId = (expr: ts.CallExpression | ts.NewExpression): string | null => {
  let sym = checker.getSymbolAtLocation(expr.expression)
  if (!sym) return null

  if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)

  for (const d of sym.declarations ?? []) {
    const hit = declToId.get(d)
    if (hit) return hit
  }
  return null
}

const walkCalls = (node: ts.Node, ownerId: string | null): void => {
  const owner = declToId.get(node) ?? ownerId

  // `new X()` is as real a dependency as `x()`; without it an instantiated-only class looks dead.
  if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && owner) {
    const callee = calleeId(node)
    if (callee) addEdge(owner, callee, 'calls', 'inferred')
  }

  ts.forEachChild(node, (c) => walkCalls(c, owner))
}

for (const sf of sources) {
  if (isTestPath(rel(sf.fileName))) continue

  ts.forEachChild(sf, (n) => walkCalls(n, null))
}

// The optional hand-kept layers must never abort the build on a typo: a malformed file is reported by name
// and skipped (the graph doesn't depend on annotations/wires), rather than throwing a fileless SyntaxError.
const loadOptionalJson = (p: string, label: string): unknown => {
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch (e) {
    process.stderr.write('skipping malformed ' + label + ' (' + p + '): ' + (e instanceof Error ? e.message : String(e)) + '\n')
    return null
  }
}

// Hand-kept sidecars live in the analyzed repo (committable + PR-reviewable), not in the tool dir.
const annPath = path.join(ROOT, 'webway.annotations.json')
const orphanAnnotations: string[] = []
const ann = loadOptionalJson(annPath, 'webway.annotations.json') as Record<string, Record<string, unknown>> | null

if (ann) {
  for (const [id, data] of Object.entries(ann)) {
    const target = nodes.get(id)
    if (target) target.annotations = data
    else orphanAnnotations.push(id)
  }
}

// Hand-kept sidecar in the analyzed repo (committable + PR-reviewable), not in the tool dir.
const wiresPath = path.join(ROOT, 'webway.wires.json')
let wireCount = 0
const wiresSkipped: string[] = []
const wires = loadOptionalJson(wiresPath, 'webway.wires.json') as Array<{ from: string; to: string; note?: string }> | null

if (wires) {
  for (const w of wires) {
    if (nodes.has(w.from) && nodes.has(w.to)) {
      addEdge(w.from, w.to, 'wires', 'inferred')
      wireCount++
    } else {
      wiresSkipped.push(w.from + ' -> ' + w.to)
    }
  }
}

const adjacency: Graph['adjacency'] = {}
const ensure = (id: string) => (adjacency[id] ??= { dependsOn: [], dependedOnBy: [] })

for (const e of edges) {
  ensure(e.from).dependsOn.push(e.to)
  ensure(e.to).dependedOnBy.push(e.from)
}

for (const v of Object.values(adjacency)) {
  v.dependsOn = [...new Set(v.dependsOn)]
  v.dependedOnBy = [...new Set(v.dependedOnBy)]
}

const cycles = computeCycles(nodes.keys(), adjacency)

const nodeList = [...nodes.values()]
const fileRels = nodeList.filter((n) => n.kind === 'file' || n.kind === 'test').map((n) => n.id)
// Sidecars shape the graph, so the gate must see their drift (edit them -> the manifest LAGS until rebuild).
const sidecars = ['webway.annotations.json', 'webway.wires.json'].filter((f) => fs.existsSync(path.join(ROOT, f)))
// "untested" = exported functions with NO SYMBOL test (none + file-incidental), matching `query untested` and
// graph-core.untested(). The strict no-test-at-all tier is untested - weaklyTested. (Was `!n.tested` = the
// none tier only, which contradicted the headline + note — fixed.)
const untestedSource = nodeList.filter((n) => n.kind === 'function' && n.exported && n.testedHow !== 'symbol').length
const weaklyTestedSource = nodeList.filter((n) => n.kind === 'function' && n.exported && n.testedHow === 'file').length

const graph: Graph = {
  meta: {
    root: ROOT,
    tsVersion: ts.version,
    fileCount: nodeList.filter((n) => n.kind === 'file' || n.kind === 'test').length,
    symbolCount: nodeList.filter((n) => n.kind === 'function' || n.kind === 'class' || n.kind === 'const').length,
    nodeCount: nodeList.length,
    edgeCount: edges.length,
    edgeKinds: {
      imports: edges.filter((e) => e.kind === 'imports').length,
      uses: edges.filter((e) => e.kind === 'uses').length,
      calls: edges.filter((e) => e.kind === 'calls').length,
      tests: edges.filter((e) => e.kind === 'tests').length,
      wires: edges.filter((e) => e.kind === 'wires').length,
    },
    untestedExportedFunctions: untestedSource,
    weaklyTestedExportedFunctions: weaklyTestedSource,
    cycles,
    wiresLoaded: wireCount,
    wiresSkipped,
    orphanAnnotations,
    builtAt: new Date().toISOString(),
    schemaVersion: SCHEMA_VERSION,
    continuityKey: computeContinuityKey(ROOT, TOOL_DIR),
    continuityParts: computeContinuityParts(ROOT, TOOL_DIR),
    manifest: buildManifest(ROOT, [...fileRels, ...sidecars]),
    note: 'Structural graph from the TypeScript compiler. imports + uses + file-level test edges = exact; calls + symbol-precise test edges + wires = inferred. uses = a named import/re-export specifier resolved to its declaring symbol (file -> symbol). Edges may carry typeOnly (compile-time-only import: real breakage, no runtime impact) and reexport (star re-export republishes the target module). importance = distinct dependent CODE files (a file that both imports and calls one symbol counts once); tests excluded and surfaced separately. Symbol nodes carry line..endLine. "tested" = a test imports the file (file) or exercises the named symbol (symbol); NOT coverage. untestedExportedFunctions = no symbol test (none + file-incidental); weaklyTestedExportedFunctions = the file-incidental subset. meta.cycles = non-trivial dependency cycles. meta.manifest + continuityKey drive the freshness gate.',
  },
  nodes: nodeList,
  edges,
  adjacency,
}

fs.mkdirSync(OUT_DIR, { recursive: true })
const jsonPath = path.join(OUT_DIR, GRAPH_JSON)

const writeAtomic = (p: string, data: string): void => {
  const tmp = p + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, p)
}

writeAtomic(jsonPath, JSON.stringify(graph))

// Viewer packaging is isolated (src/inline-viewer.ts) and non-critical: a failure must not kill the json write.
try {
  writeViewerHtml(graph, TOOL_DIR, OUT_DIR)
} catch (e) {
  process.stderr.write('viewer HTML generation failed (json is still written): ' + (e instanceof Error ? e.message : String(e)) + '\n')
}

const m = graph.meta as Record<string, number>
process.stdout.write(
  [
    'webway built',
    '  files/tests : ' + m.fileCount,
    '  symbols     : ' + m.symbolCount,
    '  nodes       : ' + m.nodeCount,
    '  edges       : ' + m.edgeCount + ' (imports ' + (m.edgeKinds as unknown as Record<string, number>).imports + ', uses ' + (m.edgeKinds as unknown as Record<string, number>).uses + ', calls ' + (m.edgeKinds as unknown as Record<string, number>).calls + ', tests ' + (m.edgeKinds as unknown as Record<string, number>).tests + ', wires ' + (m.edgeKinds as unknown as Record<string, number>).wires + ')',
    '  untested fns: ' + m.untestedExportedFunctions + ' no symbol test (' + (m.untestedExportedFunctions - m.weaklyTestedExportedFunctions) + ' no test + ' + m.weaklyTestedExportedFunctions + ' file-incidental)',
    '  -> ' + jsonPath,
    '',
  ].join('\n'),
)

// Nudge (only for a real project build, never a WEBWAY_OUT test run) so generated artifacts don't get committed.
if (!process.env.WEBWAY_OUT) {
  const gi = path.join(ROOT, '.gitignore')
  if (fs.existsSync(gi)) {
    const lines = fs.readFileSync(gi, 'utf8').split('\n').map((l) => l.trim())
    if (!lines.includes(WEBWAY_DIRNAME + '/') && !lines.includes(WEBWAY_DIRNAME)) {
      process.stderr.write('hint: add ".webway/" to your .gitignore (webway init does this for you)\n')
    }
  }
}
