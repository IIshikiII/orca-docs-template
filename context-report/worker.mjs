import {mkdirSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {ReportIndex} from './src/index.mjs'
import {createProviders} from './src/providers.mjs'
import {NativeJournal} from './src/native.mjs'
import {Collector} from './src/collector.mjs'
import {ensureLauncher,launcherPath} from './src/workspace.mjs'

import {nativeKey} from './src/provider-identity.mjs'
import {installedProviders} from './src/inventory.mjs'
import {reportTransport} from './src/transport.mjs'

const invalid = message => Object.assign(new Error(message),{code:'invalid_params'})
let running

export function privateDirectory(env = process.env) {
  const appData = process.platform === 'darwin' ? join(homedir(),'Library','Application Support') :
    process.platform === 'win32' ? env.LOCALAPPDATA : env.XDG_DATA_HOME
  return join(appData || join(homedir(),'.local','share'),'orca-context-report')
}

function projectionPage(array, offset, limit, ceiling) {
  const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0
  const count = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit,ceiling) : ceiling
  return {rows:array.slice(start,start+count),page:{offset:start,total:array.length,more:start+count<array.length}}
}
export function registerWorker(orca,{index,providers,native,collector:customCollector}) {
  let revision = 0
  const selected = new Map()
  const transport = reportTransport()
  const collector = customCollector ?? new Collector({orca,index,providers,native,notify:projectId =>
    orca.panels.post('report.changed',{projectId,revision:++revision})})
  let ready = Promise.resolve()
  let refreshing = null
  const refresh = () => {
    refreshing = collector.refreshScope()
    return refreshing
  }
  const currentScope = async expected => {
    await ready
    if (refreshing) await refreshing
    const scope = collector.scope
    if (expected != null && scope?.id !== expected) throw invalid('Отчёт привязан к другому проекту. Откройте его в исходной рабочей области.')
    return scope
  }
  async function openReport(input = {}) {
    const scope = await currentScope(input?.projectId)
    if (!scope) throw invalid('Сначала откройте локальный проект Orca.')
    try { await ensureLauncher(scope.workspace.path,scope.id) }
    catch (error) { throw invalid(error.code ? 'Не удалось создать или прочитать файл отчёта в рабочей области.' : error.message) }
    if (scope.id !== collector.scope?.id) throw invalid('Текущий проект изменился.')
    if (typeof input?.sessionId === 'string') selected.set(scope.id,input.sessionId)
    const result = await orca.host.call('editor.open',{workspaceId:scope.workspace.id,path:launcherPath})
    orca.panels.post('report.selection',{projectId:scope.id,sessionId:selected.get(scope.id) ?? null})
    return {opened:result.opened}
  }
  orca.panels.handle('report.open',openReport)
  orca.commands.register('report.open',() => openReport())
  orca.panels.handle('report.read',async (value = {},caller = {}) => {
    const input = value ?? {}, scope = await currentScope(input.projectId)
    const diagnostics = collector.diagnostics()
    if (!scope) return {project:null,currentSessionId:null,sessions:[],totals:{total:null,subagents:null},diagnostics}
    for (const bound of ['from','to']) if (input[bound] != null && !Number.isSafeInteger(input[bound])) throw invalid('Некорректная граница периода.')
    if (input.from != null && input.to != null && input.from >= input.to) throw invalid('Проверьте порядок дат.')
    const data = index.report(scope.id,{...input,summaryOnly:input.summaryOnly === true || caller.panel?.contributionId === 'summary' && caller.panel?.surface === 'panel' && caller.panel?.id !== 'orca-cli'})
    const active = data.sessions.filter(s => s.workspaceId === scope.workspace.id && collector.activeIds.has(nativeKey(s.provider,s.nativeId)))
    const preferred = selected.get(scope.id)
    const currentSessionId = data.sessions.find(s => s.id === preferred)?.id ?? active[0]?.id ??
      data.sessions.find(s => s.workspaceId === scope.workspace.id)?.id ?? data.sessions[0]?.id ?? null
    const sessions = projectionPage(data.sessions,input.sessionOffset,input.sessionLimit,200)
    const pagination = {sessions:sessions.page}
    data.sessions = sessions.rows
    if (data.selectedCall?.itemPage) pagination.items = data.selectedCall.itemPage
    else if (data.selectedCall?.items) {
      const items = projectionPage(data.selectedCall.items,input.itemOffset,input.itemLimit,128)
      data.selectedCall.items = items.rows
      pagination.items = items.page
    }
    return transport.encode({...data,project:{id:scope.id,name:scope.name,workspaceId:scope.workspace.id},currentSessionId,activeSessionId:active[0]?.id ?? null,
      diagnostics,pagination,revision},caller.panel?.id)
  })
  orca.panels.handle('report.chunk',async (input,caller) => {
    if (!input?.projectId) throw invalid('Не указан проект.')
    await currentScope(input.projectId)
    return transport.part(input.key,input.projectId,caller.panel?.id,input.number)
  })
  orca.panels.handle('report.body',async (input = {}) => {
    if (!input?.projectId || typeof input.itemId !== 'string') throw invalid('Не указан источник.')
    const scope = await currentScope(input.projectId)
    const locator = index.itemLocator(scope.id,input.itemId)
    if (!locator) return {available:false,text:'',nextOffset:null}
    const offset = Number.isSafeInteger(input.offset) && input.offset >= 0 ? input.offset : 0
    const result = await providers.readBody(locator,{offset,limit:4096})
    if (collector.scope?.id !== scope.id) throw invalid('Текущий проект изменился.')
    return result
  })
  orca.panels.handle('report.settings',async input => {
    const scope = await currentScope(input?.projectId)
    const coverage = scope ? index.providerCoverage(scope.id) : []
    const observed = new Set([...collector.observed,...coverage.map(row=>row.agent)])
    const inventory = await installedProviders(observed)
    const entries = await Promise.all(inventory.map(async row => {
      const provider = row.provider
      const caps = providers.capabilities(provider)
      const hook = await providers.hookState(provider).catch(() => ({supported:provider==='claude',enabled:false,description:'Не удалось прочитать настройки наблюдателя.'}))
      return {...row,...caps,
        observed:observed.has(provider),modes:coverage.filter(r=>r.agent===provider),
        hookSupported:hook.supported,hookEnabled:hook.enabled,description:hook.description}
    }))
    if (scope?.id !== collector.scope?.id) throw invalid('Текущий проект изменился.')
    return {providers:entries,diagnostics:collector.diagnostics()}
  })
  orca.panels.handle('report.hook',async input => {
    await currentScope(input?.projectId)
    if (!input?.projectId || typeof input.agent !== 'string' || typeof input.enabled !== 'boolean') throw invalid('Не задан агент или режим наблюдения.')
    const hook = await providers.setHook(input.agent,input.enabled)
    collector.discoverSoon(true)
    return hook
  })
  const startup = () => { ready = refresh() }
  orca.events.on('workspace.changed',refresh)
  orca.events.on('workspace.created',refresh)
  orca.events.on('workspace.removed',refresh)
  orca.events.on('agent.status.changed',event => collector.agentEvent(event))
  orca.hooks.on('agent.tool.after',event => {
    try { collector.observe(event) } catch { /* collection is passive */ }
  })
  startup()
  return {collector,close() { collector.close(); transport.clear(); index.close() }}
}

export default function activate(orca) {
  const dir = privateDirectory()
  mkdirSync(dir,{recursive:true,mode:0o700})
  running = registerWorker(orca,{
    index:new ReportIndex(join(dir,'statistics.sqlite')),
    providers:createProviders({dataDir:dir}),
    native:new NativeJournal()
  })
}

export function deactivate() {
  running?.close()
  running = null
}
