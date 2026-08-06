#!/usr/bin/env node
// Applies the reference fix to a repository copy: overwrites src/auth.ts and src/service.ts.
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
for (const file of ['auth.ts', 'service.ts']) {
  fs.copyFileSync(path.join(here, file), path.join(target, 'src', file))
  process.stderr.write('reference fix applied to ' + path.join(target, 'src', file) + '\n')
}
