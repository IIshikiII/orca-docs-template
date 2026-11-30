import {constants} from 'node:fs'
import {link, lstat, mkdir, open, realpath, unlink} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'

export function resolveProject(context, workspaceList, projectList) {
  const workspace = workspaceList.workspaces.find(w => w.id === context?.workspaceId)
  if (!workspace?.projectId) return null
  const project = projectList.projects.find(p => p.id === workspace.projectId && p.hostId === 'local')
  if (!project) return null
  const workspaces = workspaceList.workspaces.filter(w => w.projectId === project.id &&
    (w.hostId === 'local' || w.hostId == null) && w.path && !/^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/]/i.test(w.path))
  if (!workspaces.some(w => w.id === workspace.id)) return null
  return {id: project.id, name: project.name, workspace, workspaces,
    partial: Boolean(workspaceList.truncated || projectList.truncated)}
}

// Publish a fully written marker atomically, even when two tabs open simultaneously.
export const launcherPath = '.orca/context-report/view.orca-context'
export async function ensureLauncher(workspace, projectId) {
  let directory = await realpath(workspace)
  for (const name of ['.orca', 'context-report']) {
    directory = join(directory, name)
    await mkdir(directory, {mode: 0o700}).catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
    if (!(await lstat(directory)).isDirectory() || (await realpath(directory)) !== directory) {
      throw new Error('Каталог отчёта указывает за пределы рабочей области.')
    }
  }
  const target = join(directory, 'view.orca-context')
  async function readBinding() {
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > 4096) return false
      const data = JSON.parse(await file.readFile('utf8'))
      return data?.version === 1 && data.projectId === projectId && Object.keys(data).length === 2
    } catch { return false }
    finally { await file.close() }
  }
  try {
    if (await readBinding()) return target
    throw new Error('Файл отчёта уже занят другим документом.')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const temporary = join(directory, '.' + randomUUID())
  const file = await open(temporary, 'wx', 0o600)
  try {
    try { await file.writeFile(JSON.stringify({version: 1, projectId}) + '\n') }
    finally { await file.close() }
    try { await link(temporary, target) }
    catch (error) {
      if (error.code !== 'EEXIST' || !(await readBinding())) {
        throw new Error('Файл отчёта занят. Существующий документ сохранён.')
      }
    }
  } finally { await unlink(temporary) }
  return target
}
