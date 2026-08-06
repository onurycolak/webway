#!/usr/bin/env node
// Corpus repository fetcher + offline structural checker.
//   fetch mode (network): clone each pinned_public task at its pin into benchmark-work/,
//     verify the commit, strip .git, apply the mutation script, hash the tree.
//   --check mode (offline): validate corpus.json and every task manifest
//     structurally with no network access.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { canonicalJson, sha256Bytes, sha256File, treeSnapshot } from '../../core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_CORPUS_DIR = path.join(HERE, '..')
const DEFAULT_WORK_DIR = path.join(HERE, '..', '..', '..', 'benchmark-work')
const GIT_TIMEOUT_MS = 300000
// A mutation script may build a kill matrix (tests x mutants of single-file suite runs), not just edit files.
const MUTATE_TIMEOUT_MS = 1800000
const INSTALL_TIMEOUT_MS = 600000

export const CORPUS_TASK_IDS_SEPARATOR = '::'
export const REQUIRED_GATE_KINDS = ['task_specific', 'regression', 'static', 'invariant']
export const PRODUCT_ARTIFACT_IGNORE = ['.webway/', '.graphify/', '.claude/', 'AGENTS.md', 'CLAUDE.md', '.gitignore']
export const TEMPLATE_TREE_DIRECTORY = 'template'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value >= 1

const isLowercaseHex = (value, length) => {
  if (typeof value !== 'string' || value.length !== length) return false
  const alphabet = '0123456789abcdef'
  return [...value].every((char) => alphabet.includes(char))
}

// a task-relative path must stay inside the task directory: sealed inputs may not reach out of tree
const containedPath = (root, relative) => {
  if (!isNonEmptyString(relative) || path.isAbsolute(relative)) return null
  const resolved = path.resolve(root, relative)
  return resolved === root || resolved.startsWith(root + path.sep) ? resolved : null
}

export const taskDirectory = (corpusDir, id) => path.join(corpusDir, 'tasks', id)
export const templateTreeRoot = (corpusDir, id) => path.join(taskDirectory(corpusDir, id), TEMPLATE_TREE_DIRECTORY)

export const loadCorpusIndex = (corpusDir) => {
  const issues = []
  const push = (at, message) => issues.push({ path: at, message })
  const file = path.join(corpusDir, 'corpus.json')
  let index = null
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    push('corpus.json', 'missing or unreadable at ' + file)
    return { index, issues }
  }
  try {
    index = JSON.parse(raw)
  } catch (error) {
    push('corpus.json', 'invalid JSON: ' + (error instanceof Error ? error.message : String(error)))
    return { index: null, issues }
  }
  if (!isPlainObject(index)) {
    push('corpus.json', 'must be an object')
    return { index: null, issues }
  }
  if (index.corpus_schema !== 1) push('corpus.json:corpus_schema', 'must equal 1')
  if (index.status !== 'unsealed_candidate') push('corpus.json:status', 'must equal unsealed_candidate')
  if (!Array.isArray(index.tasks) || index.tasks.length === 0) {
    push('corpus.json:tasks', 'must be a non-empty array of task ids')
  } else {
    const seen = new Set()
    for (let i = 0; i < index.tasks.length; i++) {
      const id = index.tasks[i]
      const at = 'corpus.json:tasks[' + i + ']'
      if (!isNonEmptyString(id) || id.includes(CORPUS_TASK_IDS_SEPARATOR) || id.includes('/') || id.includes('\\') || id === '.' || id === '..') {
        push(at, 'must be a plain task id without path separators or the reserved :: separator')
        continue
      }
      if (seen.has(id)) push(at, 'must be unique')
      seen.add(id)
    }
  }
  const ignore = index.product_artifact_ignore
  const frozen = PRODUCT_ARTIFACT_IGNORE
  const matchesFrozen = Array.isArray(ignore) && ignore.length === frozen.length && frozen.every((value, i) => ignore[i] === value)
  if (!matchesFrozen) push('corpus.json:product_artifact_ignore', 'must equal the frozen list ' + JSON.stringify(frozen))
  return { index, issues }
}

