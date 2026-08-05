// Flow Atlas v1: a semantic overlay over webway.json. The graph proves structural relationships; this file
// owns the separate question of how externally meaningful work enters an application and reaches effects.
// Automatic scope is deliberately narrow: package.json `bin` declarations are exact CLI entry facts and named
// Next.js conventions are inferred boot/HTTP/UI entries. A reviewed webway.flows.json may add declared trigger,
// effect and ordered-flow facts without promoting dependency topology into runtime execution.
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import ts from 'typescript'
import { blobSha } from './manifest'
import { FLOW_JSON, flowJsonPath } from './paths'
import { TOOL_DIR } from './runner'
import { isGitBlobSha, type Graph } from './schema'
import { scanDeclaredFlows } from './flow/declarations'

export const FLOW_SCHEMA_VERSION = 1

export const FLOW_TRIGGER_KINDS = [
  'app_boot',
  'http_route',
  'ui_route',
  'cli_command',
  'schedule',
  'queue_consumer',
  'event_handler',
  'webhook',
  'ci_job',
] as const

// This fold is deliberately separate from webway.json continuity: changing Flow Atlas rules invalidates only
// the semantic overlay. The main producer and every future rule module under src/flow/ join automatically.
const flowRuleFiles = (toolDir: string): string[] => {
  const srcDir = path.join(toolDir, 'src')
  const files = ['flow.ts']
  const rulesDir = path.join(srcDir, 'flow')
  const visit = (absoluteDir: string, relativeDir: string): void => {
    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      const relative = path.posix.join(relativeDir, entry.name)
      const absolute = path.join(absoluteDir, entry.name)
      if (entry.isDirectory()) visit(absolute, relative)
      else if (entry.isFile()) files.push(relative)
    }
  }
  if (fs.existsSync(rulesDir)) visit(rulesDir, 'flow')
  return files.sort()
}

export const computeFlowContinuityKey = (toolDir: string): string => {
  const srcDir = path.join(toolDir, 'src')
  const hash = crypto.createHash('sha256')
  hash.update('webway-flow-rules-v1\0typescript\0').update(ts.version).update('\0')
  for (const file of flowRuleFiles(toolDir)) {
    const bytes = fs.readFileSync(path.join(srcDir, ...file.split('/')))
    hash.update(file).update('\0').update(String(bytes.length)).update('\0').update(bytes).update('\0')
  }
  return hash.digest('hex')
}

export type FlowTriggerKind = typeof FLOW_TRIGGER_KINDS[number]
export type FlowEvidenceClass = 'exact' | 'declared' | 'observed' | 'inferred' | 'unknown'
export type FlowCoverageStatus = 'scanned' | 'partial' | 'unavailable'

export interface FlowSource {
  file: string
  fingerprint: string
  pointer?: string
  nodeId?: string
  line?: number
  endLine?: number
}

export interface FlowEvidence {
  class: FlowEvidenceClass
  extractor: string
  source: FlowSource
  explanation: string
}

export interface FlowExtractor {
  name: string
  version: string
  capabilities: string[]
}

export interface FlowInput {
  file: string
  state: 'present' | 'absent'
  fingerprint?: string
  purpose: string
}

export interface FlowTrigger {
  id: string
  kind: FlowTriggerKind
  name: string
  target: string
  entryNodeId?: string
  factIds: string[]
  gapIds: string[]
}

export interface FlowEffect {
  id: string
  kind: string
  name: string
  nodeId?: string
  factIds: string[]
}

export interface FlowFact {
  id: string
  kind: string
  subjectId: string
  relation: string
  objectArtifact?: string
  objectNodeId?: string
  evidence: FlowEvidence
}

export interface FlowStep {
  nodeId: string
  role: string
  viaFactId: string
  evidence: FlowEvidenceClass
}

export interface ApplicationFlow {
  id: string
  name: string
  triggerId: string
  terminalEffectIds: string[]
  factIds: string[]
  steps: FlowStep[]
  gapIds: string[]
  freshness: 'fresh' | 'stale' | 'unknown'
  coverage: { knownSteps: number; inferredSteps: number; gaps: number }
}

export interface FlowGap {
  id: string
  kind: 'malformed_declaration' | 'outside_project' | 'unresolved_structural_target' | 'dynamic_dispatch' | 'unsupported_framework'
  subjectId?: string
  source: FlowSource
  explanation: string
}

export interface FlowCoverageItem {
  status: FlowCoverageStatus
  count?: number
  omitted?: number
  reason?: string
}

export interface FlowAtlas {
  schemaVersion: 1
  flowContinuityKey: string
  graphSchemaVersion: number
  artifactFingerprint: string
  builtAt: string
  extractors: FlowExtractor[]
  inputs: FlowInput[]
  triggers: FlowTrigger[]
  effects: FlowEffect[]
  facts: FlowFact[]
  flows: ApplicationFlow[]
  gaps: FlowGap[]
  coverage: {
    triggerKinds: Record<FlowTriggerKind, FlowCoverageItem>
    effects: FlowCoverageItem
    flows: FlowCoverageItem
  }
}

const stableJson = (value: unknown): string => {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
  const obj = value as Record<string, unknown>
  return '{' + Object.keys(obj).sort().map((key) => JSON.stringify(key) + ':' + stableJson(obj[key])).join(',') + '}'
}

// The overlay must never be paired with a different structural artifact. Exclude presentation-only note/root,
// but include the graph's source manifest and extracted facts so any semantic input change invalidates the pair.
// Arrays are hashed in canonical sorted order, not producer order: this is the ONE pairing fingerprint shared
// by the writer, the validator, and the context packet, so array ordering can never split a valid pair.
export const graphArtifactFingerprint = (graph: Graph): string => crypto.createHash('sha256').update(stableJson({
  schemaVersion: graph.meta.schemaVersion,
  continuityKey: graph.meta.continuityKey,
  extractor: graph.meta.extractor,
  // Portable and optimized manifest entries encode the same content fact. Strip stat hints so moving/touching
  // a tree without changing bytes cannot produce a semantically different Flow Atlas pairing fingerprint.
  manifest: isRecord(graph.meta.manifest) ? Object.fromEntries(Object.entries(graph.meta.manifest).map(([file, entry]) => [file, typeof entry === 'string' ? entry : isRecord(entry) ? entry.sha : entry])) : graph.meta.manifest,
  nodes: [...graph.nodes].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  // Edges have no single unique field, so their total order is their own canonical serialization.
  edges: [...graph.edges].map((edge) => stableJson(edge)).sort(),
})).digest('hex')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const pointerToken = (value: string): string => value.split('~').join('~0').split('/').join('~1')
const idToken = (value: string): string => encodeURIComponent(value)
const plainSort = <T extends { id: string }>(items: T[]): T[] => items.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

// Coverage belongs to a category, not to the last adapter that happened to run. Combine independent scopes
// deterministically: any partial contributor keeps the result partial, counts come from the merged catalog,
// and unavailable adapters do not erase facts emitted by another adapter.
const mergeCoverage = (items: FlowCoverageItem[], count: number): FlowCoverageItem => {
  const available = items.filter((item) => item.status !== 'unavailable')
  const reasons = [...new Set((available.length ? available : items).map((item) => item.reason).filter((reason): reason is string => typeof reason === 'string' && !!reason.trim()))].sort()
  if (!available.length) return { status: 'unavailable', reason: reasons.join(' ') || 'No Flow Atlas adapter reported coverage for this category.' }
  const status: FlowCoverageStatus = available.every((item) => item.status === 'scanned') ? 'scanned' : 'partial'
  const omitted = available.reduce((sum, item) => sum + (Number.isInteger(item.omitted) ? Number(item.omitted) : 0), 0)
  return {
    status,
    count,
    ...(status === 'partial' && omitted ? { omitted } : {}),
    ...(reasons.length ? { reason: reasons.join(' ') } : status === 'partial' ? { reason: 'The contributing adapters report partial coverage.' } : {}),
  }
}

