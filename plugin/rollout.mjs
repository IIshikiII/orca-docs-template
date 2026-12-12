import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdir, readFile, realpath} from 'node:fs/promises'
import {homedir} from 'node:os'
import {basename, dirname, isAbsolute, join, resolve, sep} from 'node:path'
import {promisify} from 'node:util'

const exec = promisify(execFile)
const bin = join(homedir(), '.local/bin')
const orcaCLI = join(bin, 'orca-ide')
const reports = join(homedir(), '.cache', 'orca-docs', 'updates')

async function run(file, args) {
  try {
    const env = {...process.env}
    delete env.ELECTRON_RUN_AS_NODE
    const {stdout} = await exec(file, args, {env, timeout: 60000, maxBuffer: 8 * 1024 * 1024})
    return stdout
  } catch (error) {
    throw new Error((error.stderr || error.stdout || error.message).trim())
  }
}

async function orca(args) {
  const reply = JSON.parse(await run(orcaCLI, [...args, '--environment', 'local', '--json']))
  if (!reply.ok) throw new Error(reply.error?.message || 'Orca не выполнила команду')
  return reply.result
}

function sourceWorktrees(output) {
  return output.split('\0\0').filter(Boolean).flatMap(record => {
    const fields = record.split('\0')
    const field = key => fields.find(line => line.startsWith(key + ' '))?.slice(key.length + 1)
    const path = field('worktree'), head = field('HEAD')
    if (!path || !head || fields.includes('bare') || fields.some(line => line.startsWith('prunable'))) return []
    return [{path, head, branch: field('branch')?.replace(/^refs\/heads\//, '') || basename(path)}]
  })
}

async function catalog(sourcePath) {
  const root = dirname(await realpath(join(bin, 'orca-new')))
  const tool = join(root, 'orca-update')
  const [listing, inventory] = await Promise.all([
    run('git', ['-C', root, 'worktree', 'list', '--porcelain', '-z']),
    orca(['repo', 'list'])
  ])
  const sources = sourceWorktrees(listing)
  const source = sources.find(item => item.path === (sourcePath || root))
  if (!source) throw new Error('Worktree шаблона больше не существует. Обнови список.')
  const repos = inventory.repos.filter(repo => repo.kind === 'git' && !repo.sshConnectionId &&
    typeof repo.path === 'string' && isAbsolute(repo.path) && !sources.some(item => item.path === repo.path))
  const rows = repos.length ? JSON.parse(await run(tool, ['--inspect', '--source-ref', source.head, '--', ...repos.map(r => r.path)])) : []
  const names = new Map(repos.map(r => [r.path, r.displayName || basename(r.path)]))
  const projects = rows.map(row => ({...row, name: names.get(row.path) || basename(row.path)}))
  projects.sort((a, b) => a.name.localeCompare(b.name))
  return {root, tool, sources, source, projects}
}

// Orca sends a command line to the login shell. Quote every argument, including project paths.
export function shellArg(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Недопустимый символ в пути')
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

// Only the report this plugin asked for may be read back.
export async function readReport(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || !resolve(path).startsWith(reports + sep)) {
    throw new Error('Неизвестный отчёт об обновлении')
  }
  try {
    return JSON.parse(await readFile(resolve(path), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return {state: 'starting', message: '', projects: []}
    throw new Error('Отчёт об обновлении повреждён')
  }
}

async function newReport() {
  await mkdir(reports, {recursive: true})
  return join(reports, randomUUID() + '.json')
}

export async function launch(data, load = catalog, invoke = orca, report = newReport) {
  const {root, tool, source, projects} = await load(data.sourcePath)
  if (source.head !== data.sourceHead) throw new Error('Версия шаблона изменилась. Обнови список.')
  if (!Array.isArray(data.targets) || !data.targets.length) throw new Error('Выбери проекты.')
  const pins = new Map()
  for (const target of data.targets) {
    const item = projects.find(p => p.path === target.path)
    if (!item || !['stamp', 'update'].includes(item.status) || item.branch !== target.branch || item.head !== target.head) {
      throw new Error('Состояние проекта изменилось. Обнови список и проверь выбор.')
    }
    pins.set(item.path, [item.branch, item.head])
  }
  const reportPath = await report()
  const command = [tool, '--source-ref', source.head, '--expect', JSON.stringify(Object.fromEntries(pins)),
    '--report', reportPath, '--', ...pins.keys()].map(shellArg).join(' ')
  // The terminal belongs to the main harness checkout. The pinned revision selects the release.
  await invoke(['terminal', 'create', '--worktree', 'path:' + root, '--title', 'Обновление харнеса',
    '--command', command, '--keep-open', '--focus'])
  return {message: 'Подробный ход — в терминале «Обновление харнеса».', report: reportPath}
}

export function registerRollout(orcaHost) {
  orcaHost.panels.handle('rollout.list', async input => {
    const {sources, source, projects} = await catalog(input?.sourcePath)
    return {sources, source, projects}
  })
  orcaHost.panels.handle('rollout.start', input => launch(input))
  orcaHost.panels.handle('rollout.report', input => readReport(input?.report))
}
