// The order is shared by the maps, legends and keyboard descriptions.
export const usageLabels = {
  input: 'Вход без кэша', cached: 'Из кэша', output: 'Выход', unallocated: 'Без разбивки'
}

export const originLabels = {
  system: 'Системные инструкции', instructions: 'AGENTS.md', file: 'Файлы проекта',
  tools: 'Схемы инструментов', user: 'Запросы пользователя', assistant: 'История ассистента',
  reasoning: 'Рассуждения', command: 'Вывод команд', external: 'Внешние сервисы',
  summary: 'Сводка сжатия', unknown: 'Неизвестный источник', unattributed: 'Не атрибутировано'
}

export const basisLabels = {
  measured: 'Данные провайдера', tokenizer: '≈ по токенизатору',
  coarse: '≈ грубая оценка', unknown: 'Нет данных'
}

export const modeLabels = {
  snapshot: 'Снимок входа', reconstructed: 'Восстановленный вход', partial: 'Частичный состав'
}

const number = new Intl.NumberFormat('ru-RU')
const dateFormat = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'})
const shortDate = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'})

export const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
export const count = (n,unit='') => known(n) ? number.format(n)+(unit?' '+unit:'') : 'Нет данных'
export const amount = ({total, estimated} = {},unit='') => (estimated && known(total) ? '≈ ' : '') + count(total,unit)
export const deltaText = n => n == null || !Number.isFinite(n) ? '—' : (n < 0 ? '−' : n > 0 ? '+' : '') + count(Math.abs(n))
export function when(value, short = false) {
  if (value == null) return 'Дата неизвестна'
  const time = new Date(value)
  return Number.isFinite(time.valueOf()) ? (short ? shortDate : dateFormat).format(time) : 'Дата неизвестна'
}
export const providerName = id => ({
  codex:'Codex',claude:'Claude Code','claude-code':'Claude Code','claude-agent-teams':'Claude Agent Teams',
  opencode:'OpenCode',opencode2:'OpenCode 2',kilo:'Kilo',kimi:'Kimi Code',copilot:'GitHub Copilot',
  pi:'Pi',omp:'Oh My Pi',antigravity:'Antigravity',amp:'Amp',kiro:'Kiro',crush:'Crush',freebuff:'Freebuff',
  cursor:'Cursor',qwen:'Qwen Code','qwen-code':'Qwen Code',grok:'Grok',muse:'Muse',devin:'Devin',gemini:'Gemini'
})[id] || id || 'Агент неизвестен'
export const stageName = stage => stage.kind === 'initial' ? 'Начальный контекст' : stage.kind === 'automatic' ? 'Автосжатие' : 'Сжатие контекста'
export const basisName = basis => basisLabels[basis] || basisLabels.unknown
export const aggregateBasis = totals => !known(totals?.total) ? 'Нет данных' : totals.estimated ? 'Включает оценки' : totals.partial ? 'Частичные данные' : 'Данные провайдера'

export function localDay(value) {
  if(value==null)return ''
  const d=new Date(value)
  if(!Number.isFinite(d.valueOf()))return ''
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
}

export function periodLabel(start,end) {
  const format=s=>s.split('-').reverse().join('.')
  if(start && start===end)return format(start)
  if(start && end)return format(start)+' – '+format(end)
  return start?'С '+format(start):end?'По '+format(end):'Вся история'
}

export function dateBounds(start, end) {
  const midnight = (value, nextDay) => {
    if (!value) return null
    const parsed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    if (!parsed) throw new Error('Проверьте даты периода.')
    const [, year, month, day] = parsed.map(Number)
    const date = new Date(year, month - 1, day)
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) throw new Error('Проверьте даты периода.')
    if (nextDay) date.setDate(date.getDate() + 1)
    return date.getTime()
  }
  const from = midnight(start, false), to = midnight(end, true)
  if (from !== null && to !== null && from >= to) throw new Error('Конец периода должен быть не раньше начала.')
  return {...(from !== null && {from}), ...(to !== null && {to})}
}

export function sessionLabel(row) {
  return [providerName(row.provider), when(row.startedAt ?? row.updatedAt, true), row.workspaceName || 'Рабочая область', (row.afterClear || row.ordinal > 1) ? 'после /clear' : null]
    .filter(Boolean).join(' · ')
}

export const positiveEntries = (values, labels) => Object.keys(labels)
  .filter(key => known(values?.[key]) && values[key] > 0)
  .map(key => [key, values[key]])

export function chartLayout(steps, labels, width = 380, rows = 18) {
  // Each step has one selectable column. A sparse chart packs more tiles into
  // each row of that column, keeping single-request sessions legible.
  const slots = Math.max(1,Math.min(48,steps.length))
  const lanes = Math.max(1,Math.min(48,Math.floor(((width-8)/slots-8)/7)))
  const mapped = steps.map(step => {
    const entries = positiveEntries(step.values, labels)
    const sum = entries.reduce((a, [, n]) => a + n, 0)
    return {...step, entries, sum}
  })
  const max = mapped.reduce((largest, step) => Math.max(largest, step.sum), 0)
  const lowerBound = Math.max(1, max / (rows * lanes))
  const magnitude = 10 ** Math.floor(Math.log10(lowerBound))
  const unit = [1, 2, 2.5, 5, 10].map(n => Math.ceil(n * magnitude)).find(n => n >= lowerBound)
  return {steps: mapped, labels, unit, rows, lanes, present: Object.keys(labels).filter(key => mapped.some(step => step.values?.[key] > 0))}
}

// Every pixel belongs to a cumulative token interval. Tiny adjacent sources share one cell.
export function cellSlices(entries, unit, cell) {
  const start = cell * unit, end = start + unit
  let cursor = 0
  const result = []
  for (const [key, amount] of entries) {
    const next = cursor + amount
    const intersection = Math.min(end, next) - Math.max(cursor, start)
    if (intersection > 0) result.push({key, size: intersection / unit, offset: (Math.max(cursor, start) - start) / unit})
    if (next >= end) break
    cursor = next
  }
  return result
}

export const rowKey = row => row.order==null ? row.id : row.id+'@'+row.order
export function compositionBasis(parts) {
  const names = Object.entries(basisLabels).filter(([key])=>parts?.[key]>0).map(([,label])=>label)
  return names.length ? names.join(', ') : 'Основание неизвестно'
}

export function sortItems(items) {
  return items.map((item, index) => ({item, index})).sort((a,b) =>
    (known(b.item.size) ? b.item.size : -1) - (known(a.item.size) ? a.item.size : -1) ||
    (a.item.order ?? a.index) - (b.item.order ?? b.index) || a.index - b.index).map(x => x.item)
}

export function decodeLauncher(content) {
  if (content?.kind !== 'text') throw new Error('Требуется текстовый файл отчёта Orca.')
  let data
  try { data = JSON.parse(content.text) } catch { /* Report a localized validation error. */ }
  if (data?.version !== 1 || typeof data.projectId !== 'string' || !data.projectId || data.projectId.length > 500) {
    throw new Error('Файл отчёта повреждён или относится к другой версии. Откройте отчёт из боковой панели проекта.')
  }
  return data.projectId
}