const unavailableTriggerCoverage = (): Record<FlowTriggerKind, FlowCoverageItem> => ({
  app_boot: { status: 'unavailable', reason: 'No application-boot adapter ran in Flow Atlas v1.' },
  http_route: { status: 'unavailable', reason: 'No HTTP framework adapter ran in Flow Atlas v1.' },
  ui_route: { status: 'unavailable', reason: 'No UI-router adapter ran in Flow Atlas v1.' },
  cli_command: { status: 'unavailable', reason: 'package.json was not scanned.' },
  schedule: { status: 'unavailable', reason: 'No scheduler adapter ran in Flow Atlas v1.' },
  queue_consumer: { status: 'unavailable', reason: 'No queue adapter ran in Flow Atlas v1.' },
  event_handler: { status: 'unavailable', reason: 'No event-bus adapter ran in Flow Atlas v1.' },
  webhook: { status: 'unavailable', reason: 'No webhook adapter ran in Flow Atlas v1.' },
  ci_job: { status: 'unavailable', reason: 'No CI-workflow adapter ran in Flow Atlas v1.' },
})

type PackageScan = {
  extractor: FlowExtractor | null
  input: FlowInput
  triggers: FlowTrigger[]
  facts: FlowFact[]
  gaps: FlowGap[]
  coverage: FlowCoverageItem
}

type FrameworkEntryScan = {
  extractor: FlowExtractor | null
  inputs: FlowInput[]
  triggers: FlowTrigger[]
  facts: FlowFact[]
  gaps: FlowGap[]
  bootCoverage: FlowCoverageItem
  httpCoverage: FlowCoverageItem
  uiCoverage: FlowCoverageItem
}

const scanPackageEntries = (root: string, graph: Graph): PackageScan => {
  const packagePath = path.join(root, 'package.json')
  const absentInput: FlowInput = { file: 'package.json', state: 'absent', purpose: 'node-package CLI entry discovery' }
  const empty = (reason: string, input: FlowInput = absentInput): PackageScan => ({
    extractor: null,
    input,
    triggers: [], facts: [], gaps: [],
    coverage: { status: 'unavailable', reason },
  })
  if (!fs.existsSync(packagePath)) return empty('No package.json exists at the project root; CLI entry knowledge is unavailable.')

  let content: Buffer
  let pkg: Record<string, unknown>
  try {
    content = fs.readFileSync(packagePath)
    const input: FlowInput = { file: 'package.json', state: 'present', fingerprint: blobSha(content), purpose: 'node-package CLI entry discovery' }
    const parsed: unknown = JSON.parse(content.toString('utf8'))
    if (!isRecord(parsed)) return empty('package.json is not an object; CLI entry knowledge is unavailable.', input)
    pkg = parsed
  } catch (error) {
    let input = absentInput
    try { const bytes = fs.readFileSync(packagePath); input = { file: 'package.json', state: 'present', fingerprint: blobSha(bytes), purpose: 'node-package CLI entry discovery' } } catch { /* absent/unreadable is represented by the conservative absent state */ }
    return empty('package.json could not be read or parsed: ' + (error instanceof Error ? error.message : String(error)), input)
  }

  const extractor: FlowExtractor = { name: 'node-package', version: '1', capabilities: ['package.json#bin'] }
  const fingerprint = blobSha(content)
  const sourceFor = (pointer: string): FlowSource => ({ file: 'package.json', pointer, fingerprint })
  const declarations: Array<{ name: string; target: string; pointer: string }> = []
  let malformed = 0
  const bin = pkg.bin

  if (typeof bin === 'string') {
    const packageName = typeof pkg.name === 'string' ? pkg.name : ''
    const command = packageName.includes('/') ? packageName.slice(packageName.lastIndexOf('/') + 1) : packageName
    if (command && bin) declarations.push({ name: command, target: bin, pointer: '/bin' })
    else malformed++
  } else if (isRecord(bin)) {
    for (const [name, target] of Object.entries(bin).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) {
      if (name && typeof target === 'string' && target) declarations.push({ name, target, pointer: '/bin/' + pointerToken(name) })
      else malformed++
    }
  } else if (bin !== undefined) {
    malformed++
  }

  const triggers: FlowTrigger[] = []
  const facts: FlowFact[] = []
  const gaps: FlowGap[] = []
  const nodeIds = new Set(graph.nodes.map((node) => node.id))
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep

  for (const declaration of declarations) {
    const token = idToken(declaration.name)
    const triggerId = 'trigger:cli:' + token
    const factId = 'fact:package-bin:' + token
    const gapIds: string[] = []
    const absolute = path.resolve(root, declaration.target)
    const inside = absolute.startsWith(rootPrefix)
    const relative = inside ? path.relative(root, absolute).split(path.sep).join('/') : declaration.target
    const entryNodeId = inside && nodeIds.has(relative) ? relative : undefined
    const source = sourceFor(declaration.pointer)

    facts.push({
      id: factId,
      kind: 'package_bin',
      subjectId: triggerId,
      relation: 'declares_cli_entry',
      objectArtifact: relative,
      ...(entryNodeId ? { objectNodeId: entryNodeId } : {}),
      evidence: {
        class: 'exact',
        extractor: 'node-package@1',
        source,
        explanation: 'package.json declares this command target directly.',
      },
    })

    if (!inside) {
      const gapId = 'gap:package-bin-outside:' + token
      gapIds.push(gapId)
      gaps.push({ id: gapId, kind: 'outside_project', subjectId: triggerId, source, explanation: 'The declared command target resolves outside the analysed project.' })
    } else if (!entryNodeId) {
      const gapId = 'gap:package-bin-target:' + token
      gapIds.push(gapId)
      gaps.push({ id: gapId, kind: 'unresolved_structural_target', subjectId: triggerId, source, explanation: relative + ' is declared exactly but is not represented by a structural graph node.' })
    }

    triggers.push({
      id: triggerId,
      kind: 'cli_command',
      name: declaration.name,
      target: relative,
      ...(entryNodeId ? { entryNodeId } : {}),
      factIds: [factId],
      gapIds,
    })
  }

  if (malformed) {
    gaps.push({
      id: 'gap:package-bin-malformed',
      kind: 'malformed_declaration',
      source: sourceFor('/bin'),
      explanation: malformed + ' package.json bin declaration(s) were ignored because command names and targets must be non-empty strings.',
    })
  }

  return {
    extractor,
    input: { file: 'package.json', state: 'present', fingerprint, purpose: 'node-package CLI entry discovery' },
    triggers: plainSort(triggers),
    facts: plainSort(facts),
    gaps: plainSort(gaps),
    // package.json#bin is a proven source, but not the entire universe of CLI registrations (Commander/Cobra
    // subcommands, framework registries, shell entry scripts). `partial` prevents "scanned" being read as complete.
    coverage: malformed
      ? { status: 'partial', count: triggers.length, omitted: malformed, reason: 'package.json#bin was scanned; malformed declarations were excluded, and framework-registered CLI commands remain unavailable.' }
      : { status: 'partial', count: triggers.length, reason: 'package.json#bin was scanned; framework-registered CLI commands were not.' },
  }
}

const DEFAULT_NEXT_PAGE_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js']
const isAsciiAlnum = (ch: string): boolean => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')
// One-or-more alphanumeric runs joined by single dots: no empty runs, no leading/trailing dot.
const isDottedAlnumToken = (value: string): boolean =>
  value.length > 0 && value.split('.').every((run) => run.length > 0 && [...run].every(isAsciiAlnum))
const isNextConfigFileName = (name: string): boolean =>
  name.startsWith('next.config.') && name.length > 'next.config.'.length && [...name.slice('next.config.'.length)].every((ch) => isAsciiAlnum(ch) || ch === '.')
const isInstrumentationFile = (file: string): boolean => {
  const base = file.startsWith('src/') ? file.slice('src/'.length) : file
  const rest = base.startsWith('instrumentation.') ? base.slice('instrumentation.'.length) : ''
  return rest.length > 0 && !rest.includes('/')
}
const NEXT_HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']
const NEXT_CONFIG_FILES = ['next.config.js', 'next.config.mjs', 'next.config.ts']

type StaticNextRouteConfig = { pageExtensions: string[]; basePath: string }

const unwrapStaticExpression = (expression: ts.Expression): ts.Expression => {
  let current = expression
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)
    || ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current)) current = current.expression
  return current
}