export const validateTaskManifest = (corpusDir, id) => {
  const issues = []
  const push = (at, message) => issues.push({ path: at, message })
  const root = taskDirectory(corpusDir, id)
  const file = path.join(root, 'task.json')
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    push('tasks/' + id, 'task directory is missing')
    return issues
  }
  let task
  try {
    task = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    push('task.json', 'missing or invalid JSON: ' + (error instanceof Error ? error.message : String(error)))
    return issues
  }
  if (!isPlainObject(task)) {
    push('task.json', 'must be an object')
    return issues
  }
  if (task.task_schema !== 1) push('task_schema', 'must equal 1')
  if (task.id !== id) push('id', 'must equal the task directory name ' + id)
  if (task.status !== 'unsealed_candidate') push('status', 'must equal unsealed_candidate')
  for (const key of ['kind', 'family', 'regime']) {
    if (!isNonEmptyString(task[key])) push(key, 'must be a non-empty string')
  }
  if (!Array.isArray(task.surfaces) || task.surfaces.length === 0 || task.surfaces.some((value) => !isNonEmptyString(value))) {
    push('surfaces', 'must be a non-empty array of non-empty strings')
  } else if (new Set(task.surfaces).size !== task.surfaces.length) {
    push('surfaces', 'entries must be unique')
  }

  const repository = task.repository
  if (!isPlainObject(repository)) {
    push('repository', 'must be an object')
  } else {
    const source = repository.source
    if (source !== 'template' && source !== 'pinned_public') push('repository.source', 'must be template or pinned_public')
    if (source === 'template') {
      if (repository.origin !== null) push('repository.origin', 'must be null for template repositories')
      if (repository.pin_commit !== null) push('repository.pin_commit', 'must be null for template repositories')
    }
    if (source === 'pinned_public') {
      if (!isNonEmptyString(repository.origin)) push('repository.origin', 'must be a non-empty clone URL')
      // an unsealed candidate may defer the pin; --check accepts null, the fetch step below demands a real commit
      if (repository.pin_commit !== null && !isLowercaseHex(repository.pin_commit, 40)) push('repository.pin_commit', 'must be null or a 40-character lowercase hex commit')
    }
    if (!isNonEmptyString(repository.license)) push('repository.license', 'must be a non-empty string')
    if (!isNonEmptyString(repository.ecosystem)) push('repository.ecosystem', 'must be a non-empty string')
    if (!isNonEmptyString(repository.dependency_lock_path)) push('repository.dependency_lock_path', 'must be a non-empty string')
    if (!Object.prototype.hasOwnProperty.call(repository, 'mutation_script')) {
      push('repository.mutation_script', 'must be present (string or null)')
    } else if (repository.mutation_script !== null) {
      const resolved = containedPath(root, repository.mutation_script)
      if (resolved === null) push('repository.mutation_script', 'must be a task-relative path inside the task directory')
      else if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) push('repository.mutation_script', 'file is missing: ' + repository.mutation_script)
    }
    if (!Object.prototype.hasOwnProperty.call(repository, 'mutation_seed')) {
      push('repository.mutation_seed', 'must be present (string, integer, or null)')
    } else if (repository.mutation_seed !== null && !isNonEmptyString(repository.mutation_seed) && !Number.isSafeInteger(repository.mutation_seed)) {
      push('repository.mutation_seed', 'must be a non-empty string, a safe integer, or null')
    } else if (repository.mutation_seed !== null && repository.mutation_script === null) {
      push('repository.mutation_seed', 'must be null when mutation_script is null')
    }

    if (source === 'template') {
      const tree = templateTreeRoot(corpusDir, id)
      if (!fs.existsSync(tree) || !fs.statSync(tree).isDirectory()) {
        push('repository', 'template tasks must ship their tree at ' + TEMPLATE_TREE_DIRECTORY + '/')
      } else {
        if (isNonEmptyString(repository.dependency_lock_path)) {
          const lock = containedPath(tree, repository.dependency_lock_path)
          if (lock === null || !fs.existsSync(lock) || !fs.statSync(lock).isFile()) {
            push('repository.dependency_lock_path', 'lock file is missing inside the template tree: ' + repository.dependency_lock_path)
          }
        }
        const irregular = treeSnapshot(tree).filter((entry) => entry.type === 'symlink' || entry.type === 'special')
        if (irregular.length > 0) push('repository', 'template tree contains symlinks or special files: ' + irregular.map((entry) => entry.path).join(', '))
      }
    }
  }

  for (const key of ['prompt_path', 'evaluator_path']) {
    const value = task[key]
    if (!isNonEmptyString(value)) {
      push(key, 'must be a non-empty task-relative path')
      continue
    }
    const resolved = containedPath(root, value)
    if (resolved === null) push(key, 'must stay inside the task directory')
    else if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) push(key, 'file is missing: ' + value)
  }

  const gates = task.required_gates
  if (!Array.isArray(gates) || gates.length !== REQUIRED_GATE_KINDS.length) {
    push('required_gates', 'must contain exactly ' + REQUIRED_GATE_KINDS.length + ' gates')
  } else {
    const ids = new Set()
    const kinds = []
    for (let i = 0; i < gates.length; i++) {
      const gate = gates[i]
      const at = 'required_gates[' + i + ']'
      if (!isPlainObject(gate)) {
        push(at, 'must be an object')
        continue
      }
      if (!isNonEmptyString(gate.id) || gate.id.includes(CORPUS_TASK_IDS_SEPARATOR)) push(at + '.id', 'must be a non-empty id without ::')
      else if (ids.has(gate.id)) push(at + '.id', 'must be unique')
      else ids.add(gate.id)
      if (!isNonEmptyString(gate.kind)) push(at + '.kind', 'must be a non-empty string')
      else kinds.push(gate.kind)
    }
    const sortedKinds = [...kinds].sort()
    const sortedRequired = [...REQUIRED_GATE_KINDS].sort()
    if (sortedKinds.length !== sortedRequired.length || sortedRequired.some((value, i) => sortedKinds[i] !== value)) {
      push('required_gates', 'kinds must be exactly ' + REQUIRED_GATE_KINDS.join(', '))
    }
  }

  // Optional post-index drift (matrix row 4): the runner applies this script to the working repo
  // AFTER every arm builds its index, so any index is equally stale across treatments.
  if (task.drift !== undefined && task.drift !== null) {
    if (!isPlainObject(task.drift)) {
      push('drift', 'must be an object when present')
    } else {
      const script = isNonEmptyString(task.drift.script) ? containedPath(root, task.drift.script) : null
      if (script === null) push('drift.script', 'must be a task-relative path inside the task directory')
      else if (!fs.existsSync(script) || !fs.statSync(script).isFile()) push('drift.script', 'file is missing: ' + task.drift.script)
      if (!isNonEmptyString(task.drift.seed)) push('drift.seed', 'must be a non-empty string')
    }
  }

  if (!isPlainObject(task.budgets)) {
    push('budgets', 'must be an object')
  } else {
    for (const key of ['gross_tokens', 'wall_ms', 'tool_calls', 'tool_output_bytes']) {
      if (!isPositiveInteger(task.budgets[key])) push('budgets.' + key, 'must be a safe integer >= 1')
    }
  }
  if (typeof task.notes !== 'string') push('notes', 'must be a string')
  return issues
}

