import {
  atom, Badge, Box, Button, Callout, Checkbox, Collapsible, EmptyState, Heading, IconButton,
  Input, plugin, Progress, read, Row, Select, set, Skeleton, Stack, Text
} from 'orca'

type Source = {path: string; head: string; branch: string}
type Project = Source & {name: string; status: 'update' | 'current' | 'blocked' | 'stamp'; files: string[]; reason: string}
type Catalog = {source: Source; sources: Source[]; projects: Project[]}
type ProjectProgress = {path: string; name: string; branch: string; commit: string; reason: string
  model?: string; stage?: string; stepsTotal?: number; stepsDone?: number
  status: 'pending' | 'prepared' | 'updated' | 'current' | 'failed' | 'skipped'}
type Report = {state: 'starting' | 'running' | 'done' | 'failed'; message: string; projects: ProjectProgress[]}
declare module 'orca' {
  interface PluginRequests {
    'rollout.list': {input: {sourcePath: string}; output: Catalog}
    'rollout.start': {input: {sourcePath: string; sourceHead: string; targets: Source[]}; output: {message: string; report: string}}
    'rollout.report': {input: {report: string}; output: Report}
  }
}

const catalog = atom<Catalog | null>(null)
const selected = atom<string[]>([])
const query = atom('')
const loading = atom(true)
const launching = atom(false)
const message = atom('')
const failure = atom('')
const progress = atom<Report | null>(null)
let lastSource = ''
let reportPath = ''
let timer: ReturnType<typeof setTimeout> | undefined

const statusLabel: Record<ProjectProgress['status'], string> = {
  pending: 'В очереди', prepared: 'Подготовлено', updated: 'Обновлён', current: 'Уже актуален',
  failed: 'Ошибка', skipped: 'Пропущен'
}
const stateLabel: Record<Report['state'], string> = {
  starting: 'Запускается', running: 'Выполняется', done: 'Готово', failed: 'Не удалось'
}

function stopTracking() {
  if (timer !== undefined) clearTimeout(timer)
  timer = undefined
  reportPath = ''
}

async function poll() {
  if (!reportPath) return
  try {
    const next = await plugin.request('rollout.report', {report: reportPath}, {timeoutMs: 15000})
    set(progress, next)
    if (next.state === 'done' || next.state === 'failed') {
      stopTracking()
      void reload(lastSource)
      return
    }
  } catch (error) {
    set(failure, String(error))
    stopTracking()
    return
  }
  timer = setTimeout(poll, 1500)
}

async function reload(sourcePath: string) {
  lastSource = sourcePath
  set(loading, true)
  set(selected, [])
  set(failure, '')
  set(message, '')
  try {
    const next = await plugin.request('rollout.list', {sourcePath}, {timeoutMs: 90000})
    set(catalog, next)
    lastSource = next.source.path
  } catch (error) {
    set(catalog, null)
    set(failure, String(error))
  } finally {
    set(loading, false)
  }
}

function choose(path: string, checked: boolean) {
  set(selected, checked ? [...new Set([...read(selected), path])] : read(selected).filter(p => p !== path))
  set(failure, '')
  set(message, '')
}

async function launch() {
  const state = read(catalog)
  if (!state || read(launching) || !read(selected).length) return
  set(launching, true)
  set(failure, '')
  set(message, '')
  set(progress, null)
  try {
    const targets = state.projects.filter(p => read(selected).includes(p.path)).map(({path, branch, head}) => ({path, branch, head}))
    const result = await plugin.request('rollout.start', {
      sourcePath: state.source.path, sourceHead: state.source.head, targets
    }, {timeoutMs: 120000})
    set(message, result.message)
    set(selected, [])
    stopTracking()
    if (result.report) {
      reportPath = result.report
      set(progress, {state: 'starting', message: '', projects: []})
      timer = setTimeout(poll, 1200)
    }
  } catch (error) {
    set(failure, String(error))
  } finally {
    set(launching, false)
  }
}

export function setup() {
  void reload('')
  if (reportPath && timer === undefined) timer = setTimeout(poll, 1200)
}

function description(p: Project) {
  if (p.status === 'blocked') return p.reason
  const state = p.status === 'current' ? 'Актуален' : p.status === 'stamp' ? 'Только отметка версии' : 'Изменено файлов: ' + p.files.length
  return p.branch + ' · ' + state
}