// next.config is executable code. Only follow const bindings into a plain object and literal route settings;
// anything broader would execute project code or silently guess what routes the framework will expose.
const parseStaticNextRouteConfig = (file: string, content: string): { config?: StaticNextRouteConfig; reason?: string } => {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false)
  const bindings = new Map<string, ts.Expression>()
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) bindings.set(declaration.name.text, declaration.initializer)
    }
  }

  const resolve = (expression: ts.Expression, seen = new Set<string>()): ts.Expression | null => {
    const current = unwrapStaticExpression(expression)
    if (!ts.isIdentifier(current)) return current
    if (seen.has(current.text)) return null
    const value = bindings.get(current.text)
    if (!value) return current
    const nextSeen = new Set(seen)
    nextSeen.add(current.text)
    return resolve(value, nextSeen)
  }
  const staticString = (expression: ts.Expression): string | null => {
    const current = resolve(expression)
    if (!current) return null
    if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) return current.text
    return null
  }
  const propertyName = (name: ts.PropertyName): string | null => {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
    return ts.isComputedPropertyName(name) ? staticString(name.expression) : null
  }
  const exports: ts.Expression[] = []
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) exports.push(statement.expression)
    if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)
      || statement.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue
    const left = statement.expression.left
    if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression)
      && left.expression.text === 'module' && left.name.text === 'exports') exports.push(statement.expression.right)
  }
  if (exports.length !== 1) return { reason: exports.length ? 'Multiple next.config exports are outside the static adapter.' : 'No static next.config default or module.exports object was found.' }
  const exported = resolve(exports[0]!)
  if (!exported || !ts.isObjectLiteralExpression(exported)) return { reason: 'The next.config export is dynamic; route settings cannot be determined without executing project code.' }

  let pageExtensions: string[] | null = [...DEFAULT_NEXT_PAGE_EXTENSIONS]
  let basePath: string | null = ''
  for (const property of exported.properties) {
    if (ts.isSpreadAssignment(property)) {
      pageExtensions = null
      basePath = null
      continue
    }
    const key = propertyName(property.name)
    if (key === null) {
      pageExtensions = null
      basePath = null
      continue
    }
    if (key !== 'pageExtensions' && key !== 'basePath') continue
    let value: ts.Expression | null = null
    if (ts.isPropertyAssignment(property)) value = property.initializer
    else if (ts.isShorthandPropertyAssignment(property)) value = ts.factory.createIdentifier(property.name.text)
    if (!value) {
      if (key === 'pageExtensions') pageExtensions = null
      else basePath = null
      continue
    }
    if (key === 'basePath') {
      basePath = staticString(value)
      continue
    }
    const array = resolve(value)
    if (!array || !ts.isArrayLiteralExpression(array)) {
      pageExtensions = null
      continue
    }
    const extensions: string[] = []
    let valid = true
    for (const element of array.elements) {
      if (ts.isSpreadElement(element)) { valid = false; break }
      const extension = staticString(element)
      if (extension === null) { valid = false; break }
      extensions.push(extension)
    }
    pageExtensions = valid ? extensions : null
  }

  if (pageExtensions === null || basePath === null) return { reason: 'next.config pageExtensions/basePath are dynamic or may be overridden by a spread/computed property.' }
  if (pageExtensions.some((extension) => !isDottedAlnumToken(extension))) return { reason: 'next.config pageExtensions contains an unsupported extension value.' }
  if (basePath && (!basePath.startsWith('/') || basePath.endsWith('/') || basePath.includes('?') || basePath.includes('#'))) return { reason: 'next.config basePath is not a static Next.js base path.' }
  return { config: { pageExtensions: [...new Set(pageExtensions)], basePath } }
}

const hasRuntimeDefaultExport = (file: string, content: string): boolean => {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false)
  const typeOnlyBindings = new Set<string>()
  const runtimeBindings = new Set<string>()
  for (const statement of source.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) typeOnlyBindings.add(statement.name.text)
    else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      if (statement.name) runtimeBindings.add(statement.name.text)
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name)) runtimeBindings.add(declaration.name.text)
    }
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue
    const clause = statement.importClause
    if (clause.name) (clause.isTypeOnly ? typeOnlyBindings : runtimeBindings).add(clause.name.text)
    if (!clause.namedBindings) continue
    if (ts.isNamespaceImport(clause.namedBindings)) (clause.isTypeOnly ? typeOnlyBindings : runtimeBindings).add(clause.namedBindings.name.text)
    else for (const element of clause.namedBindings.elements) (clause.isTypeOnly || element.isTypeOnly ? typeOnlyBindings : runtimeBindings).add(element.name.text)
  }
  const onlyType = (name: string): boolean => typeOnlyBindings.has(name) && !runtimeBindings.has(name)
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const expression = unwrapStaticExpression(statement.expression)
      if (!ts.isIdentifier(expression) || !onlyType(expression.text)) return true
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined
    if (modifiers && modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      && modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)
      && !ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement)) return true
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue
    for (const element of statement.exportClause.elements) {
      if (element.name.text !== 'default' || element.isTypeOnly) continue
      const localName = element.propertyName?.text || element.name.text
      if (statement.moduleSpecifier || !onlyType(localName)) return true
    }
  }
  return false
}

