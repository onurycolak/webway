// ONE generic adapter script for every arm: adapters are
// data, this code is condition-agnostic. Sealed argv: ['{node}', '{artifact}', 'setup'|'index'].
// Reads the sealed per-arm config from BENCHMARK_PRODUCT_CONFIG (that file IS the adapter
// manifest), runs the phase's command arrays with inherited env and cwd (the runner sets cwd to
// the working repository), then runs version_probe and fail-closes unless the probe output
// contains expected_identity.version. An empty version_probe skips the probe (the plain arm has
// no product binary to attest; its toolchain is just the host toolchain).
//
// stdout discipline: the runner JSON-parses the ENTIRE setup stdout as the product identity
// attestation, so child output is forwarded to stderr and stdout carries only
// {"product": expected_identity} on setup (nothing on index).
// Exit codes: 2 = bad argv/config shape (adapter misuse), 1 = probe fail-close,
// child's own code = command failure (-> product_crash under the runner's status mapping).

import * as fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const fail = (message, code) => {
  process.stderr.write('exec-adapter: ' + message + '\n')
  process.exit(code)
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const isArgvArray = (value) => Array.isArray(value) && value.length > 0 && value.every((element) => typeof element === 'string' && element.length > 0)

const readConfig = () => {
  const configPath = process.env.BENCHMARK_PRODUCT_CONFIG
  if (typeof configPath !== 'string' || configPath.length === 0) fail('BENCHMARK_PRODUCT_CONFIG is missing', 2)
  let config
  try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')) } catch (error) { fail('cannot parse product config at ' + configPath + ': ' + error.message, 2) }
  if (!isObject(config) || config.adapter_schema !== 1) fail('product config must declare adapter_schema 1', 2)
  if (typeof config.condition !== 'string' || config.condition.length === 0) fail('product config condition must be a non-empty string', 2)
  for (const key of ['setup_commands', 'index_commands']) {
    if (!Array.isArray(config[key]) || !config[key].every(isArgvArray)) fail('product config ' + key + ' must be an array of argv arrays', 2)
  }
  if (!Array.isArray(config.version_probe) || (config.version_probe.length > 0 && !isArgvArray(config.version_probe))) fail('product config version_probe must be an argv array (empty = no probe)', 2)
  const identity = config.expected_identity
  if (!isObject(identity) || ['name', 'version', 'commit'].some((key) => typeof identity[key] !== 'string' || identity[key].length === 0)) {
    fail('product config expected_identity must carry non-empty name/version/commit strings', 2)
  }
  return config
}

const runCommand = (argv, label) => {
  const child = spawnSync(argv[0], argv.slice(1), { shell: false, encoding: 'utf8', env: process.env, cwd: process.cwd() })
  if (child.stdout) process.stderr.write(child.stdout)
  if (child.stderr) process.stderr.write(child.stderr)
  if (child.error) fail(label + ' could not be executed (' + argv.join(' ') + '): ' + child.error.message, 1)
  if (child.status !== 0) fail(label + ' failed with exit ' + child.status + ': ' + argv.join(' '), child.status ?? 1)
  return child
}

const phase = process.argv[2]
if (phase !== 'setup' && phase !== 'index') fail("argv must name the phase: 'setup' or 'index'; got " + String(phase), 2)

const config = readConfig()
const commands = phase === 'setup' ? config.setup_commands : config.index_commands
for (const argv of commands) runCommand(argv, phase + ' command')

if (config.version_probe.length > 0) {
  const probe = runCommand(config.version_probe, 'version probe')
  const observed = (probe.stdout ?? '') + (probe.stderr ?? '')
  if (!observed.includes(config.expected_identity.version)) {
    fail('identity mismatch: version probe output does not contain pinned version ' + config.expected_identity.version + ' (observed head: ' + observed.split('\n')[0].slice(0, 200) + ')', 1)
  }
}

if (phase === 'setup') process.stdout.write(JSON.stringify({ product: config.expected_identity }))