export const readTaskManifest = (corpusDir, id) => JSON.parse(fs.readFileSync(path.join(taskDirectory(corpusDir, id), 'task.json'), 'utf8'))

const listTaskDirectories = (corpusDir) => {
  const root = path.join(corpusDir, 'tasks')
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root).filter((name) => !name.startsWith('.') && fs.statSync(path.join(root, name)).isDirectory()).sort()
}

const runCheck = (corpusDir) => {
  const lines = []
  let failures = 0
  const { index, issues } = loadCorpusIndex(corpusDir)
  if (issues.length > 0) {
    failures += 1
    lines.push('FAIL corpus index')
    for (const issue of issues) lines.push('  - ' + issue.path + ': ' + issue.message)
  } else {
    lines.push('ok corpus index (' + index.tasks.length + ' task(s) listed)')
  }
  const listed = index && Array.isArray(index.tasks) ? index.tasks.filter(isNonEmptyString) : []
  for (const id of listed) {
    const taskIssues = validateTaskManifest(corpusDir, id)
    if (taskIssues.length === 0) {
      lines.push('ok ' + id)
    } else {
      failures += 1
      lines.push('FAIL ' + id)
      for (const issue of taskIssues) lines.push('  - ' + issue.path + ': ' + issue.message)
    }
  }
  for (const orphan of listTaskDirectories(corpusDir)) {
    if (!listed.includes(orphan)) {
      failures += 1
      lines.push('FAIL ' + orphan + ': task directory exists but is not listed in corpus.json')
    }
  }
  lines.push('corpus check: ' + listed.length + ' listed task(s), ' + failures + ' failure(s), network used: none')
  process.stdout.write(lines.join('\n') + '\n')
  return failures === 0 ? 0 : 1
}