const scanNextEntries = (root: string, graph: Graph): FrameworkEntryScan => {
  const unavailable = (reason: string): FrameworkEntryScan => ({
    extractor: null,
    inputs: [], triggers: [], facts: [], gaps: [],
    bootCoverage: { status: 'unavailable', reason },
    httpCoverage: { status: 'unavailable', reason },
    uiCoverage: { status: 'unavailable', reason },
  })

  let pkg: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    if (!isRecord(parsed)) return unavailable('Next.js entries were not scanned because package.json is not an object.')
    pkg = parsed
  } catch {
    return unavailable('Next.js entries were not scanned because package.json could not be read.')
  }
  const dependencyGroups = [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies].filter(isRecord)
  if (!dependencyGroups.some((group) => typeof group.next === 'string' && !!group.next)) {
    return unavailable('Next.js is not declared in package.json; no Next.js entry adapter ran.')
  }

  const extractor: FlowExtractor = {
    name: 'next-app-router',
    version: '1',
    capabilities: ['next#app-pages', 'next#route-handlers', 'next#instrumentation'],
  }
  const inputByFile = new Map<string, FlowInput>()
  const triggers: FlowTrigger[] = []
  const facts: FlowFact[] = []
  const gaps: FlowGap[] = []
  const fileNodes = graph.nodes.filter((node) => node.kind === 'file' && !node.isTest)
  const rootAppActive = fileNodes.some((node) => node.file.startsWith('app/'))
  const rootPagesActive = fileNodes.some((node) => node.file.startsWith('pages/'))
  const nodesByFile = new Map<string, typeof graph.nodes>()
  for (const node of graph.nodes) {
    const list = nodesByFile.get(node.file) || []
    list.push(node)
    nodesByFile.set(node.file, list)
  }
  let bootOmitted = 0
  let httpOmitted = 0
  let uiOmitted = 0

  type ConfigRead = { file: string; content: string; fingerprint: string; supported: boolean }
  const discoveredConfigs = new Set(NEXT_CONFIG_FILES)
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && isNextConfigFileName(entry.name)) discoveredConfigs.add(entry.name)
    }
  } catch { /* package.json was readable above; an unreadable root is handled conservatively below */ }
  const configReads: ConfigRead[] = []
  const unreadableConfigs: string[] = []
  for (const file of [...discoveredConfigs].sort()) {
    const absolute = path.join(root, file)
    if (!fs.existsSync(absolute)) {
      if (NEXT_CONFIG_FILES.includes(file)) inputByFile.set(file, { file, state: 'absent', purpose: 'Next.js route configuration discovery' })
      continue
    }
    try {
      const bytes = fs.readFileSync(absolute)
      const fingerprint = blobSha(bytes)
      inputByFile.set(file, { file, state: 'present', fingerprint, purpose: 'Next.js route configuration discovery' })
      configReads.push({ file, content: bytes.toString('utf8'), fingerprint, supported: NEXT_CONFIG_FILES.includes(file) })
    } catch { unreadableConfigs.push(file) }
  }

  let routeConfig: StaticNextRouteConfig | undefined
  let configIssue = ''
  const addConfigGap = (read: ConfigRead, explanation: string): void => {
    gaps.push({
      id: 'gap:next-config:' + idToken(read.file),
      kind: 'unsupported_framework',
      source: { file: read.file, fingerprint: read.fingerprint, line: 1 },
      explanation,
    })
  }
  const presentConfigCount = configReads.length + unreadableConfigs.length
  if (presentConfigCount === 0) {
    routeConfig = { pageExtensions: [...DEFAULT_NEXT_PAGE_EXTENSIONS], basePath: '' }
  } else if (unreadableConfigs.length) {
    configIssue = 'next.config could not be read; route names and page extensions were not assumed.'
    for (const read of configReads) addConfigGap(read, configIssue)
  } else if (configReads.length !== 1) {
    configIssue = 'Multiple next.config files exist; route settings were not guessed.'
    for (const read of configReads) addConfigGap(read, configIssue)
  } else if (!configReads[0]!.supported) {
    configIssue = configReads[0]!.file + ' is not a supported Next.js configuration filename.'
    addConfigGap(configReads[0]!, configIssue)
  } else {
    const parsed = parseStaticNextRouteConfig(configReads[0]!.file, configReads[0]!.content)
    if (parsed.config) routeConfig = parsed.config
    else {
      configIssue = parsed.reason || 'next.config route settings are outside the static adapter.'
      addConfigGap(configReads[0]!, configIssue)
    }
  }

  const readSource = (file: string): { content: string; fingerprint: string } | null => {
    try {
      const bytes = fs.readFileSync(path.join(root, ...file.split('/')))
      const fingerprint = blobSha(bytes)
      inputByFile.set(file, { file, state: 'present', fingerprint, purpose: 'Next.js convention entry discovery' })
      return { content: bytes.toString('utf8'), fingerprint }
    } catch { return null }
  }
  const pageExtensions = [...(routeConfig?.pageExtensions || DEFAULT_NEXT_PAGE_EXTENSIONS)]
    .sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
  const pageStem = (leaf: string): string | null => {
    const extension = pageExtensions.find((candidate) => leaf.endsWith('.' + candidate))
    return extension ? leaf.slice(0, -(extension.length + 1)) : null
  }
  const routePath = (segments: string[]): string => {
    const route = segments.length ? '/' + segments.join('/') : '/'
    if (!routeConfig?.basePath) return route
    return route === '/' ? routeConfig.basePath : routeConfig.basePath + route
  }
  const normalizeAppRoute = (parts: string[]): { route: string | null; reason?: string } => {
    const segments: string[] = []
    for (const segment of parts.slice(1, -1)) {
      if (segment.startsWith('@') || segment.startsWith('_')) return { route: null, reason: 'parallel/private route segment ' + segment + ' is outside this adapter' }
      if (segment.startsWith('(')) {
        if (segment.endsWith(')')) continue
        return { route: null, reason: 'intercepting route segment ' + segment + ' is outside this adapter' }
      }
      segments.push(segment)
    }
    return { route: routePath(segments) }
  }
  const pagesRoute = (parts: string[], stem: string): string => {
    const segments = parts.slice(1, -1)
    if (stem !== 'index') segments.push(stem)
    return routePath(segments)
  }
  const addGap = (id: string, source: FlowSource, explanation: string): void => {
    gaps.push({ id, kind: 'unsupported_framework', source, explanation })
  }
  const addTrigger = (kind: 'app_boot' | 'http_route' | 'ui_route', name: string, target: string, nodeId: string, source: FlowSource, relation: string): void => {
    const token = idToken(kind + ':' + nodeId)
    const triggerId = 'trigger:next-' + token
    const factId = 'fact:next-entry:' + token
    triggers.push({ id: triggerId, kind, name, target, entryNodeId: nodeId, factIds: [factId], gapIds: [] })
    facts.push({
      id: factId,
      kind: 'next_convention_entry',
      subjectId: triggerId,
      relation,
      objectArtifact: name,
      objectNodeId: nodeId,
      evidence: {
        class: 'inferred',
        extractor: 'next-app-router@1',
        source,
        explanation: 'The named Next.js convention maps this source location/export to an application entry.',
      },
    })
  }

  for (const node of fileNodes) {
    const parts = node.file.split('/')
    const leaf = parts[parts.length - 1] || ''
    if (!leaf.includes('.')) continue
    const configuredStem = pageStem(leaf)
    const inAppRouter = rootAppActive ? parts[0] === 'app' : parts[0] === 'src' && parts[1] === 'app'
    const appOffset = parts[0] === 'src' ? 1 : 0
    const appParts = appOffset ? parts.slice(1) : parts
    const inPagesRouter = rootPagesActive ? parts[0] === 'pages' : parts[0] === 'src' && parts[1] === 'pages'
    const pageParts = parts[0] === 'src' ? parts.slice(1) : parts
    if (!inAppRouter && !inPagesRouter) continue
    const appPageCandidate = inAppRouter && configuredStem === 'page'
    const appRouteCandidate = inAppRouter && configuredStem === 'route'
    const pagesSpecial = pageParts.length === 2 && (configuredStem === '404' || configuredStem === '500')
    const pagesCandidate = inPagesRouter && configuredStem !== null && !configuredStem.startsWith('_') && !pagesSpecial
    const pagesApiCandidate = pagesCandidate && pageParts[1] === 'api'
    const appCandidate = appPageCandidate || appRouteCandidate
    if (!appCandidate && !pagesCandidate) continue

    if (!routeConfig) {
      if (appRouteCandidate || pagesApiCandidate) httpOmitted++
      else uiOmitted++
      continue
    }

    const sourceRead = readSource(node.file)
    if (!sourceRead) {
      if (appRouteCandidate || pagesApiCandidate) httpOmitted++
      else uiOmitted++
      continue
    }
    const fileSource: FlowSource = { file: node.file, fingerprint: sourceRead.fingerprint, nodeId: node.id, line: node.line }

    if (appCandidate) {
      const normalized = normalizeAppRoute(appParts)
      if (!normalized.route) {
        if (appPageCandidate) uiOmitted++; else httpOmitted++
        addGap('gap:next-route-shape:' + idToken(node.file), fileSource, normalized.reason || 'Unsupported Next.js route shape.')
        continue
      }
      if (appPageCandidate) {
        if (!hasRuntimeDefaultExport(node.file, sourceRead.content)) {
          uiOmitted++
          addGap('gap:next-page-default:' + idToken(node.file), fileSource, 'The Next.js page file has no runtime default export and was not emitted as a UI entry.')
          continue
        }
        addTrigger('ui_route', normalized.route, node.file, node.id, fileSource, 'maps_ui_route')
        continue
      }
      const handlers = (nodesByFile.get(node.file) || []).filter((candidate) => candidate.exported && NEXT_HTTP_METHODS.includes(candidate.name))
        .sort((a, b) => NEXT_HTTP_METHODS.indexOf(a.name) - NEXT_HTTP_METHODS.indexOf(b.name))
      if (!handlers.length) {
        httpOmitted++
        addGap('gap:next-route-method:' + idToken(node.file), fileSource, 'The Next.js route module has no statically extracted HTTP method export.')
        continue
      }
      for (const handler of handlers) {
        const source: FlowSource = { ...fileSource, nodeId: handler.id, line: handler.line, ...(handler.endLine ? { endLine: handler.endLine } : {}) }
        addTrigger('http_route', handler.name + ' ' + normalized.route, node.file + '#' + handler.name, handler.id, source, 'maps_http_method_route')
      }
      continue
    }

    if (pagesCandidate && configuredStem !== null) {
      const route = pagesRoute(pageParts, configuredStem)
      if (!hasRuntimeDefaultExport(node.file, sourceRead.content)) {
        if (pagesApiCandidate) httpOmitted++; else uiOmitted++
        addGap('gap:next-pages-default:' + idToken(node.file), fileSource, 'The Next.js pages-router file has no runtime default export and was omitted.')
        continue
      }
      if (pagesApiCandidate) addTrigger('http_route', 'ANY ' + route, node.file, node.id, fileSource, 'maps_pages_api_route')
      else addTrigger('ui_route', route, node.file, node.id, fileSource, 'maps_ui_route')
    }
  }

  const instrumentationFiles = routeConfig
    ? ['', 'src/'].flatMap((prefix) => pageExtensions.map((extension) => prefix + 'instrumentation.' + extension))
    : [...new Set(fileNodes.map((node) => node.file).filter(isInstrumentationFile))]
      .sort((a, b) => Number(a.startsWith('src/')) - Number(b.startsWith('src/')) || (a < b ? -1 : a > b ? 1 : 0))
  for (const file of instrumentationFiles) {
    const node = fileNodes.find((candidate) => candidate.file === file)
    if (!node) continue
    if (!routeConfig) {
      bootOmitted++
      break
    }
    const sourceRead = readSource(file)
    const register = (nodesByFile.get(file) || []).find((candidate) => candidate.exported && candidate.name === 'register')
    if (!sourceRead || !register) {
      bootOmitted++
      if (sourceRead) addGap('gap:next-instrumentation:' + idToken(file), { file, fingerprint: sourceRead.fingerprint, nodeId: node.id, line: node.line }, 'Next.js instrumentation exists but no static exported register function was extracted.')
      break
    }
    addTrigger('app_boot', 'Next.js instrumentation register', file + '#register', register.id,
      { file, fingerprint: sourceRead.fingerprint, nodeId: register.id, line: register.line, ...(register.endLine ? { endLine: register.endLine } : {}) }, 'maps_instrumentation_register')
    break
  }

  const configScope = routeConfig
    ? (configReads.length ? 'Static next.config pageExtensions/basePath were applied.' : 'Default Next.js page extensions and base path were tracked as absent config inputs.')
    : 'Next.js convention entries were withheld because ' + (configIssue || 'next.config route settings are unknown')
  const reason = configScope + ' App/pages files represented in the structural graph were scanned; rewrites, middleware, proxies and runtime registrations remain outside this adapter.'
  const countKind = (kind: FlowTriggerKind): number => triggers.filter((trigger) => trigger.kind === kind).length
  return {
    extractor,
    inputs: [...inputByFile.values()].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
    triggers: plainSort(triggers),
    facts: plainSort(facts),
    gaps: plainSort(gaps),
    bootCoverage: { status: 'partial', count: countKind('app_boot'), ...(bootOmitted ? { omitted: bootOmitted } : {}), reason },
    httpCoverage: { status: 'partial', count: countKind('http_route'), ...(httpOmitted ? { omitted: httpOmitted } : {}), reason },
    uiCoverage: { status: 'partial', count: countKind('ui_route'), ...(uiOmitted ? { omitted: uiOmitted } : {}), reason },
  }
}

