import * as ts from 'typescript'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { isIgnoredSource } from '../manifest'
import type { NodeKind, GNode, GEdge } from '../schema'

// The per-file extraction facts: everything a file contributes to the graph, produced without seeing the full
// node universe. Edges are raw CANDIDATES (from/to strings, no dedup) — assemble owns addEdge's merge + the
// nodes.has gate. testRefs are interleaved in visit order so assemble reproduces cold's fileTested/symbolTested
// replay exactly. surface = the syntactic export fingerprint the planner diffs; globalish flags edge-invisible
// script/ambient files that force cold on change (both from 2b-3, consumed by the 2b-4 planner). probes record
// resolutions the manifest can't see change — a dangling specifier or an import-pulled-only unglobbed target —
// so the planner re-checks them and closes the unglobbed-membership under-invalidation hole (2b-8).
export interface FileFacts {
  isTest: boolean
  globalish: boolean
  surface: { hash: string; republishTargets: string[] }
  nodes: GNode[]
  moduleEdges: GEdge[]
  callEdges: GEdge[]
  testRefs: Array<{ k: 'file'; target: string } | { k: 'symbol'; file: string; name: string }>
  probes: Array<{ spec: string; resolved: string | null }>
}

const isTestPath = (relPath: string): boolean => {
  if (relPath.startsWith('test/') || relPath.startsWith('tests/')) return true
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

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean => {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined

  return !!mods && mods.some((m) => m.kind === kind)
}

const hasExport = (node: ts.Node): boolean => hasModifier(node, ts.SyntaxKind.ExportKeyword)

// A script file or an ambient/global augmentation declares names reachable with NO import — edge-invisible to any
// dependents relation. The planner (2b-4) goes cold when such a file changes and the scoped program (2b-5) always
// includes it, so other files' recomputes can resolve calls into unchanged globals. .json is never globalish.
export const isGlobalish = (sf: ts.SourceFile): boolean => {
  if (sf.fileName.endsWith('.json')) return false
  if (!ts.isExternalModule(sf)) return true

  for (const st of sf.statements) {
    if (ts.isModuleDeclaration(st) && (ts.isStringLiteral(st.name) || (st.flags & ts.NodeFlags.GlobalAugmentation) !== 0)) return true
  }

  return false
}

// The syntactic export SURFACE of one file: a sorted, sha1'd fold of every top-level export plus the resolved
// targets it republishes. Two files with identical surfaces contribute identical facts to their dependents, so a
// dependent recomputes only when this hash flips. Type-decl bodies fold by name+kind ONLY (a body edit can't
// alter a dependent's nodes/edges); unknown export forms fold raw text (over-invalidate, never under). '.json'
// and export-free files yield an empty entry list -> constant hash (their content never shapes an importer).
// resolveTarget maps a specifier to its isOurs rel path or null (the bound resolveSpecifier of this file).
export const ownSurfaceOf = (sf: ts.SourceFile, resolveTarget: (spec: string) => string | null): { hash: string; republishTargets: string[] } => {
  const entries: string[] = []
  const republish = new Set<string>() // resolved rel targets whose surface flows OUT through this file

  // Pre-scan: local top-level decl names (an export-list ref matching one is local:) and import bindings (a ref
  // matching one republishes another module — via:/via*:).
  const localNames = new Set<string>()
  type Binding = { kind: 'named'; spec: string; imported: string } | { kind: 'ns'; spec: string } | { kind: 'default'; spec: string }
  const bindings = new Map<string, Binding>()

  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) {
      if (st.name) localNames.add(st.name.text)
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) localNames.add(d.name.text)
    } else if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) {
      localNames.add(st.name.text)
    } else if (ts.isModuleDeclaration(st) && ts.isIdentifier(st.name)) {
      localNames.add(st.name.text)
    } else if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text
      const clause = st.importClause
      if (clause?.name) bindings.set(clause.name.text, { kind: 'default', spec })

      const nb = clause?.namedBindings
      if (nb && ts.isNamespaceImport(nb)) bindings.set(nb.name.text, { kind: 'ns', spec })
      else if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) bindings.set(el.name.text, { kind: 'named', spec, imported: (el.propertyName ?? el.name).text })
      }
    }
  }

  // Resolve an export-list / export-assignment ref to its origin token (local: fixed name, via:/via*: a conduit
  // that also joins republishTargets, unknown: fail-closed).
  const originOf = (name: string): string => {
    if (localNames.has(name)) return 'local:' + name

    const b = bindings.get(name)
    if (b) {
      const target = resolveTarget(b.spec)
      if (target) republish.add(target)

      const resolved = target ?? 'unresolved:' + b.spec
      return b.kind === 'named' ? 'via:' + resolved + '#' + b.imported : 'via*:' + resolved
    }

    return 'unknown:' + name
  }

  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      const ms = st.moduleSpecifier
      if (ms && ts.isStringLiteral(ms)) {
        const target = resolveTarget(ms.text)
        if (target) republish.add(target) // a from-clause re-export is a conduit for the target's surface

        const resolved = target ?? 'unresolved:' + ms.text
        if (st.exportClause && ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            const typeOnly = st.isTypeOnly || !!el.isTypeOnly
            entries.push('reexp|' + el.name.text + '|' + (el.propertyName ?? el.name).text + '|' + resolved + '|' + (typeOnly ? 't' : ''))
          }
        } else {
          const nsName = st.exportClause && ts.isNamespaceExport(st.exportClause) ? st.exportClause.name.text : ''
          entries.push('star|' + resolved + '|' + nsName + '|' + (st.isTypeOnly ? 't' : ''))
        }
      } else if (!ms && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          const ref = el.propertyName ?? el.name
          if (!ts.isIdentifier(ref)) continue // string-literal export name — skip (matches collectModuleEdges)
          entries.push('elocal|' + el.name.text + '|' + originOf(ref.text))
        }
      }

      continue
    }

    if (ts.isExportAssignment(st)) {
      const expr = st.expression
      const origin = ts.isIdentifier(expr) ? originOf(expr.text) : sf.text.slice(expr.getStart(sf), expr.end)
      entries.push('eassign|' + (st.isExportEquals ? '=' : 'default') + '|' + origin)

      continue
    }

    if (!hasExport(st)) continue

    if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) {
      const kind = ts.isFunctionDeclaration(st) ? 'function' : 'class'
      // default token: swapping which same-kind decl carries default retargets `import d from` consumers' uses
      // edges while the name+kind sets stay identical (resolveImportedSymbol resolves the alias to the local decl).
      entries.push('decl|' + (st.name?.text ?? 'default') + '|' + kind + (hasModifier(st, ts.SyntaxKind.DefaultKeyword) ? '|default' : ''))
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue

        const init = d.initializer
        const isFn = !!init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) // mirrors collectSymbols
        entries.push('decl|' + d.name.text + (isFn ? '|function' : '|const'))
      }
    } else if (ts.isInterfaceDeclaration(st)) {
      entries.push('tdecl|' + st.name.text + '|interface')
    } else if (ts.isTypeAliasDeclaration(st)) {
      entries.push('tdecl|' + st.name.text + '|type')
    } else if (ts.isEnumDeclaration(st)) {
      entries.push('tdecl|' + st.name.text + '|enum')
    } else if (ts.isModuleDeclaration(st) && ts.isIdentifier(st.name)) {
      entries.push('tdecl|' + st.name.text + '|namespace')
    } else {
      entries.push('raw|' + sf.text.slice(st.getStart(sf), st.end)) // unknown export-bearing form: over-invalidate
    }
  }

  const hash = crypto.createHash('sha1').update(entries.sort().join('\n')).digest('hex')

  return { hash, republishTargets: [...republish].sort() }
}