const run = (argv, options) => spawnSync(argv[0], argv.slice(1), { shell: false, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL', ...options })

const commandAvailable = (argv) => {
  const probe = run(argv, { stdio: 'ignore' })
  return probe.error === undefined && probe.status === 0
}

const firstLine = (value) => String(value ?? '').split('\n')[0]

// Remove every symlink under a directory tree (npm's .bin launchers, nested or top-level).
const stripSymlinks = (root) => {
  if (!fs.existsSync(root)) return
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, entry.name)
    if (entry.isSymbolicLink()) fs.rmSync(abs, { force: true })
    else if (entry.isDirectory()) stripSymlinks(abs)
  }
}
// Failure detail wants the LAST line: fail() writes its message immediately before exiting, so
// earlier stderr lines are progress notes that would mask the real error.
const lastLine = (value) => String(value ?? '').split('\n').filter((line) => line.trim() !== '').pop() ?? ''

const fetchOne = (corpusDir, workDir, id) => {
  const task = readTaskManifest(corpusDir, id)
  const repository = task.repository
  if (repository.source !== 'pinned_public') {
    process.stdout.write('skip ' + id + ': ' + repository.source + ' repository, nothing to fetch\n')
    return
  }
  // an unsealed candidate can pass --check with a null pin, but fetching requires the owner to have chosen one
  if (!isLowercaseHex(repository.pin_commit, 40)) {
    throw new Error(id + ': pinned_public task has no 40-character pin_commit; choose and pin the upstream commit before fetching')
  }
  const destination = path.join(workDir, 'repos', id)
  if (fs.existsSync(destination)) {
    throw new Error(id + ': destination already exists, remove it first: ' + destination)
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  // gh first when authenticated (better rate limits), plain git otherwise; both absent = loud stop
  const useGh = commandAvailable(['gh', 'auth', 'status']) && repository.origin.startsWith('https://github.com/')
  const cloneArgv = useGh
    ? ['gh', 'repo', 'clone', repository.origin, destination, '--', '--quiet']
    : ['git', 'clone', '--quiet', repository.origin, destination]
  const failStep = (step, result) => {
    fs.rmSync(destination, { recursive: true, force: true })
    const detail = result.error ? result.error.message : lastLine(result.stderr)
    throw new Error(id + ': ' + step + ' failed: ' + detail)
  }
  process.stdout.write('fetch ' + id + ' via ' + cloneArgv[0] + ' from ' + repository.origin + '\n')
  const cloned = run(cloneArgv, {})
  if (cloned.error || cloned.status !== 0) failStep('clone', cloned)
  const checkedOut = run(['git', '-C', destination, 'checkout', '--quiet', '--detach', repository.pin_commit], {})
  if (checkedOut.error || checkedOut.status !== 0) failStep('checkout at pin ' + repository.pin_commit, checkedOut)
  const head = run(['git', '-C', destination, 'rev-parse', 'HEAD'], {})
  if (head.error || head.status !== 0) failStep('rev-parse HEAD', head)
  const actual = firstLine(head.stdout).trim()
  if (actual !== repository.pin_commit) {
    fs.rmSync(destination, { recursive: true, force: true })
    throw new Error(id + ': HEAD ' + actual + ' does not equal the pinned commit ' + repository.pin_commit)
  }
  fs.rmSync(path.join(destination, '.git'), { recursive: true, force: true })
  // npm-locked upstreams get a pinned install BEFORE mutation: a mutation script may run the suite,
  // and the suite needs node_modules. Other ecosystems must bring their own install step.
  if (path.basename(repository.dependency_lock_path) === 'package-lock.json') {
    process.stdout.write('install ' + id + ' via npm ci\n')
    const installed = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: destination, shell: false, encoding: 'utf8', timeout: INSTALL_TIMEOUT_MS, killSignal: 'SIGKILL' })
    if (installed.error || installed.status !== 0) failStep('npm ci', installed)
    // The runner hard-rejects sealed trees containing symlinks, and npm creates .bin launcher
    // symlinks. Gates invoke real package entry files (never .bin), so stripping every symlink
    // under node_modules yields the symlink-free vendored tree the task notes require.
    stripSymlinks(path.join(destination, 'node_modules'))
  }
  if (repository.mutation_script !== null) {
    const script = path.join(taskDirectory(corpusDir, id), repository.mutation_script)
    const argv = [process.execPath, script, destination]
    // The mutation-script argv contract is owned by the tasks: node mutate.mjs <tree> [--seed s]
    if (repository.mutation_seed !== null) argv.push('--seed', String(repository.mutation_seed))
    const mutated = spawnSync(argv[0], argv.slice(1), { shell: false, encoding: 'utf8', timeout: MUTATE_TIMEOUT_MS, killSignal: 'SIGKILL' })
    if (mutated.error || mutated.status !== 0) {
      // keep the tree for inspection: a failed mutation is a task defect the author must see
      throw new Error(id + ': mutation script failed (tree left unhashed at ' + destination + '): ' + (mutated.error ? mutated.error.message : lastLine(mutated.stderr)))
    }
  }
  const lock = path.join(destination, repository.dependency_lock_path)
  if (!fs.existsSync(lock) || !fs.statSync(lock).isFile()) {
    throw new Error(id + ': dependency lock is missing after fetch/mutation: ' + repository.dependency_lock_path)
  }
  // ONE hash quantity everywhere: the whole tree, node_modules included — the same bytes
  // seal-corpus stages and the runner re-hashes. Symlink freedom is enforced (not skipped):
  // the install step strips node_modules symlinks, so any survivor here is a real defect.
  const sourceEntries = treeSnapshot(destination)
  const irregular = sourceEntries.filter((entry) => entry.type === 'symlink' || entry.type === 'special')
  if (irregular.length > 0) {
    throw new Error(id + ': fetched tree contains symlinks or special files (sealed repositories must not): ' + irregular.map((entry) => entry.path).join(', '))
  }
  const record = {
    task_id: id,
    origin: repository.origin,
    pin_commit: repository.pin_commit,
    mutation_script: repository.mutation_script,
    mutation_seed: repository.mutation_seed,
    tree_sha256: sha256Bytes(canonicalJson(sourceEntries)),
    dependency_lock_path: repository.dependency_lock_path,
    dependency_lock_sha256: sha256File(lock),
    tool: 'fetch-repos.mjs',
  }
  fs.writeFileSync(destination + '.fetch.json', JSON.stringify(record, null, 2) + '\n')
  process.stdout.write('ok ' + id + ' tree_sha256=' + record.tree_sha256 + '\n')
}