export const buildFlowAtlas = (root: string, graph: Graph): FlowAtlas => {
  if (typeof graph.meta.root !== 'string' || path.resolve(root) !== path.resolve(graph.meta.root)) throw new Error('Flow Atlas evidence root must match webway.json meta.root')
  const packageScan = scanPackageEntries(root, graph)
  const nextScan = scanNextEntries(root, graph)
  const declaredScan = scanDeclaredFlows(root, graph, FLOW_TRIGGER_KINDS)

  const extractors = [packageScan.extractor, nextScan.extractor, declaredScan.extractor].filter((item): item is FlowExtractor => !!item)
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const inputs = [packageScan.input, ...nextScan.inputs, declaredScan.input].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  const triggers = plainSort([...packageScan.triggers, ...nextScan.triggers, ...declaredScan.triggers])
  const facts = plainSort([...packageScan.facts, ...nextScan.facts, ...declaredScan.facts])
  const gaps = plainSort([...packageScan.gaps, ...nextScan.gaps, ...declaredScan.gaps])
  const nativeCoverage = unavailableTriggerCoverage()
  nativeCoverage.cli_command = packageScan.coverage
  nativeCoverage.app_boot = nextScan.bootCoverage
  nativeCoverage.http_route = nextScan.httpCoverage
  nativeCoverage.ui_route = nextScan.uiCoverage
  const triggerKinds = Object.fromEntries(FLOW_TRIGGER_KINDS.map((kind) => [
    kind,
    mergeCoverage([nativeCoverage[kind], declaredScan.coverage.triggerKinds[kind]], triggers.filter((trigger) => trigger.kind === kind).length),
  ])) as Record<FlowTriggerKind, FlowCoverageItem>

  return {
    schemaVersion: FLOW_SCHEMA_VERSION,
    flowContinuityKey: computeFlowContinuityKey(TOOL_DIR),
    graphSchemaVersion: Number(graph.meta.schemaVersion),
    artifactFingerprint: graphArtifactFingerprint(graph),
    builtAt: typeof graph.meta.builtAt === 'string' && Number.isFinite(Date.parse(graph.meta.builtAt)) ? graph.meta.builtAt : new Date(0).toISOString(),
    extractors,
    inputs,
    triggers,
    effects: declaredScan.effects,
    facts,
    flows: declaredScan.flows,
    gaps,
    coverage: {
      triggerKinds,
      effects: declaredScan.coverage.effects,
      flows: declaredScan.coverage.flows,
    },
  }
}

const idsAreUnique = (items: Array<{ id: string }>): boolean => new Set(items.map((item) => item.id)).size === items.length
const isSorted = (items: Array<{ id: string }>): boolean => items.every((item, index) => index === 0 || items[index - 1]!.id < item.id)
const isSafeRelative = (file: string): boolean => !!file && !file.includes('\\') && !path.posix.isAbsolute(file) && !path.win32.isAbsolute(file) && !file.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
const isLowerHex = (value: unknown, length: number): boolean => {
  if (typeof value !== 'string' || value.length !== length) return false
  const chars = '0123456789abcdef'
  for (const char of value) if (!chars.includes(char)) return false
  return true
}