// The FULL resolution outcome before either collapse: ours = in-root and not ignored, foreign = resolved but
// node_modules/out-of-root, failed = unresolved. ONE raw core that both collapses derive from, so failed-vs-foreign
// — the distinction the planner's probe comparison needs — is a single owner's call, not two drifting copies.
export type RawResolution = { kind: 'ours'; rel: string } | { kind: 'foreign' } | { kind: 'failed' }

export const makeRawResolver = (rootAbs: string, options: ts.CompilerOptions, fromAbs: string): ((spec: string) => RawResolution) => {
  const rootSlashes = rootAbs.split(path.sep).join('/')
  const rel = (abs: string): string => path.relative(rootAbs, abs).split(path.sep).join('/')
  const isOursPath = (abs: string): boolean => {
    const p = abs.split(path.sep).join('/')
    if (!p.startsWith(rootSlashes)) return false
    return !isIgnoredSource(p)
  }

  return (spec) => {
    const r = ts.resolveModuleName(spec, fromAbs, options, ts.sys)
    const target = r.resolvedModule?.resolvedFileName
    if (!target) return { kind: 'failed' }
    return isOursPath(target) ? { kind: 'ours', rel: rel(target) } : { kind: 'foreign' }
  }
}

// The historical rel|null collapse (ours -> rel, else null): ownSurfaceOf and the planner's surface resolution
// stay byte-compatible while sharing the one raw core above, never a drifting second copy.
export const makeResolver = (rootAbs: string, options: ts.CompilerOptions, fromAbs: string): ((spec: string) => string | null) => {
  const raw = makeRawResolver(rootAbs, options, fromAbs)
  return (spec) => {
    const r = raw(spec)
    return r.kind === 'ours' ? r.rel : null
  }
}