export default function Updates() {
  const state = read(catalog)
  const run = read(progress)
  const tracking = !!reportPath && (run?.state === 'starting' || run?.state === 'running')
  const busy = read(loading) || read(launching) || tracking
  const total = run?.projects.reduce((sum, p) => sum + (p.stepsTotal ?? 0), 0) ?? 0
  const completed = run?.projects.reduce((sum, p) => sum + (p.stepsDone ?? 0), 0) ?? 0
  const chosen = state?.projects.filter(p => read(selected).includes(p.path)) || []
  const filter = read(query).trim().toLocaleLowerCase()
  const filtered = state?.projects.filter(p => (p.name + ' ' + p.path).toLocaleLowerCase().includes(filter)) || []
  return <Stack gap="md">
    <Row justify="between" align="center">
      <Heading level={2}>Обновление проектов</Heading>
      <IconButton icon="refresh" variant="ghost" label="Обновить список" onPress={() => reload(lastSource)} disabled={busy}/>
    </Row>
    {read(loading) ? <Skeleton lines={4} label="Читаю версии проектов"/> : null}
    {state && !read(loading) ? <Stack gap="md">
      <Box background="card" border radius="md" padding="md" gap="sm">
        <Select label="Версия шаблона" value={state.source.path} disabled={busy}
          options={state.sources.map(s => ({value: s.path, label: s.branch + ' · ' + s.head.slice(0, 8)}))}
          onChange={path => { set(query, ''); void reload(path) }}/>
      </Box>
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Heading level={3}>Куда применить</Heading>
          <Badge tone="neutral">{state.projects.length}</Badge>
        </Row>
        {state.projects.length > 5 ? <Input type="search" label="Поиск проектов" labelHidden placeholder="Найти проект"
          value={read(query)} onChange={v => set(query, v)} /> : null}
        {filtered.map(p => <Box key={p.path} padding="sm" border={read(selected).includes(p.path) ? 'accent' : true} radius="md">
          <Checkbox label={p.name} description={description(p)} checked={read(selected).includes(p.path)}
            disabled={busy || p.status === 'current' || p.status === 'blocked'} onChange={v => choose(p.path, v)}/>
        </Box>)}
        {!filtered.length ? <EmptyState icon="folder" title={state.projects.length ? 'Совпадений нет' : 'Нет проектов с харнесом'}
          description={state.projects.length ? undefined : 'Добавь в Orca локальный репозиторий, созданный из этого шаблона.'}/> : null}
      </Stack>
      {chosen.length ? <Collapsible title="План обновления" description={'Выбрано проектов: ' + chosen.length}>
        <Stack gap="sm">{chosen.map(p => <Stack key={p.path} gap="xs">
          <Text weight="semibold">{p.name}</Text>
          <Text size="xs" muted>{p.path}</Text>
          {p.files.length ? p.files.map(file => <Text size="xs" key={file}>{file}</Text>) :
            <Text size="xs">Запишется версия шаблона. Вызов модели не требуется.</Text>}
        </Stack>)}</Stack>
      </Collapsible> : null}
      <Box align="stretch">
        <Button icon="upload" variant="solid" tone="accent" disabled={busy || !chosen.length} onPress={launch}>
          {read(launching) ? 'Открываю терминал…' : chosen.length ? 'Обновить выбранные (' + chosen.length + ')' : 'Обновить выбранные'}
        </Button>
      </Box>
    </Stack> : null}
    {read(failure) ? <Callout tone="danger" title="Не удалось выполнить действие"><Text>{read(failure)}</Text></Callout> : null}
    {read(message) ? <Callout tone="success" title="Команда запущена"><Text>{read(message)}</Text></Callout> : null}
    {run ? <Box background="card" border radius="md" padding="md" gap="sm">
      <Row justify="between" align="center">
        <Heading level={3}>Результат</Heading>
        <Badge tone="neutral">{stateLabel[run.state]}</Badge>
      </Row>
      {total ? <Progress label={`Завершено этапов: ${completed} из ${total}`} value={100 * completed / total}/> :
        tracking ? <Progress label="Ожидание отчёта"/> : null}
      {run.projects.length ? run.projects.map(p => <Stack key={p.path} gap="xs">
          <Text size="sm">{p.name}</Text>
          <Text size="xs" muted>{(p.branch ? p.branch + ' · ' : '') + p.path}</Text>
          <Text size="sm">{(run.state === 'running' && p.stage || statusLabel[p.status]) +
            (p.commit ? ' · ' + p.commit.slice(0, 8) : '')}</Text>
          {p.model ? <Text size="xs">{p.model} · high</Text> : null}
          {p.reason ? <Text size="xs">{p.reason}</Text> : null}
      </Stack>) : null}
      {run.message ? <Text size="xs">{run.message}</Text> : null}
    </Box> : null}
  </Stack>
}
