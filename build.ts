import * as ts from 'typescript'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { buildManifest, isIgnoredSource } from './manifest'
import { computeContinuityKey } from './continuity'
import { resolveRoot } from './root'
import { SCHEMA_VERSION, type NodeKind, type EdgeKind, type Confidence, type GNode, type GEdge, type Graph } from './schema'

const TOOL_DIR = __dirname
const ROOT = resolveRoot(process.argv[2])
const configPath = path.join(ROOT, 'tsconfig.json')
if (!fs.existsSync(configPath)) {
  throw new Error('tsconfig.json not found at ' + configPath + ' - pass the project root as the first argument')
}

// TOOL_DIR is where the tool's own source lives (template, graph-core, vendor, annotations, extractor files for
// the continuity key) — always read from here. OUT_DIR is where the generated webway.json/.html are WRITTEN;
// defaults to TOOL_DIR but overridable (WEBWAY_OUT) so a test build can target a temp dir without clobbering
// the real graph.
const OUT_DIR = process.env.WEBWAY_OUT ? path.resolve(process.env.WEBWAY_OUT) : TOOL_DIR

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
const edgeSet = new Set<string>()
const edges: GEdge[] = []
const declToId = new Map<ts.Node, string>()

const fileTested = new Set<string>()
const symbolTested = new Set<string>()

const addEdge = (from: string, to: string, kind: EdgeKind, confidence: Confidence): void => {
  if (from === to) return

  const key = from + '|' + to + '|' + kind
  if (edgeSet.has(key)) return

  edgeSet.add(key)
  edges.push({ from, to, kind, confidence })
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
    exported,
    isTest: false,
    tested: false,
    testedHow: 'none',
  })
  declToId.set(decl, id)
}

const collectImports = (sf: ts.SourceFile, relPath: string): void => {
  ts.forEachChild(sf, (node) => {
    let spec: string | null = null

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      spec = node.moduleSpecifier.text
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      spec = node.moduleSpecifier.text
    }

    if (!spec) return

    const target = resolveSpecifier(spec, sf.fileName)
    if (target && nodes.has(target)) addEdge(relPath, target, 'imports', 'exact')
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

for (const sf of sources) {
  const relPath = rel(sf.fileName)
  if (isTestPath(relPath)) continue

  collectImports(sf, relPath)
  collectSymbols(sf)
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

const calleeId = (callExpr: ts.CallExpression): string | null => {
  let sym = checker.getSymbolAtLocation(callExpr.expression)
  if (!sym) return null

  if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)

  const decl = sym.declarations?.[0]
  if (!decl) return null

  const declFile = decl.getSourceFile()
  if (!isOursPath(declFile.fileName)) return null

  const candidate = rel(declFile.fileName) + '#' + sym.getName()

  return nodes.has(candidate) ? candidate : null
}

const walkCalls = (node: ts.Node, ownerId: string | null): void => {
  const owner = declToId.get(node) ?? ownerId

  if (ts.isCallExpression(node) && owner) {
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

const annPath = path.join(TOOL_DIR, 'webway.annotations.json')
let orphanAnnotations: string[] = []
const ann = loadOptionalJson(annPath, 'webway.annotations.json') as Record<string, Record<string, unknown>> | null

if (ann) {
  for (const [id, data] of Object.entries(ann)) {
    const target = nodes.get(id)
    if (target) target.annotations = data
    else orphanAnnotations.push(id)
  }
}

const wiresPath = path.join(TOOL_DIR, 'webway.wires.json')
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

// Tarjan SCC over the dependsOn graph (iterative, O(V+E)) -> non-trivial cycles (size > 1). A typical codebase
// is ~99% a DAG; the few real cycles are design smells AND make blast/deps mutual among their members, so meta.cycles
// surfaces them and graph-core flags 'mutual'. NOT condensed into super-nodes: far too few nodes to be worth it.
const computeCycles = (): string[][] => {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  let idx = 0
  const sccs: string[][] = []

  for (const start of nodes.keys()) {
    if (index.has(start)) continue
    const work: Array<{ v: string; i: number }> = [{ v: start, i: 0 }]

    while (work.length) {
      const frame = work[work.length - 1]!
      const v = frame.v

      if (frame.i === 0) {
        index.set(v, idx)
        low.set(v, idx)
        idx++
        stack.push(v)
        onStack.add(v)
      }

      const succ = adjacency[v] ? adjacency[v]!.dependsOn : []
      if (frame.i < succ.length) {
        const w = succ[frame.i]!
        frame.i++
        if (!index.has(w)) work.push({ v: w, i: 0 })
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!))
      } else {
        if (low.get(v) === index.get(v)) {
          const comp: string[] = []
          for (;;) {
            const w = stack.pop()!
            onStack.delete(w)
            comp.push(w)
            if (w === v) break
          }
          if (comp.length > 1) sccs.push(comp)
        }
        work.pop()
        if (work.length) {
          const p = work[work.length - 1]!.v
          low.set(p, Math.min(low.get(p)!, low.get(v)!))
        }
      }
    }
  }

  return sccs.sort((a, b) => b.length - a.length)
}

const cycles = computeCycles()

const nodeList = [...nodes.values()]
const fileRels = nodeList.filter((n) => n.kind === 'file' || n.kind === 'test').map((n) => n.id)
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
    manifest: buildManifest(ROOT, fileRels),
    note: 'Structural graph from the TypeScript compiler. imports + file-level test edges = exact; calls + symbol-precise test edges + wires = inferred. "tested" = a test imports the file (file) or exercises the named symbol (symbol); NOT coverage. untestedExportedFunctions = no symbol test (none + file-incidental); weaklyTestedExportedFunctions = the file-incidental subset. meta.cycles = non-trivial dependency cycles. meta.manifest + continuityKey drive the freshness gate.',
  },
  nodes: nodeList,
  edges,
  adjacency,
}