// THE one decision: how per-file facts come out of a program. emit=null means every isOurs file (cold); a set
// restricts which files' facts are EMITTED, while symbols + declToId are still collected over the whole scoped
// program (the decl index must be total for cross-file calls to resolve). Candidates are ungated because a
// scoped program cannot see the full node universe; assemble applies the identical nodes.has predicate against
// the merged set. Output-identical in cold: the imports gate is vacuous for program files (module resolution
// closure), the uses/tests gates test exactly the map assemble will hold, and calls are gated by declToId.
export const extractProgram = ({ program, checker, rootAbs, options, emit, globbedRel }: {
  program: ts.Program
  checker: ts.TypeChecker
  rootAbs: string
  options: ts.CompilerOptions
  emit: Set<string> | null
  globbedRel: Set<string> // the tsconfig-globbed rel set: a target NOT in it is import-pulled-only (probe it)
}): Map<string, FileFacts> => {
  const facts = new Map<string, FileFacts>()
  const declToId = new Map<ts.Node, string>()
  const recordedIds = new Set<string>() // stands in for cold's global `nodes` key set (the dedup at build.ts:130)
  const inEmit = (relPath: string): boolean => emit === null || emit.has(relPath)

  const rel = (abs: string): string => path.relative(rootAbs, abs).split(path.sep).join('/')

  const isOursPath = (abs: string): boolean => {
    const p = abs.split(path.sep).join('/')
    if (!p.startsWith(rootAbs.split(path.sep).join('/'))) return false
    return !isIgnoredSource(p)
  }

  const isOurs = (sf: ts.SourceFile): boolean => !sf.isDeclarationFile && isOursPath(sf.fileName)

  // Raw resolution routed through the ONE core (makeRawResolver) — no second copy of the resolveModuleName +
  // isOurs logic. resolveSpecifier is the rel|null collapse edges use; recordProbe reads the raw kind.
  const rawResolve = (spec: string, fromFile: string): RawResolution => makeRawResolver(rootAbs, options, fromFile)(spec)
  const resolveSpecifier = (spec: string, fromFile: string): string | null => {
    const r = rawResolve(spec, fromFile)
    return r.kind === 'ours' ? r.rel : null
  }

  // Record a resolution the manifest can't see change: a dangling specifier (failed -> null) or an
  // import-pulled-only target (ours but NOT tsconfig-globbed -> its rel). foreign (node_modules/out-of-root) is
  // the accepted trust boundary and is NEVER probed, so the common case (bare foreign imports) stays probe-free.
  const recordProbe = (spec: string, raw: RawResolution, probes: FileFacts['probes']): void => {
    if (raw.kind === 'failed') probes.push({ spec, resolved: null })
    else if (raw.kind === 'ours' && !globbedRel.has(raw.rel)) probes.push({ spec, resolved: raw.rel })
  }

  const recordSymbolNode = (decl: ts.Node, name: string, kind: NodeKind, sf: ts.SourceFile, exported: boolean): void => {
    const relPath = rel(sf.fileName)
    const id = relPath + '#' + name

    if (recordedIds.has(id)) return // dedup BEFORE declToId.set: a duplicate file#name never maps its second decl

    const node: GNode = {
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
    }
    recordedIds.add(id)
    declToId.set(decl, id)

    const f = facts.get(relPath)
    if (f) f.nodes.push(node) // node DATA only for emitted files; declToId stays total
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

  // One owner of import-statement interpretation: emits the file-level imports candidate AND, per named
  // specifier, a file->symbol uses candidate. Code files only — a test-file uses edge would share its pair with
  // the tests edge and indexGraph's exact-wins would silently relabel symbol-tests exact.
  const collectModuleEdges = (sf: ts.SourceFile, relPath: string, out: GEdge[], probes: FileFacts['probes']): void => {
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

      const raw = rawResolve(spec, sf.fileName)
      recordProbe(spec, raw, probes)
      const target = raw.kind === 'ours' ? raw.rel : null
      if (target) {
        const e: GEdge = { from: relPath, to: target, kind: 'imports', confidence: 'exact' }
        if (stmtTypeOnly) e.typeOnly = true
        if (reexport) e.reexport = true
        out.push(e)
      }

      // 'uses' is EXACT because its claim is only "references by name" (static ES binding) — the confidence
      // grades the claim, not the mechanism; the checker resolves through barrel aliases to the origin decl.
      if (importNamed) {
        for (const el of importNamed) {
          const r = resolveImportedSymbol(el.name)
          if (r) {
            const e: GEdge = { from: relPath, to: r.file + '#' + r.name, kind: 'uses', confidence: 'exact' }
            if (stmtTypeOnly || !!el.isTypeOnly) e.typeOnly = true
            out.push(e)
          }
        }
      } else if (exportNamed) {
        for (const el of exportNamed) {
          const ref = el.propertyName ?? el.name // TS5 allows string-literal export names — skip those
          if (!ts.isIdentifier(ref)) continue
          const r = resolveImportedSymbol(ref)
          if (r) {
            const e: GEdge = { from: relPath, to: r.file + '#' + r.name, kind: 'uses', confidence: 'exact' }
            if (stmtTypeOnly || !!el.isTypeOnly) e.typeOnly = true
            out.push(e)
          }
        }
      }
    })
  }

  const collectTestRefs = (sf: ts.SourceFile, out: FileFacts['testRefs'], probes: FileFacts['probes']): void => {
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const raw = rawResolve(node.moduleSpecifier.text, sf.fileName)
        recordProbe(node.moduleSpecifier.text, raw, probes)
        const lit = raw.kind === 'ours' ? raw.rel : null
        if (lit) out.push({ k: 'file', target: lit })

        const clause = node.importClause
        const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : null

        if (named) {
          for (const el of named) {
            const r = resolveImportedSymbol(el.name)
            if (r) out.push({ k: 'symbol', file: r.file, name: r.name })
          }
        }
      } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
        const isViMock = ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'mock' || node.expression.name.text === 'doMock')

        if (isDynImport || isViMock) {
          const raw = rawResolve(node.arguments[0].text, sf.fileName)
          recordProbe(node.arguments[0].text, raw, probes)
          const t = raw.kind === 'ours' ? raw.rel : null
          if (t) out.push({ k: 'file', target: t })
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

  const walkCalls = (node: ts.Node, ownerId: string | null, out: GEdge[]): void => {
    const owner = declToId.get(node) ?? ownerId

    // `new X()` is as real a dependency as `x()`; without it an instantiated-only class looks dead.
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && owner) {
      const callee = calleeId(node)
      if (callee) out.push({ from: owner, to: callee, kind: 'calls', confidence: 'inferred' })
    }

    ts.forEachChild(node, (c) => walkCalls(c, owner, out))
  }

  const sources = program.getSourceFiles().filter(isOurs)

  // Phase 0: file/test node + empty facts for emitted files only, in program order (assemble's node insertion
  // order depends on this).
  for (const sf of sources) {
    const relPath = rel(sf.fileName)
    if (!inEmit(relPath)) continue

    const test = isTestPath(relPath)
    const fileNode: GNode = {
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
    }
    const surface = ownSurfaceOf(sf, (spec) => resolveSpecifier(spec, sf.fileName))
    facts.set(relPath, { isTest: test, globalish: isGlobalish(sf), surface, nodes: [fileNode], moduleEdges: [], callEdges: [], testRefs: [], probes: [] })
  }

  // Phase 1: symbols + declToId over EVERY non-test source (emitted or not) — the decl index must be total.
  for (const sf of sources) {
    if (isTestPath(rel(sf.fileName))) continue
    collectSymbols(sf)
  }

  // Phase 2: edges, emitted files only. Module edges (code) / testRefs (tests) in statement/visit order.
  for (const sf of sources) {
    const relPath = rel(sf.fileName)
    if (!inEmit(relPath)) continue

    const f = facts.get(relPath)!
    if (f.isTest) collectTestRefs(sf, f.testRefs, f.probes)
    else collectModuleEdges(sf, relPath, f.moduleEdges, f.probes)
  }

  // Calls last, over the now-total declToId (non-test emitted files).
  for (const sf of sources) {
    const relPath = rel(sf.fileName)
    if (!inEmit(relPath)) continue
    if (isTestPath(relPath)) continue

    const out = facts.get(relPath)!.callEdges
    ts.forEachChild(sf, (n) => walkCalls(n, null, out))
  }

  // Canonical probe assembly: dedupe by spec (a spec imported AND re-exported resolves identically) then sort by
  // spec. The length guard keeps typical (zero-probe) files free of a Set allocation — plan cost stays ~zero.
  for (const f of facts.values()) {
    if (!f.probes.length) continue
    const seen = new Set<string>()
    const deduped: FileFacts['probes'] = []
    for (const p of f.probes) {
      if (seen.has(p.spec)) continue
      seen.add(p.spec)
      deduped.push(p)
    }
    deduped.sort((a, b) => (a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : 0))
    f.probes = deduped
  }

  return facts
}