// Runtime validation is intentionally colocated with the model: writers use it before publishing and readers
// use it before trusting the overlay. An invalid overlay degrades to unavailable; it can never poison the graph.
export const validateFlowAtlas = (raw: unknown, graph: Graph): string[] => {
  const errors: string[] = []
  if (!isRecord(raw)) return ['flow atlas is not an object']
  if (raw.schemaVersion !== FLOW_SCHEMA_VERSION) errors.push('flow schemaVersion is ' + String(raw.schemaVersion) + '; expected ' + FLOW_SCHEMA_VERSION)
  if (raw.flowContinuityKey === undefined) errors.push('flowContinuityKey is missing')
  else if (!isLowerHex(raw.flowContinuityKey, 64)) errors.push('flowContinuityKey is malformed')
  if (raw.graphSchemaVersion !== graph.meta.schemaVersion) errors.push('flow graphSchemaVersion does not match webway.json')
  if (!isLowerHex(raw.artifactFingerprint, 64) || raw.artifactFingerprint !== graphArtifactFingerprint(graph)) errors.push('flow artifactFingerprint does not match webway.json')
  if (typeof raw.builtAt !== 'string' || !Number.isFinite(Date.parse(raw.builtAt))) errors.push('builtAt is not an ISO timestamp')

  const arrayKeys = ['extractors', 'inputs', 'triggers', 'effects', 'facts', 'flows', 'gaps']
  for (const key of arrayKeys) if (!Array.isArray(raw[key])) errors.push(key + ' is not an array')
  if (errors.length) return errors

  const atlas = raw as unknown as FlowAtlas
  let malformedItem = false
  for (const key of arrayKeys) {
    const items = raw[key] as unknown[]
    if (!items.every(isRecord)) { errors.push(key + ' contains a non-object item'); malformedItem = true }
  }
  if (malformedItem) return errors

  for (const extractor of atlas.extractors) {
    if (typeof extractor.name !== 'string' || !extractor.name || typeof extractor.version !== 'string' || !extractor.version || !Array.isArray(extractor.capabilities) || !extractor.capabilities.every((capability) => typeof capability === 'string' && !!capability)) errors.push('extractors contains a malformed adapter identity')
  }
  const extractorIds = atlas.extractors.map((extractor) => extractor.name + '@' + extractor.version)
  if (new Set(extractorIds).size !== extractorIds.length) errors.push('extractors contains duplicate adapter identities')
  const declaredExtractors = new Set(extractorIds)
  const inputFiles = new Set<string>()
  for (const input of atlas.inputs) {
    if (typeof input.file !== 'string' || !isSafeRelative(input.file)) errors.push('input has an unsafe or missing file path: ' + String(input.file))
    else if (inputFiles.has(input.file)) errors.push('inputs contains duplicate file ' + input.file)
    else inputFiles.add(input.file)
    if (input.state !== 'present' && input.state !== 'absent') errors.push('input ' + String(input.file) + ' has invalid state ' + String(input.state))
    if (input.state === 'present' && !isGitBlobSha(input.fingerprint)) errors.push('present input ' + String(input.file) + ' has no valid content fingerprint')
    if (input.state === 'absent' && input.fingerprint !== undefined) errors.push('absent input ' + String(input.file) + ' must not carry a fingerprint')
    if (typeof input.purpose !== 'string' || !input.purpose) errors.push('input ' + String(input.file) + ' has no purpose')
  }
  if (!atlas.inputs.every((input, index) => index === 0 || atlas.inputs[index - 1]!.file < input.file)) errors.push('inputs is not canonically sorted by file')

  const groups: Array<[string, Array<{ id: string }>]> = [
    ['triggers', atlas.triggers], ['effects', atlas.effects], ['facts', atlas.facts], ['flows', atlas.flows], ['gaps', atlas.gaps],
  ]
  let malformedId = false
  for (const [name, items] of groups) {
    if (!items.every((item) => typeof item.id === 'string' && !!item.id)) { errors.push(name + ' contains an item without an id'); malformedId = true }
    else {
      if (!idsAreUnique(items)) errors.push(name + ' contains duplicate ids')
      if (!isSorted(items)) errors.push(name + ' is not canonically sorted by id')
    }
  }
  if (malformedId) return errors
  const allIds = groups.flatMap(([, items]) => items.map((item) => item.id))
  if (new Set(allIds).size !== allIds.length) errors.push('ids collide across trigger/effect/fact/flow/gap groups')

  const triggerIds = new Set(atlas.triggers.map((item) => item.id))
  const effectIds = new Set(atlas.effects.map((item) => item.id))
  const factIds = new Set(atlas.facts.map((item) => item.id))
  const gapIds = new Set(atlas.gaps.map((item) => item.id))
  const flowIds = new Set(atlas.flows.map((item) => item.id))
  const nodeIds = new Set(graph.nodes.map((node) => node.id))
  const evidenceClasses = new Set<FlowEvidenceClass>(['exact', 'declared', 'observed', 'inferred', 'unknown'])
  const triggerKinds = new Set<string>(FLOW_TRIGGER_KINDS)
  const gapKinds = new Set(['malformed_declaration', 'outside_project', 'unresolved_structural_target', 'dynamic_dispatch', 'unsupported_framework'])
  const factsById = new Map(atlas.facts.map((fact) => [fact.id, fact]))
  const gapsById = new Map(atlas.gaps.map((gap) => [gap.id, gap]))
  const referencedFacts = new Set<string>()
  const referencedGaps = new Set<string>()
  const uniqueStrings = (values: string[]): boolean => new Set(values).size === values.length
  const factEvidenceClass = (id: string): FlowEvidenceClass | null => {
    const evidence = factsById.get(id)?.evidence
    return isRecord(evidence) && evidenceClasses.has(evidence.class as FlowEvidenceClass) ? evidence.class as FlowEvidenceClass : null
  }
  const checkSource = (label: string, source: unknown): source is FlowSource => {
    if (!isRecord(source)) { errors.push(label + ' has no evidence source'); return false }
    if (typeof source.file !== 'string' || !isSafeRelative(source.file)) errors.push(label + ' has an unsafe source path: ' + String(source.file))
    if (!isGitBlobSha(source.fingerprint)) errors.push(label + ' has an invalid source fingerprint')
    if (source.nodeId !== undefined && (typeof source.nodeId !== 'string' || !nodeIds.has(source.nodeId))) errors.push(label + ' references missing source node ' + String(source.nodeId))
    if (source.line !== undefined && (!Number.isInteger(source.line) || Number(source.line) < 0)) errors.push(label + ' has invalid source line')
    if (source.endLine !== undefined && (!Number.isInteger(source.endLine) || Number(source.endLine) < 0)) errors.push(label + ' has invalid source endLine')
    return true
  }

  for (const trigger of atlas.triggers) {
    if (!triggerKinds.has(trigger.kind)) errors.push('trigger ' + trigger.id + ' has invalid kind ' + String(trigger.kind))
    if (typeof trigger.name !== 'string' || !trigger.name || typeof trigger.target !== 'string' || !trigger.target) errors.push('trigger ' + trigger.id + ' has a missing name/target')
    if (trigger.entryNodeId !== undefined && (typeof trigger.entryNodeId !== 'string' || !nodeIds.has(trigger.entryNodeId))) errors.push('trigger ' + trigger.id + ' references missing node ' + String(trigger.entryNodeId))
    if (!Array.isArray(trigger.factIds) || !trigger.factIds.length) errors.push('trigger ' + trigger.id + ' needs at least one supporting fact')
    else for (const id of trigger.factIds) {
      if (typeof id !== 'string' || !factIds.has(id)) errors.push('trigger ' + trigger.id + ' references missing fact ' + String(id))
      else {
        referencedFacts.add(id)
        if (factsById.get(id)?.subjectId !== trigger.id) errors.push('trigger ' + trigger.id + ' references fact ' + id + ' owned by ' + String(factsById.get(id)?.subjectId))
      }
    }
    if (Array.isArray(trigger.factIds) && !uniqueStrings(trigger.factIds)) errors.push('trigger ' + trigger.id + ' repeats a supporting fact')
    if (Array.isArray(trigger.factIds) && trigger.factIds.length && !trigger.factIds.some((id) => factEvidenceClass(id) !== null && factEvidenceClass(id) !== 'unknown')) errors.push('trigger ' + trigger.id + ' has no non-unknown supporting evidence')
    if (typeof trigger.entryNodeId === 'string' && Array.isArray(trigger.factIds)
      && !trigger.factIds.some((id) => factsById.get(id)?.subjectId === trigger.id && factsById.get(id)?.objectNodeId === trigger.entryNodeId && factEvidenceClass(id) !== null && factEvidenceClass(id) !== 'unknown')) {
      errors.push('trigger ' + trigger.id + ' entryNodeId is not bound by an owned non-unknown supporting fact')
    }
    if (!Array.isArray(trigger.gapIds)) errors.push('trigger ' + trigger.id + ' gapIds is not an array')
    else for (const id of trigger.gapIds) {
      if (typeof id !== 'string' || !gapIds.has(id)) errors.push('trigger ' + trigger.id + ' references missing gap ' + String(id))
      else {
        referencedGaps.add(id)
        if (gapsById.get(id)?.subjectId !== trigger.id) errors.push('trigger ' + trigger.id + ' references gap ' + id + ' owned by ' + String(gapsById.get(id)?.subjectId))
      }
    }
    if (Array.isArray(trigger.gapIds) && !uniqueStrings(trigger.gapIds)) errors.push('trigger ' + trigger.id + ' repeats a gap')
  }
  for (const effect of atlas.effects) {
    if (typeof effect.kind !== 'string' || !effect.kind || typeof effect.name !== 'string' || !effect.name) errors.push('effect ' + effect.id + ' has a missing kind/name')
    if (effect.nodeId !== undefined && (typeof effect.nodeId !== 'string' || !nodeIds.has(effect.nodeId))) errors.push('effect ' + effect.id + ' references missing node ' + String(effect.nodeId))
    if (!Array.isArray(effect.factIds) || !effect.factIds.length) errors.push('effect ' + effect.id + ' needs at least one supporting fact')
    else for (const id of effect.factIds) {
      if (typeof id !== 'string' || !factIds.has(id)) errors.push('effect ' + effect.id + ' references missing fact ' + String(id))
      else {
        referencedFacts.add(id)
        if (factsById.get(id)?.subjectId !== effect.id) errors.push('effect ' + effect.id + ' references fact ' + id + ' owned by ' + String(factsById.get(id)?.subjectId))
      }
    }
    if (Array.isArray(effect.factIds) && !uniqueStrings(effect.factIds)) errors.push('effect ' + effect.id + ' repeats a supporting fact')
    if (Array.isArray(effect.factIds) && effect.factIds.length && !effect.factIds.some((id) => factEvidenceClass(id) !== null && factEvidenceClass(id) !== 'unknown')) errors.push('effect ' + effect.id + ' has no non-unknown supporting evidence')
    if (typeof effect.nodeId === 'string' && Array.isArray(effect.factIds)
      && !effect.factIds.some((id) => factsById.get(id)?.subjectId === effect.id && factsById.get(id)?.objectNodeId === effect.nodeId && factEvidenceClass(id) !== null && factEvidenceClass(id) !== 'unknown')) {
      errors.push('effect ' + effect.id + ' nodeId is not bound by an owned non-unknown supporting fact')
    }
  }
  for (const fact of atlas.facts) {
    if (!triggerIds.has(fact.subjectId) && !effectIds.has(fact.subjectId) && !flowIds.has(fact.subjectId)) errors.push('fact ' + fact.id + ' references missing subject ' + fact.subjectId)
    if (typeof fact.kind !== 'string' || !fact.kind || typeof fact.relation !== 'string' || !fact.relation) errors.push('fact ' + fact.id + ' has a missing kind/relation')
    if (fact.objectNodeId !== undefined && (typeof fact.objectNodeId !== 'string' || !nodeIds.has(fact.objectNodeId))) errors.push('fact ' + fact.id + ' references missing node ' + String(fact.objectNodeId))
    if (!isRecord(fact.evidence) || !evidenceClasses.has(fact.evidence.class) || typeof fact.evidence.extractor !== 'string' || !fact.evidence.extractor || typeof fact.evidence.explanation !== 'string') errors.push('fact ' + fact.id + ' has invalid evidence')
    else {
      if (!declaredExtractors.has(fact.evidence.extractor)) errors.push('fact ' + fact.id + ' names undeclared extractor ' + fact.evidence.extractor)
      checkSource('fact ' + fact.id, fact.evidence.source)
    }
  }
  for (const flow of atlas.flows) {
    if (!triggerIds.has(flow.triggerId)) errors.push('flow ' + flow.id + ' references missing trigger ' + flow.triggerId)
    if (typeof flow.name !== 'string' || !flow.name) errors.push('flow ' + flow.id + ' has no name')
    if (!Array.isArray(flow.terminalEffectIds) || !flow.terminalEffectIds.length) errors.push('flow ' + flow.id + ' has no terminal effect')
    else for (const id of flow.terminalEffectIds) if (typeof id !== 'string' || !effectIds.has(id)) errors.push('flow ' + flow.id + ' references missing effect ' + String(id))
    if (Array.isArray(flow.terminalEffectIds) && !uniqueStrings(flow.terminalEffectIds)) errors.push('flow ' + flow.id + ' repeats a terminal effect')
    if (!Array.isArray(flow.factIds)) errors.push('flow ' + flow.id + ' factIds is not an array')
    else for (const id of flow.factIds) {
      if (typeof id !== 'string' || !factIds.has(id)) errors.push('flow ' + flow.id + ' references missing fact ' + String(id))
      else {
        referencedFacts.add(id)
        if (factsById.get(id)?.subjectId !== flow.id) errors.push('flow ' + flow.id + ' references fact ' + id + ' owned by ' + String(factsById.get(id)?.subjectId))
      }
    }
    if (Array.isArray(flow.factIds) && !uniqueStrings(flow.factIds)) errors.push('flow ' + flow.id + ' repeats a supporting fact')
    const flowTrigger = atlas.triggers.find((trigger) => trigger.id === flow.triggerId)
    const terminalEffects = atlas.effects.filter((effect) => Array.isArray(flow.terminalEffectIds) && flow.terminalEffectIds.includes(effect.id))
    const scopedFactIds = new Set<string>([
      ...(flowTrigger && Array.isArray(flowTrigger.factIds) ? flowTrigger.factIds : []),
      ...terminalEffects.flatMap((effect) => Array.isArray(effect.factIds) ? effect.factIds : []),
      ...(Array.isArray(flow.factIds) ? flow.factIds : []),
    ])
    if (!Array.isArray(flow.steps) || !flow.steps.length) errors.push('flow ' + flow.id + ' needs at least one evidence-backed step')
    else for (const step of flow.steps) {
      if (!isRecord(step)) { errors.push('flow ' + flow.id + ' contains a malformed step'); continue }
      if (typeof step.nodeId !== 'string' || !nodeIds.has(step.nodeId)) errors.push('flow ' + flow.id + ' step references missing node ' + String(step.nodeId))
      if (typeof step.viaFactId !== 'string' || !factIds.has(step.viaFactId)) errors.push('flow ' + flow.id + ' step references missing fact ' + String(step.viaFactId))
      else if (!scopedFactIds.has(step.viaFactId)) errors.push('flow ' + flow.id + ' step uses fact outside its trigger/effect/flow scope: ' + step.viaFactId)
      else if (factsById.get(step.viaFactId)?.objectNodeId !== step.nodeId) errors.push('flow ' + flow.id + ' step node does not match fact ' + step.viaFactId)
      if (!evidenceClasses.has(step.evidence as FlowEvidenceClass)) errors.push('flow ' + flow.id + ' step has invalid evidence ' + String(step.evidence))
      else if (typeof step.viaFactId === 'string' && factsById.has(step.viaFactId) && step.evidence !== factEvidenceClass(step.viaFactId)) errors.push('flow ' + flow.id + ' step evidence disagrees with fact ' + step.viaFactId)
      if (step.evidence === 'unknown') errors.push('flow ' + flow.id + ' step uses unknown evidence; unresolved boundaries belong in gapIds')
      if (typeof step.role !== 'string' || !step.role) errors.push('flow ' + flow.id + ' step has no role')
    }
    if (Array.isArray(flow.steps)) {
      const stepFactIds = flow.steps.filter(isRecord).map((step) => step.viaFactId).filter((id): id is string => typeof id === 'string')
      if (!uniqueStrings(stepFactIds)) errors.push('flow ' + flow.id + ' repeats a step evidence fact')
      if (flow.steps.length) {
        const first = flow.steps[0]
        if (flowTrigger && typeof flowTrigger.entryNodeId !== 'string') errors.push('flow ' + flow.id + ' trigger has no resolved entry node')
        else if (flowTrigger && (!isRecord(first) || first.nodeId !== flowTrigger.entryNodeId)) errors.push('flow ' + flow.id + ' does not start at trigger entryNodeId ' + flowTrigger.entryNodeId)

        const stepNodeIds = new Set(flow.steps.filter(isRecord).map((step) => step.nodeId).filter((id): id is string => typeof id === 'string'))
        const terminalNodeIds: string[] = []
        for (const effect of terminalEffects) {
          if (typeof effect.nodeId !== 'string') errors.push('flow ' + flow.id + ' terminal effect ' + effect.id + ' has no resolved nodeId')
          else {
            terminalNodeIds.push(effect.nodeId)
            if (!stepNodeIds.has(effect.nodeId)) errors.push('flow ' + flow.id + ' does not represent terminal effect node ' + effect.nodeId + ' in its steps')
          }
        }
        const last = flow.steps[flow.steps.length - 1]
        if (terminalNodeIds.length && (!isRecord(last) || typeof last.nodeId !== 'string' || !terminalNodeIds.includes(last.nodeId))) {
          errors.push('flow ' + flow.id + ' last step does not terminate at a terminal effect node')
        }
      }
    }
    if (!Array.isArray(flow.gapIds)) errors.push('flow ' + flow.id + ' gapIds is not an array')
    else for (const id of flow.gapIds) {
      if (typeof id !== 'string' || !gapIds.has(id)) errors.push('flow ' + flow.id + ' references missing gap ' + String(id))
      else {
        referencedGaps.add(id)
        if (gapsById.get(id)?.subjectId !== flow.id) errors.push('flow ' + flow.id + ' references gap ' + id + ' owned by ' + String(gapsById.get(id)?.subjectId))
      }
    }
    if (flow.freshness !== 'fresh' && flow.freshness !== 'stale' && flow.freshness !== 'unknown') errors.push('flow ' + flow.id + ' has invalid freshness ' + String(flow.freshness))
    if (!isRecord(flow.coverage) || !Number.isInteger(flow.coverage.knownSteps) || Number(flow.coverage.knownSteps) < 0 || !Number.isInteger(flow.coverage.inferredSteps) || Number(flow.coverage.inferredSteps) < 0 || !Number.isInteger(flow.coverage.gaps) || Number(flow.coverage.gaps) < 0) {
      errors.push('flow ' + flow.id + ' has malformed coverage counts')
    } else if (Array.isArray(flow.steps) && Array.isArray(flow.gapIds)) {
      const inferredSteps = flow.steps.filter((step) => isRecord(step) && step.evidence === 'inferred').length
      const knownSteps = flow.steps.filter((step) => isRecord(step) && (step.evidence === 'exact' || step.evidence === 'declared' || step.evidence === 'observed')).length
      if (flow.coverage.knownSteps !== knownSteps || flow.coverage.inferredSteps !== inferredSteps || flow.coverage.gaps !== flow.gapIds.length) errors.push('flow ' + flow.id + ' coverage counts do not match its steps/gaps')
    }
  }
  for (const fact of atlas.facts) if (!referencedFacts.has(fact.id)) errors.push('fact ' + fact.id + ' is not listed by its subject')
  for (const gap of atlas.gaps) {
    if (gap.subjectId && !triggerIds.has(gap.subjectId) && !effectIds.has(gap.subjectId) && !factIds.has(gap.subjectId) && !flowIds.has(gap.subjectId)) errors.push('gap ' + gap.id + ' references missing subject ' + gap.subjectId)
    if (!gapKinds.has(gap.kind)) errors.push('gap ' + gap.id + ' has invalid kind ' + String(gap.kind))
    if (typeof gap.explanation !== 'string' || !gap.explanation) errors.push('gap ' + gap.id + ' has no explanation')
    checkSource('gap ' + gap.id, gap.source)
    if (gap.subjectId && triggerIds.has(gap.subjectId) && !referencedGaps.has(gap.id)) errors.push('gap ' + gap.id + ' is not listed by its trigger')
    if (gap.subjectId && flowIds.has(gap.subjectId) && !referencedGaps.has(gap.id)) errors.push('gap ' + gap.id + ' is not listed by its flow')
  }

  const coverageStatuses = new Set<FlowCoverageStatus>(['scanned', 'partial', 'unavailable'])
  const checkCoverage = (label: string, value: unknown, expected: number): void => {
    if (!isRecord(value) || !coverageStatuses.has(value.status as FlowCoverageStatus)) { errors.push(label + ' coverage is missing or malformed'); return }
    const status = value.status as FlowCoverageStatus
    if (status === 'unavailable') {
      if (expected !== 0) errors.push(label + ' unavailable coverage contradicts emitted facts')
      if (value.count !== undefined) errors.push(label + ' unavailable coverage must not claim a count')
      if (value.omitted !== undefined) errors.push(label + ' unavailable coverage must not claim omitted entries')
      if (typeof value.reason !== 'string' || !value.reason.trim()) errors.push(label + ' unavailable coverage must explain why')
    } else {
      if (!Number.isInteger(value.count) || Number(value.count) < 0 || Number(value.count) !== expected) errors.push(label + ' coverage count does not match emitted facts')
      if (status === 'partial' && (typeof value.reason !== 'string' || !value.reason.trim())) errors.push(label + ' partial coverage must explain its boundary')
      if (status === 'scanned' && value.omitted !== undefined) errors.push(label + ' scanned coverage must not claim omitted entries')
    }
    if (value.omitted !== undefined && (!Number.isInteger(value.omitted) || Number(value.omitted) < 0)) errors.push(label + ' coverage has an invalid omitted count')
    if (value.reason !== undefined && (typeof value.reason !== 'string' || !value.reason.trim())) errors.push(label + ' coverage reason is empty or malformed')
  }
  if (!isRecord(atlas.coverage) || !isRecord(atlas.coverage.triggerKinds)) errors.push('coverage.triggerKinds is missing or malformed')
  else {
    for (const kind of Object.keys(atlas.coverage.triggerKinds)) if (!FLOW_TRIGGER_KINDS.includes(kind as FlowTriggerKind)) errors.push('coverage.triggerKinds contains unknown kind ' + kind)
    for (const kind of FLOW_TRIGGER_KINDS) checkCoverage('trigger ' + kind, atlas.coverage.triggerKinds[kind], atlas.triggers.filter((trigger) => trigger.kind === kind).length)
  }
  if (isRecord(atlas.coverage)) {
    checkCoverage('effects', atlas.coverage.effects, atlas.effects.length)
    checkCoverage('flows', atlas.coverage.flows, atlas.flows.length)
  }
  return errors
}

