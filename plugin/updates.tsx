import {
  atom, Badge, Box, Button, Callout, Checkbox, Collapsible, EmptyState, Heading, IconButton,
  Input, plugin, read, Row, Select, set, Skeleton, Stack, Text
} from 'orca'

type Source = {path: string; head: string; branch: string}
type Project = Source & {name: string; status: 'update' | 'current' | 'blocked' | 'stamp'; files: string[]; reason: string}
type Catalog = {source: Source; sources: Source[]; projects: Project[]}
declare module 'orca' {
  interface PluginRequests {
    'rollout.list': {input: {sourcePath: string}; output: Catalog}
    'rollout.start': {input: {sourcePath: string; sourceHead: string; targets: Source[]}; output: {message: string}}
  }
}

const catalog = atom<Catalog | null>(null)
const selected = atom<string[]>([])
const query = atom('')
const loading = atom(true)
const launching = atom(false)
const message = atom('')
const failure = atom('')
let lastSource = ''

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
  try {
    const targets = state.projects.filter(p => read(selected).includes(p.path)).map(({path, branch, head}) => ({path, branch, head}))
    const result = await plugin.request('rollout.start', {
      sourcePath: state.source.path, sourceHead: state.source.head, targets
    }, {timeoutMs: 120000})
    set(message, result.message)
    set(selected, [])
  } catch (error) {
    set(failure, String(error))
  } finally {
    set(launching, false)
  }
}

export function setup() { void reload('') }

function description(p: Project) {
  if (p.status === 'blocked') return p.reason
  const state = p.status === 'current' ? 'Актуален' : p.status === 'stamp' ? 'Только отметка версии' : 'Изменено файлов: ' + p.files.length
  return p.branch + ' · ' + state
}

export default function Updates() {
  const state = read(catalog)
  const busy = read(loading) || read(launching)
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
  </Stack>
}
