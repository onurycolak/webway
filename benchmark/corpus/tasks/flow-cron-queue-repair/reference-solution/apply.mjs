#!/usr/bin/env node
// Applies the reference fix to a repository copy: overwrites src/dispatcher.ts.
// Usage: node apply.mjs <repository-root>
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const target = process.argv[2]
if (!target || !fs.existsSync(path.join(target, 'src'))) {
  process.stderr.write('usage: node apply.mjs <repository-root with src/>\n')
  process.exit(2)
}
const here = path.dirname(fileURLToPath(import.meta.url))
fs.copyFileSync(path.join(here, 'dispatcher.ts'), path.join(target, 'src', 'dispatcher.ts'))
process.stderr.write('reference fix applied to ' + path.join(target, 'src', 'dispatcher.ts') + '\n')
