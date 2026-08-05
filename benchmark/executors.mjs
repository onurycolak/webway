import { spawnSync } from 'node:child_process'

// SIGKILL the whole detached process group so a phase child cannot strand descendants that keep the runner's pipes open
export const killProcessTree = (child) => {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: false, stdio: 'ignore' })
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

// The one executor: every phase runs as a plain host process in the staged repository copy, inheriting the
// runner's environment so `claude -p` authenticates against the logged-in subscription over the normal host
// network. No container, no isolation, no network jail - these are private diagnostic runs, not sealed ones.
export const createExecutor = (runContext) => ({
  phaseSpec: (innerArgv) => ({ argv: innerArgv, cwd: runContext.repository, terminate: killProcessTree }),
})
