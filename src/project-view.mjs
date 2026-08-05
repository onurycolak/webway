// Human-scale read model for the offline viewer.
// Structural imports and semantic Flow Atlas facts stay separate: this module aggregates evidence,
// but never promotes an import into a runtime step or turns unavailable coverage into zero.

const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

const pathPartsOf = (file) => String(file || '').split('/').filter(Boolean)
const baseAreaOf = (file) => {
  const parts = pathPartsOf(file)
  const dirs = parts.slice(0, -1)
  if (!dirs.length) return 'root · direct files'
  if (dirs.length === 1) return dirs[0] + ' · direct files'
  return dirs[0] + '/' + dirs[1]
}

const triggerLabels = new Map([
  ['app_boot', 'Application boot'], ['http_route', 'HTTP route'], ['ui_route', 'UI route'],
  ['cli_command', 'CLI command'], ['schedule', 'Schedule'], ['queue_consumer', 'Queue consumer'],
  ['event_handler', 'Event handler'], ['webhook', 'Webhook'], ['ci_job', 'CI job'],
])

const coverageStatus = (value) => record(value) && typeof value.status === 'string' ? value.status : 'unavailable'
const toolingRoots = new Set(['bench', 'benchmark', 'scripts', 'tools', 'test', 'tests', 'fixtures', 'examples'])
const scopeOf = (file) => toolingRoots.has(String(file || '').split('/')[0]) ? 'tooling' : 'application'

