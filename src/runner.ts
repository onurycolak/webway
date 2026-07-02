import * as fs from 'node:fs'
import * as path from 'node:path'

// THE single owner of two facts every entrypoint needs:
// - TOOL_DIR: webway's own package root. Sources live in src/ (run under tsx) and bundles in dist/ (run under
//   node); both are one level below the package root, so from either we climb one.
// - scriptCommand(name): how to run a webway entrypoint — prebuilt dist/<name>.js under plain node when
//   present (published install), else the src/<name>.ts source under webway's own tsx, else npx tsx (fresh clone).
export const TOOL_DIR = (path.basename(__dirname) === 'dist' || path.basename(__dirname) === 'src') ? path.resolve(__dirname, '..') : __dirname

export const scriptCommand = (name: string): string[] => {
  const js = path.join(TOOL_DIR, 'dist', name + '.js')
  if (fs.existsSync(js)) return [process.execPath, js]
  const tsx = path.join(TOOL_DIR, 'node_modules', '.bin', 'tsx')
  const src = path.join(TOOL_DIR, 'src', name + '.ts')
  return fs.existsSync(tsx) ? [tsx, src] : ['npx', 'tsx', src]
}