fs.mkdirSync(OUT_DIR, { recursive: true })
const jsonPath = path.join(OUT_DIR, 'webway.json')

const writeAtomic = (p: string, data: string): void => {
  const tmp = p + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, p)
}

writeAtomic(jsonPath, JSON.stringify(graph))

const templatePath = path.join(TOOL_DIR, 'viewer-template.html')
try {
if (fs.existsSync(templatePath)) {
  const libFiles = ['cytoscape.min.js']
  const lib = libFiles
    .map((f) => {
      const p = path.join(TOOL_DIR, 'vendor', f)
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
    })
    .join('\n;\n')
    .split('</script')
    .join('<\\/script')

  const corePath = path.join(TOOL_DIR, 'graph-core.mjs')
  const core = fs.existsSync(corePath)
    ? fs.readFileSync(corePath, 'utf8').split('export ').join('').split('</script').join('<\\/script')
    : ''
  // Neutralize any `</script>` inside a file path so the data island can't be broken out of (the inlined
  // lib/core already do this). `<\/script` round-trips through JSON.parse to the original `</script`.
  const data = JSON.stringify(graph).split('</script').join('<\\/script')

  const html = fs
    .readFileSync(templatePath, 'utf8')
    .replace('/*__CYTOSCAPE__*/', () => lib)
    .replace('/*__GRAPH_CORE__*/', () => core)
    .replace('/*__GRAPH_DATA__*/', () => data)

  writeAtomic(path.join(OUT_DIR, 'webway.html'), html)
}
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
    '  edges       : ' + m.edgeCount + ' (imports ' + (m.edgeKinds as unknown as Record<string, number>).imports + ', calls ' + (m.edgeKinds as unknown as Record<string, number>).calls + ', tests ' + (m.edgeKinds as unknown as Record<string, number>).tests + ', wires ' + (m.edgeKinds as unknown as Record<string, number>).wires + ')',
    '  untested fns: ' + m.untestedExportedFunctions + ' no symbol test (' + (m.untestedExportedFunctions - m.weaklyTestedExportedFunctions) + ' no test + ' + m.weaklyTestedExportedFunctions + ' file-incidental)',
    '  -> ' + jsonPath,
    '',
  ].join('\n'),
)