export const buildProjectViewModel = (graph, flow) => {
  const nodes = Array.isArray(graph && graph.nodes) ? graph.nodes : []
  const rawEdges = Array.isArray(graph && graph.edges) ? graph.edges : []
  const byId = new Map(nodes.filter(record).map((node) => [node.id, node]))
  const atlas = record(flow) && flow.schemaVersion === 1 ? flow : null
  const edgeByKey = new Map()
  for (const edge of rawEdges.filter(record)) {
    const key = edge.from + '>' + edge.to + '|' + edge.kind
    const previous = edgeByKey.get(key)
    if (!previous) edgeByKey.set(key, { ...edge })
    else {
      if (previous.confidence !== 'exact' && edge.confidence === 'exact') previous.confidence = 'exact'
      if (!edge.typeOnly) delete previous.typeOnly
    }
  }
  const edges = [...edgeByKey.values()]
  const codeFiles = nodes.filter((node) => record(node) && node.kind === 'file' && !node.isTest)
  const testFiles = nodes.filter((node) => record(node) && (node.kind === 'test' || node.isTest))
  const baseAreaByFile = new Map(codeFiles.map((node) => [node.file, baseAreaOf(node.file)]))
  const baseAreaCounts = new Map()
  for (const name of baseAreaByFile.values()) baseAreaCounts.set(name, (baseAreaCounts.get(name) || 0) + 1)
  const expandedAreaByFile = new Map(codeFiles.map((node) => {
    const base = baseAreaByFile.get(node.file)
    const parts = pathPartsOf(node.file)
    const dirs = parts.slice(0, -1)
    const expanded = (baseAreaCounts.get(base) || 0) > 60 && dirs.length >= 3 ? dirs.slice(0, 3).join('/') : base
    return [node.file, expanded]
  }))
  const areaByFile = expandedAreaByFile
  const functionsWithoutSymbolTestsByFile = new Map()

  for (const node of nodes) {
    if (!record(node) || node.kind !== 'function' || !node.exported || node.testedHow === 'symbol') continue
    functionsWithoutSymbolTestsByFile.set(node.file, (functionsWithoutSymbolTestsByFile.get(node.file) || 0) + 1)
  }

  const incomingFiles = new Map()
  for (const edge of edges) {
    if (!record(edge)) continue
    const from = byId.get(edge.from)
    const to = byId.get(edge.to)
    if (!from || !to || from.isTest || from.file === to.file) continue
    const incoming = incomingFiles.get(to.file) || new Map()
    const previous = incoming.get(from.file)
    if (!previous || (previous !== 'exact' && edge.confidence === 'exact')) incoming.set(from.file, edge.confidence === 'exact' ? 'exact' : 'inferred')
    incomingFiles.set(to.file, incoming)
  }

  const areas = new Map()
  for (const node of codeFiles) {
    const name = areaByFile.get(node.file)
    if (!areas.has(name)) {
      areas.set(name, {
        id: name,
        name,
        files: [],
        fileCount: 0,
        testedFiles: 0,
        untestedFiles: 0,
        functionsWithoutSymbolTests: 0,
        entryCount: 0,
        internalImports: 0,
        testEdges: 0,
        testFiles: 0,
        dependsOn: [],
        usedBy: [],
      })
    }
    const area = areas.get(name)
    const functionsWithoutSymbolTests = functionsWithoutSymbolTestsByFile.get(node.file) || 0
    const incoming = incomingFiles.get(node.file) || new Map()
    const directDependents = incoming.size
    const possibleDependents = [...incoming.values()].filter((confidence) => confidence !== 'exact').length
    area.fileCount++
    area.functionsWithoutSymbolTests += functionsWithoutSymbolTests
    if (node.testedHow === 'none') area.untestedFiles++
    else area.testedFiles++
    area.files.push({
      id: node.id,
      name: node.name,
      file: node.file,
      testedHow: node.testedHow,
      directDependents,
      possibleDependents,
      functionsWithoutSymbolTests,
      scope: scopeOf(node.file),
    })
  }

  const importPairs = new Map()
  for (const edge of edges) {
    if (!record(edge) || edge.kind !== 'imports') continue
    const from = byId.get(edge.from)
    const to = byId.get(edge.to)
    if (!from || !to || from.isTest || to.isTest || from.file === to.file) continue
    const fromArea = areaByFile.get(from.file)
    const toArea = areaByFile.get(to.file)
    if (!fromArea || !toArea) continue
    if (fromArea === toArea) {
      areas.get(fromArea).internalImports++
      continue
    }
    const key = from.file + '>' + to.file
    const previous = importPairs.get(key)
    if (!previous || (previous.confidence !== 'exact' && edge.confidence === 'exact')) {
      importPairs.set(key, {
        fromArea,
        toArea,
        fromFile: from.file,
        toFile: to.file,
        typeOnly: !!edge.typeOnly,
        confidence: edge.confidence === 'exact' ? 'exact' : 'inferred',
      })
    } else if (previous.typeOnly && !edge.typeOnly) previous.typeOnly = false
  }

  const relationships = new Map()
  for (const pair of importPairs.values()) {
    const key = pair.fromArea + '>' + pair.toArea
    if (!relationships.has(key)) {
      relationships.set(key, {
        from: pair.fromArea,
        to: pair.toArea,
        count: 0,
        sourceFiles: new Set(),
        targetFiles: new Set(),
        typeOnly: 0,
        exact: 0,
        inferred: 0,
        pairs: [],
      })
    }
    const relation = relationships.get(key)
    relation.count++
    relation.sourceFiles.add(pair.fromFile)
    relation.targetFiles.add(pair.toFile)
    if (pair.typeOnly) relation.typeOnly++
    relation[pair.confidence]++
    relation.pairs.push({ from: pair.fromFile, to: pair.toFile, typeOnly: pair.typeOnly, confidence: pair.confidence })
  }

  const publicRelations = [...relationships.values()].map((relation) => ({
    from: relation.from,
    to: relation.to,
    count: relation.count,
    sourceFiles: relation.sourceFiles.size,
    targetFiles: relation.targetFiles.size,
    typeOnly: relation.typeOnly,
    exact: relation.exact,
    inferred: relation.inferred,
    pairs: relation.pairs.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
  })).sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))

  for (const relation of publicRelations) {
    areas.get(relation.from).dependsOn.push(relation)
    areas.get(relation.to).usedBy.push(relation)
  }

  const testTargetsByArea = new Map()
  for (const edge of edges) {
    if (!record(edge) || edge.kind !== 'tests') continue
    const from = byId.get(edge.from)
    const to = byId.get(edge.to)
    if (!from || !to || !from.isTest) continue
    const areaName = areaByFile.get(to.file)
    if (!areaName) continue
    const row = testTargetsByArea.get(areaName) || { edges: 0, tests: new Set() }
    row.edges++
    row.tests.add(from.file)
    testTargetsByArea.set(areaName, row)
  }

  const areaRows = [...areas.values()]
  for (const area of areaRows) {
    const test = testTargetsByArea.get(area.name)
    area.testEdges = test ? test.edges : 0
    area.testFiles = test ? test.tests.size : 0
    area.dependsOn.sort((a, b) => b.count - a.count || a.to.localeCompare(b.to))
    area.usedBy.sort((a, b) => b.count - a.count || a.from.localeCompare(b.from))
    area.files.sort((a, b) => b.directDependents - a.directDependents || b.functionsWithoutSymbolTests - a.functionsWithoutSymbolTests || a.file.localeCompare(b.file))
  }
  areaRows.sort((a, b) => (b.usedBy.length + b.dependsOn.length) - (a.usedBy.length + a.dependsOn.length) || b.fileCount - a.fileCount || a.name.localeCompare(b.name))

  const risks = areaRows.flatMap((area) => area.files.map((file) => ({ ...file, area: area.name })))
    .filter((file) => file.testedHow === 'none' || file.functionsWithoutSymbolTests > 0)
    .sort((a, b) => b.directDependents - a.directDependents || b.functionsWithoutSymbolTests - a.functionsWithoutSymbolTests || a.file.localeCompare(b.file))

  const facts = atlas && Array.isArray(atlas.facts) ? atlas.facts.filter(record) : []
  const factsById = new Map(facts.map((fact) => [fact.id, fact]))
  const triggers = atlas && Array.isArray(atlas.triggers) ? atlas.triggers.filter(record) : []
  const entries = triggers.map((trigger) => {
    const evidence = (Array.isArray(trigger.factIds) ? trigger.factIds : []).map((id) => factsById.get(id)).filter(Boolean)
      .map((fact) => record(fact.evidence) && typeof fact.evidence.class === 'string' ? fact.evidence.class : 'unknown')
    return {
      id: trigger.id,
      kind: trigger.kind,
      kindLabel: triggerLabels.get(trigger.kind) || String(trigger.kind || 'Entry point'),
      name: typeof trigger.name === 'string' ? trigger.name : String(trigger.id || 'Unnamed entry'),
      target: typeof trigger.target === 'string' ? trigger.target : 'target unavailable',
      entryNodeId: typeof trigger.entryNodeId === 'string' && byId.has(trigger.entryNodeId) ? trigger.entryNodeId : null,
      evidence: [...new Set(evidence.length ? evidence : ['unknown'])],
      gaps: Array.isArray(trigger.gapIds) ? trigger.gapIds.length : 0,
    }
  })

  const effects = atlas && Array.isArray(atlas.effects) ? atlas.effects.filter(record) : []
  const flows = atlas && Array.isArray(atlas.flows) ? atlas.flows.filter(record) : []
  const triggerCoverage = atlas && record(atlas.coverage) && record(atlas.coverage.triggerKinds) ? atlas.coverage.triggerKinds : {}
  const scannedKinds = []
  const partialKinds = []
  const unavailableKinds = []
  for (const [kind, label] of triggerLabels) {
    const status = coverageStatus(triggerCoverage[kind])
    if (status === 'scanned') scannedKinds.push(label)
    else if (status === 'partial') partialKinds.push(label)
    else unavailableKinds.push(label)
  }

  const entryAreas = new Map()
  for (const entry of entries) {
    const node = entry.entryNodeId ? byId.get(entry.entryNodeId) : null
    const area = node ? areaByFile.get(node.file) : null
    if (area) entryAreas.set(area, (entryAreas.get(area) || 0) + 1)
  }
  for (const area of areaRows) area.entryCount = entryAreas.get(area.id) || 0
  const selectedArea = [...entryAreas].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || (areaRows[0] ? areaRows[0].id : null)
  if (selectedArea) {
    const selectedIndex = areaRows.findIndex((area) => area.id === selectedArea)
    if (selectedIndex > 0) areaRows.unshift(...areaRows.splice(selectedIndex, 1))
  }
  const PRIMARY_AREA_LIMIT = 16
  const primaryAreaIds = [...areaRows].sort((a, b) => b.entryCount - a.entryCount
    || (b.usedBy.length + b.dependsOn.length) - (a.usedBy.length + a.dependsOn.length)
    || b.fileCount - a.fileCount || a.name.localeCompare(b.name)).slice(0, PRIMARY_AREA_LIMIT).map((area) => area.id)
  return {
    summary: {
      codeFiles: codeFiles.length,
      testFiles: testFiles.length,
      areas: areaRows.length,
      primaryAreas: primaryAreaIds.length,
      hiddenAreas: Math.max(0, areaRows.length - primaryAreaIds.length),
      imports: importPairs.size,
      areaRelationships: publicRelations.length,
    },
    entries,
    effects,
    flows,
    areas: areaRows,
    primaryAreaIds,
    relationships: publicRelations,
    risks,
    selectedArea,
    knowledge: {
      scannedKinds,
      partialKinds,
      unavailableKinds,
      effects: atlas && record(atlas.coverage) ? coverageStatus(atlas.coverage.effects) : 'unavailable',
      flows: atlas && record(atlas.coverage) ? coverageStatus(atlas.coverage.flows) : 'unavailable',
    },
  }
}