const runFetch = (corpusDir, workDir, only) => {
  if (!commandAvailable(['git', '--version'])) {
    process.stderr.write('fetch-repos: git is required for fetch mode and was not found on PATH; install git or run --check for the offline validator\n')
    return 2
  }
  const { index, issues } = loadCorpusIndex(corpusDir)
  if (issues.length > 0) {
    process.stderr.write('fetch-repos: corpus index is invalid, run --check for details\n')
    return 1
  }
  const ids = only.length > 0 ? only : index.tasks
  let failures = 0
  for (const id of ids) {
    if (!index.tasks.includes(id)) {
      failures += 1
      process.stderr.write('FAIL ' + id + ': not listed in corpus.json\n')
      continue
    }
    const taskIssues = validateTaskManifest(corpusDir, id)
    if (taskIssues.length > 0) {
      failures += 1
      process.stderr.write('FAIL ' + id + ': task manifest is invalid, run --check for details\n')
      continue
    }
    try {
      fetchOne(corpusDir, workDir, id)
    } catch (error) {
      failures += 1
      process.stderr.write('FAIL ' + (error instanceof Error ? error.message : String(error)) + '\n')
    }
  }
  process.stdout.write('fetch: ' + ids.length + ' task(s), ' + failures + ' failure(s)\n')
  return failures === 0 ? 0 : 1
}

const usage = () => [
  'usage:',
  '  node benchmark/corpus/tools/fetch-repos.mjs --check [--corpus <dir>]',
  '  node benchmark/corpus/tools/fetch-repos.mjs [--corpus <dir>] [--work <dir>] [--task <id>]...',
  '',
  '--check validates corpus.json and every task manifest structurally with no network access.',
  'fetch mode clones pinned_public repositories at their pin into <work>/repos/, verifies the',
  'commit, strips .git, applies the mutation script, and hashes the tree.',
].join('\n')

const main = () => {
  const args = process.argv.slice(2)
  let check = false
  let corpusDir = DEFAULT_CORPUS_DIR
  let workDir = DEFAULT_WORK_DIR
  const only = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--check') check = true
    else if (arg === '--corpus' && args[i + 1] !== undefined) corpusDir = path.resolve(args[++i])
    else if (arg === '--work' && args[i + 1] !== undefined) workDir = path.resolve(args[++i])
    else if (arg === '--task' && args[i + 1] !== undefined) only.push(args[++i])
    else if (arg === '--help') {
      process.stdout.write(usage() + '\n')
      process.exit(0)
    } else {
      process.stderr.write('unknown argument: ' + arg + '\n' + usage() + '\n')
      process.exit(2)
    }
  }
  process.exit(check ? runCheck(corpusDir) : runFetch(corpusDir, workDir, only))
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
