import * as ts from 'typescript'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { computeContinuityKey, computeContinuityParts } from './continuity'
import { writeViewerHtml } from './inline-viewer'
import { resolveRoot } from './root'
import { TOOL_DIR } from './runner'
import { buildOutDir, FLOW_JSON, GRAPH_JSON, WEBWAY_DIRNAME } from './paths'
import { isIgnoredSource, type Manifest } from './manifest'
import { extractProgram, type FileFacts } from './build/extract'
import { assembleGraph } from './build/assemble'
import { writeAtomic, writeCache, loadCache } from './build/cache'
import { planBuild } from './build/plan'
import { writeFlowAtlas, type FlowAtlas } from './flow'

// argv: the first NON-flag positional is the project root (hooks pass none -> resolveRoot walks up from cwd;
// watch passes ROOT; reconcile passes root + --cold). --cold forces the drift-free full rebuild past the planner.
const args = process.argv.slice(2)
const ROOT = resolveRoot(args.find((a) => !a.startsWith('--')))
const forceCold = args.includes('--cold')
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

// Computed once by the orchestrator and passed into assemble, so the graph and the freshness gate never disagree.
const continuityKey = computeContinuityKey(ROOT, TOOL_DIR)
const continuityParts = computeContinuityParts(ROOT, TOOL_DIR)

// The tsconfig-GLOBBED file set (rel), available pre-program. Trigger-4(b) uses it to tell an import-pulled-only
// file (never globbed) apart from a normal one; mirrors extract's isOurs boundary (isIgnoredSource drops .d.ts).
const rootSlashes = ROOT.split(path.sep).join('/')
const relOf = (abs: string): string => path.relative(ROOT, abs).split(path.sep).join('/')
const isOursAbs = (abs: string): boolean => {
  const p = abs.split(path.sep).join('/')
  return p.startsWith(rootSlashes) && !isIgnoredSource(p)
}
const parsedFileNamesRel = new Set(parsed.fileNames.filter(isOursAbs).map(relOf))

// loadCache is consulted ONLY when not forcing cold (forceCold floors straight to the cold arm). forceCold and an
// unusable cache both produce a cold plan; otherwise the planner interprets the manifest diff into a recompute set.
const cache = forceCold ? null : loadCache(OUT_DIR, continuityKey)
const plan = forceCold
  ? { mode: 'cold' as const, reason: '--cold' }
  : cache
    ? planBuild({ root: ROOT, options: parsed.options, parsedFileNamesRel, cache })
    : { mode: 'cold' as const, reason: 'no usable cache' }

type BuildInfo = { mode: 'cold' | 'incremental'; rederived: number; reused: number; checkerFiles: number; coldReason?: string }

// The cold arm: a full program over every globbed file, re-deriving all facts. Reused BOTH for a cold plan and as
// the trigger-4 fallback — it builds a FRESH full program (never reuses the scoped one), the drift-free floor.
const runCold = (reason: string): { facts: Map<string, FileFacts>; build: BuildInfo } => {
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
  const checker = program.getTypeChecker()
  const f = extractProgram({ program, checker, rootAbs: ROOT, options: parsed.options, emit: null, globbedRel: parsedFileNamesRel })
  // cold emits every isOurs file, so f.size is BOTH the re-derived count and the checker's isOurs scope.
  return { facts: f, build: { mode: 'cold', rederived: f.size, reused: 0, checkerFiles: f.size, coldReason: reason } }
}

// An id is 'file' or 'file#name'; membership is file-granular, so strip any symbol suffix.
const fileOf = (id: string): string => {
  const h = id.indexOf('#')
  return h === -1 ? id : id.slice(0, h)
}