const writeAtomic = (target: string, data: string): void => {
  const tmp = target + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, target)
}

export const writeFlowAtlas = (root: string, graph: Graph, outDir: string): FlowAtlas => {
  const atlas = buildFlowAtlas(root, graph)
  const errors = validateFlowAtlas(atlas, graph)
  if (errors.length) throw new Error('Flow Atlas validation failed: ' + errors.join('; '))
  writeAtomic(path.join(outDir, FLOW_JSON), JSON.stringify(atlas))
  return atlas
}

export type FlowLoadResult =
  | { status: 'available'; atlas: FlowAtlas }
  | { status: 'unavailable' | 'invalid' | 'stale'; reason: string }

export const loadFlowAtlas = (artifactRoot: string, graph: Graph, evidenceRoot?: string): FlowLoadResult => {
  const target = flowJsonPath(artifactRoot)
  if (!fs.existsSync(target)) return { status: 'unavailable', reason: 'flow.json is absent; rebuild with a Flow Atlas-capable Webway version.' }
  let raw: unknown
  try { raw = JSON.parse(fs.readFileSync(target, 'utf8')) } catch (error) {
    return { status: 'invalid', reason: 'flow.json is unreadable: ' + (error instanceof Error ? error.message : String(error)) }
  }
  let currentContinuityKey: string
  try { currentContinuityKey = computeFlowContinuityKey(TOOL_DIR) } catch (error) {
    return { status: 'invalid', reason: 'Flow Atlas rule continuity could not be verified: ' + (error instanceof Error ? error.message : String(error)) }
  }
  // A pre-continuity v1 overlay is structurally checkable but not trustworthy under the current rules. Inject
  // only the missing key for validation so malformed legacy data is still invalid rather than merely stale.
  if (isRecord(raw) && raw.flowContinuityKey === undefined) {
    const legacyErrors = validateFlowAtlas({ ...raw, flowContinuityKey: currentContinuityKey }, graph)
    if (legacyErrors.length) return { status: 'invalid', reason: legacyErrors.join('; ') }
    return { status: 'stale', reason: 'flow.json predates Flow Atlas rule continuity; rebuild before trusting application entries.' }
  }
  const errors = validateFlowAtlas(raw, graph)
  if (errors.length) return { status: 'invalid', reason: errors.join('; ') }
  const atlas = raw as FlowAtlas
  if (atlas.flowContinuityKey !== currentContinuityKey) return { status: 'stale', reason: 'Flow Atlas extraction rules changed after flow.json was built; rebuild before trusting application entries.' }
  const sourceRoot = path.resolve(evidenceRoot ?? (typeof graph.meta.root === 'string' ? graph.meta.root : artifactRoot))
  const sourcePrefix = sourceRoot.endsWith(path.sep) ? sourceRoot : sourceRoot + path.sep
  const sourcePath = (file: string): string | null => {
    const absolute = path.resolve(sourceRoot, ...file.split('/'))
    return absolute.startsWith(sourcePrefix) ? absolute : null
  }

  // Inputs include absent files: "scanned, zero" remains trustworthy only while the file stays absent/unchanged.
  // This closes the add-first-declaration case that fact-only freshness cannot see (zero facts have no sources).
  for (const input of atlas.inputs) {
    const absolute = sourcePath(input.file)
    if (!absolute) return { status: 'invalid', reason: 'flow input escapes the evidence root: ' + input.file }
    if (input.state === 'absent') {
      if (fs.existsSync(absolute)) return { status: 'stale', reason: input.file + ' appeared after flow.json was built; rebuild before trusting application entries.' }
      continue
    }
    try {
      if (blobSha(fs.readFileSync(absolute)) !== input.fingerprint) return { status: 'stale', reason: input.file + ' changed after flow.json was built; rebuild before trusting application entries.' }
    } catch {
      return { status: 'stale', reason: input.file + ' is missing or unreadable; rebuild before trusting application entries.' }
    }
  }

  // Package/config declarations can shape flows without shaping the structural graph. Re-hash evidence sources
  // too, including future adapter sources not yet promoted to top-level discovery inputs.
  const sources = new Map<string, string>()
  for (const fact of atlas.facts) {
    const previous = sources.get(fact.evidence.source.file)
    if (previous && previous !== fact.evidence.source.fingerprint) return { status: 'invalid', reason: 'flow evidence carries conflicting fingerprints for ' + fact.evidence.source.file }
    sources.set(fact.evidence.source.file, fact.evidence.source.fingerprint)
  }
  for (const gap of atlas.gaps) {
    const previous = sources.get(gap.source.file)
    if (previous && previous !== gap.source.fingerprint) return { status: 'invalid', reason: 'flow evidence carries conflicting fingerprints for ' + gap.source.file }
    sources.set(gap.source.file, gap.source.fingerprint)
  }
  for (const [file, expected] of sources) {
    const absolute = sourcePath(file)
    if (!absolute) return { status: 'invalid', reason: 'flow evidence source escapes the evidence root: ' + file }
    try {
      if (blobSha(fs.readFileSync(absolute)) !== expected) return { status: 'stale', reason: file + ' changed after flow.json was built; rebuild before trusting application entries.' }
    } catch {
      return { status: 'stale', reason: file + ' is missing or unreadable; rebuild before trusting application entries.' }
    }
  }
  return { status: 'available', atlas }
}