const { facts, build } = ((): { facts: Map<string, FileFacts>; build: BuildInfo } => {
  if (plan.mode === 'cold') return runCold(plan.reason)

  // plan is 'incremental' only when planBuild ran, which requires a loaded cache — so cache is non-null here.
  const entries = cache!.entries
  const R = plan.recompute
  const entryCount = Object.keys(entries).length

  // Empty recompute = the sidecar-only / no-op path: NO program, NO checker at all. facts = the cached facts;
  // assembly still reads sidecars live + re-stamps the manifest, so a no-source-change rebuild stays correct.
  if (R.size === 0) {
    return { facts: new Map(Object.entries(entries)), build: { mode: 'incremental', rederived: 0, reused: entryCount, checkerFiles: 0 } }
  }

  // Scoped program: the recompute set PLUS every cached globalish file (their bare-callable names must resolve for
  // other files' recomputes). Module resolution pulls the transitive closure; parsed.options passed UNCHANGED.
  const globalishRels = Object.keys(entries).filter((rel) => entries[rel].globalish)
  const rootNames = [...R, ...globalishRels].map((rel) => path.join(ROOT, rel))
  const program = ts.createProgram({ rootNames, options: parsed.options })
  const checker = program.getTypeChecker()
  const fresh = extractProgram({ program, checker, rootAbs: ROOT, options: parsed.options, emit: R, globbedRel: parsedFileNamesRel })

  // TRIGGER-4 GUARD (post-extraction): closes the program-membership drift class exactly instead of patching it.
  // (a) newcomer: a fresh edge/testRef target FILE with no cache entry and not in R = an imported-but-unglobbed
  //     file the graph never saw (invisible to listSources-based added-detection) — reusing would MISS its node.
  // (b) orphan: an R file dropped a cached edge/testRef into a target T that is unglobbed (T not in
  //     parsedFileNamesRel), no longer targeted, and not itself recomputed — its last known importer just let go;
  //     cold's program would drop T's node, so keeping T's cached entry leaves a stale node (under-invalidation).
  // Accepted residual: a file held in the program ONLY by a /// <reference path> from an unchanged file has no edge
  // to see — reconcile heals it, and globalish->cold already covers the realistic slice. Near-extinct.
  const entryKeys = new Set(Object.keys(entries))
  let membership = ''
  for (const f of fresh.values()) {
    const targets: string[] = []
    for (const e of f.moduleEdges) targets.push(fileOf(e.to))
    for (const e of f.callEdges) targets.push(fileOf(e.to))
    for (const ref of f.testRefs) targets.push(ref.k === 'file' ? ref.target : ref.file)
    for (const t of targets) if (!entryKeys.has(t) && !R.has(t)) { membership = 'newcomer ' + t; break }
    if (membership) break
  }
  if (!membership) {
    for (const rel of R) {
      const cached = entries[rel]
      if (!cached) continue
      const freshFacts = fresh.get(rel)
      const freshTargets = new Set<string>()
      if (freshFacts) {
        for (const e of freshFacts.moduleEdges) freshTargets.add(fileOf(e.to))
        for (const e of freshFacts.callEdges) freshTargets.add(fileOf(e.to))
        for (const ref of freshFacts.testRefs) freshTargets.add(ref.k === 'file' ? ref.target : ref.file)
      }
      const cachedTargets = new Set<string>()
      for (const e of cached.moduleEdges) cachedTargets.add(fileOf(e.to))
      for (const e of cached.callEdges) cachedTargets.add(fileOf(e.to))
      for (const ref of cached.testRefs) cachedTargets.add(ref.k === 'file' ? ref.target : ref.file)
      for (const t of cachedTargets) if (!R.has(t) && !freshTargets.has(t) && !parsedFileNamesRel.has(t)) { membership = 'orphan ' + t; break }
      if (membership) break
    }
  }
  if (membership) {
    process.stderr.write('webway: program membership changed (' + membership + ') — rebuilding cold\n')
    return runCold('membership change detected')
  }

  // Merge: cached facts with each recomputed rel replaced by its fresh facts (emitted this build). A propagated
  // rel can vanish between the plan's stat and program creation (a mid-build deletion race) — fresh.get misses it;
  // the old failure was a crash here, cold is the correct answer.
  const merged = new Map(Object.entries(entries))
  for (const rel of R) {
    const ff = fresh.get(rel)
    if (!ff) return runCold('membership change detected (' + rel + ' left the program)')
    merged.set(rel, ff)
  }
  const checkerFiles = program.getSourceFiles().filter((sf) => !sf.isDeclarationFile && isOursAbs(sf.fileName)).length
  return { facts: merged, build: { mode: 'incremental', rederived: R.size, reused: entryCount - R.size, checkerFiles } }
})()

const graph = assembleGraph({
  root: ROOT, toolDir: TOOL_DIR, facts, tsVersion: ts.version, continuityKey, continuityParts, build,
})

fs.mkdirSync(OUT_DIR, { recursive: true })
const jsonPath = path.join(OUT_DIR, GRAPH_JSON)

// Retire the previous graph-bound overlay before publishing a new graph. If removal fails, abort before the
// graph changes; otherwise a later adapter failure could leave an older flow.json looking live beside it.
fs.rmSync(path.join(OUT_DIR, FLOW_JSON), { force: true })
writeAtomic(jsonPath, JSON.stringify(graph))

// The semantic overlay is additive and non-critical: structural answers remain available if a framework pack
// fails. Its fingerprint binds it to this exact graph, so readers reject a stranded/older overlay rather than
// mixing facts from two builds.
let flowAtlas: FlowAtlas | null = null
try {
  flowAtlas = writeFlowAtlas(ROOT, graph, OUT_DIR)
} catch (e) {
  process.stderr.write('Flow Atlas generation failed (webway.json is still valid): ' + (e instanceof Error ? e.message : String(e)) + '\n')
}

// Cache is written AFTER the graph (the user-facing artifact must land first) and is best-effort: writeCache
// swallows + warns on failure, so a cache problem only makes the NEXT build cold, never breaks this one.
writeCache(OUT_DIR, { continuityKey, manifest: graph.meta.manifest as Manifest, entries: Object.fromEntries(facts) })

// Viewer packaging is isolated (src/inline-viewer.ts) and non-critical: a failure must not kill the json write.
try {
  writeViewerHtml(graph, TOOL_DIR, OUT_DIR, flowAtlas)
} catch (e) {
  process.stderr.write('viewer HTML generation failed (json is still written): ' + (e instanceof Error ? e.message : String(e)) + '\n')
}

const m = graph.meta as Record<string, number>
const buildRow = build.mode === 'cold'
  ? '  build       : cold (' + build.coldReason + ') — ' + build.rederived + ' files extracted'
  : '  build       : incremental — ' + build.rederived + ' re-derived, ' + build.reused + ' reused, checker scope ' + build.checkerFiles + ' files'
process.stdout.write(
  [
    'webway built',
    '  files/tests : ' + m.fileCount,
    '  symbols     : ' + m.symbolCount,
    '  nodes       : ' + m.nodeCount,
    '  edges       : ' + m.edgeCount + ' (imports ' + (m.edgeKinds as unknown as Record<string, number>).imports + ', uses ' + (m.edgeKinds as unknown as Record<string, number>).uses + ', calls ' + (m.edgeKinds as unknown as Record<string, number>).calls + ', tests ' + (m.edgeKinds as unknown as Record<string, number>).tests + ', wires ' + (m.edgeKinds as unknown as Record<string, number>).wires + ')',
    '  untested fns: ' + m.untestedExportedFunctions + ' no symbol test (' + (m.untestedExportedFunctions - m.weaklyTestedExportedFunctions) + ' no test + ' + m.weaklyTestedExportedFunctions + ' file-incidental)',
    buildRow,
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
