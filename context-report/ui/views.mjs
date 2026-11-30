import {action, el, empty, icon, label, meta, notice, select} from './dom.mjs'
import {chart, legend, swatch} from './chart.mjs'
import {aggregateBasis, amount, compositionBasis, basisName, count, deltaText, known, modeLabels, originLabels, positiveEntries, periodLabel, providerName, rowKey, sessionLabel, sortItems, stageName, usageLabels, when} from './model.mjs'

const usage = row => row?.totals || {}
const turnName = turn => turn.unassigned || turn.id === 'unassigned' ? 'Без привязки к запросу' : 'Запрос '+turn.ordinal
const callName = call => 'Вызов '+call.ordinal
const sessionName = row => !row ? 'Сессия не выбрана' : providerName(row.provider) + ' · ' + when(row.startedAt ?? row.updatedAt,true)
const number = (text, small=false) => el('span',{class:'number'+(small?' minor':'')},text)
const itemCount = (size,basis) => (known(size) && ['coarse','tokenizer'].includes(basis) ? '≈ ' : '') + count(size)
const dl = entries => el('dl',{class:'values'},entries.map(([name,value])=>[el('dt',{},name),el('dd',{},value)]))

function aggregateNotes(totals) {
  const notes=[]
  if(totals.estimated) notes.push('Сумма включает оценки.')
  if(totals.partial) notes.push('Часть данных недоступна.')
  return notes.length ? notice(notes.join(' ')) : null
}

function sessionPicker(data,state,actions,side=false) {
  const rows=data.sessions || []
  const current=data.selectedSession
  const options = rows.map(row=>[row.id,sessionLabel(row)+' · '+amount(usage(row),'ток.')+(row.id===data.activeSessionId?' · активна':'')])
  if(current && !rows.some(row=>row.id===current.id)) options.unshift([current.id,sessionLabel(current)])
  return el('label',{class:side?'side-picker':'session-select'},label(side?'Сессия':'Сессия и рабочая область'),
    select('session',options,current?.id??state.sessionId,id=>actions.session(id),'Выбрать сессию'))
}

function noSession(data,state) {
  if(!data.project) return empty('Нет локального проекта','Выберите рабочую область локального проекта в Orca.')
  if(state.fromDay || state.toDay) return empty('За этот период нет сессий','Измените границы периода, чтобы увидеть другие сессии проекта.')
  if(isIndexing(data.diagnostics)) return empty('Идёт индексация','Сессии появятся по мере чтения локальной истории.')
  return empty('Пока нет сессий','Запустите агента в рабочей области этого проекта. Здесь появится его история.')
}

function isIndexing(d={}) {
  return d.indexing || d.backfilling || d.queued>0 || d.queueDepth>0 || d.state==='indexing'
}

function status(data) {
  const d=data.diagnostics || {}
  const notices=[]
  if(isIndexing(d)) notices.push(notice('Идёт индексация'+(d.queueDepth>0?' · в очереди '+count(d.queueDepth):'')+'.'))
  if(d.partial || d.truncated || d.coveragePartial) notices.push(notice('Обнаружена лишь часть источников проекта.'))
  const history=data.selectedSession?.historyReconciliation
  if(history?.duplicateFragments>0) notices.push(notice('В истории Orca повторилось записей · '+count(history.duplicateFragments)+'. Исключено '+count(history.duplicateTokens)+' ток.'))
  if(data.selectedSession?.unresolvedParent) notices.push(notice('Не удалось установить родительскую сессию.'))
  if(data.selectedSession?.missingSources && data.selectedSession?.available!==false) notices.push(notice('Часть журналов сессии недоступна.'))
  if(data.selectedSession?.available===false) notices.push(notice('Исходный текст недоступен. Сохранённая статистика доступна.'))
  return notices
}

function latestChange(row) {
  const last=row.latestChange
  if(!last) return row.updatedAt ? el('div',{class:'sidenote'},label('Последнее обновление'),el('span',{},when(row.updatedAt))) : null
  return el('div',{class:'sidenote'},label('Последнее изменение'),
    el('div',{class:'row wrap'},el('strong',{},known(last.total)?'+'+count(last.total)+' ток.':'Обновление истории'),meta(when(last.at,true))))
}

export function sidebar(data,state,actions) {
  const row=data.selectedSession, totals=usage(row)
  const header=el('header',{},el('h1',{},'Контекст агентов'),data.project&&el('div',{class:'crumb'},icon('folder'),data.project.name))
  const open=action('open-report',['Открыть отчёт',icon('link')],actions.open,{class:'primary',disabled:!data.project || state.opening})
  if(!row) return [header,...status(data),noSession(data,state),open]
  const entries=positiveEntries(totals,usageLabels)
  const bar=el('div',{class:'usage-bar','aria-hidden':true})
  for(const [k,n] of entries) {
    const piece=el('span',{class:'pattern-'+(Object.keys(usageLabels).indexOf(k)%5)})
    piece.style.backgroundColor='var(--'+k+')'
    piece.style.flexGrow=n
    bar.append(piece)
  }
  return [header,el('section',{class:'section stack'},
    data.sessions?.length>1 ? sessionPicker(data,state,actions,true) : el('div',{},label('Сессия'),el('h2',{},sessionName(row))),
    el('div',{},label('Всего за сессию'),el('div',{class:'metric-line'},number(amount(totals)),known(totals.total)&&el('span',{class:'unit-label'},'токенов'))),
    el('div',{class:'side-stat'},label('Из них субагенты'),el('strong',{},count(totals.subagents))),
    entries.length>0 && el('div',{},bar,legend(entries.map(x=>x[0]),usageLabels)),
    aggregateNotes(totals)),el('div',{class:'section'},latestChange(row),...status(data)),open]
}

function periodControl(state,a,session) {
  const range=action('period',[icon('calendar'), periodLabel(state.fromDay,state.toDay)],a.toggleRange,{'aria-expanded':String(!!state.rangeOpen),title:'Выбрать период'})
  if(!state.rangeOpen) return range
  const input=(key,title,value)=>el('label',{},label(title),el('input',{type:'date',key,value,'aria-label':title,oninput:e=>a.draftDate(key,e.target.value)}))
  return [range,el('div',{class:'controls date-controls'},input('fromDay','С',state.draftFrom),input('toDay','По',state.draftTo),action('apply-dates','Применить',a.applyDates),
    (session?.startedAt!=null || session?.updatedAt!=null) && action('session-day','День сессии',a.sessionDate), action('reset-date','Вся история',a.resetDate))]
}

function projectTop(data,state,a) {
  const project=data.project, totals=data.totals || {}, undated=data.undated || {}
  const header=el('header',{class:'header spread wrap'},
    el('div',{},project&&el('div',{class:'crumb'},icon('folder'),project.name),el('h1',{},'Контекст агентов')),
    project&&el('div',{class:'controls'},periodControl(state,a,data.selectedSession),action('sources',[icon('controls'),'Источники'],a.settings,{'aria-expanded':String(state.settingsOpen)})))
  if(!project) return [header]
  const metric=(title,metricTotals,small=false)=>el('div',{class:'metric'},label(title),
    el('div',{class:'metric-line'},number(amount(metricTotals),small),known(metricTotals.total)&&el('span',{class:'unit-label'},'ток.')))
  return [header,settingsPanel(state,a),el('div',{class:'metrics'},metric('Всего по проекту',totals),metric('Из них субагенты',{total:totals.subagents},true)),
    (state.fromDay||state.toDay) && undated.total>0 ? notice('Вне суммы за период · '+amount(undated)+' ток. без точной даты или сессии.') : null,
    !state.fromDay && !state.toDay && data.unassignedCoverage?.total>0 ? notice('Без привязки к конкретной сессии · '+amount(data.unassignedCoverage)+' ток.') : null,
    aggregateNotes(totals), ...status(data)]
}

function history(data,state,a) {
  const rows=data.sessions||[]
  if(!state.historyOpen) return null
  const list=el('ul',{class:'list'})
  rows.slice(0,state.historyLimit).forEach(row=>list.append(el('li',{},action('history-'+row.id,[
    el('span',{class:'stack-label'},el('strong',{},providerName(row.provider)),meta([row.workspaceName,when(row.startedAt??row.updatedAt),(row.afterClear || row.ordinal>1)?'после /clear':null].filter(Boolean).join(' · '))),
    el('span',{class:'num'},amount(usage(row),'ток.'))],()=>a.session(row.id),{class:'list-button','aria-current':String(row.id===data.selectedSession?.id)}))))
  return el('div',{class:'history',key:'history-scroll','data-scroll':'true'},list,
    (rows.length>state.historyLimit || data.sessionCount>rows.length) && action('more-history','Ещё сессии',a.moreHistory))
}

const sourceStatus = value => {
  if(value==null || value===false) return 'Нет данных'
  if(value===true) return 'Доступно'
  if(Array.isArray(value)) return value.map(sourceStatus).join(', ') || 'Нет данных'
  const names={present:'Доступно',available:'Доступно',partial:'Частично',unknown:'Неизвестно',none:'Нет',metadata:'Метаданные',journal:'Журнал',native:'Чат Orca',terminal:'Терминал',both:'Чат и терминал',hook:'Хук',unverified:'Не проверено',tokens:'Токены',call:'По вызовам',session:'На сессию',measured:'Данные провайдера',coarse:'Грубая оценка',unsupported:'Не поддерживается',unavailable:'Недоступно'}
  return typeof value==='string' ? names[value] || value : typeof value==='number'?String(value):'Частично'
}

function settingsPanel(state,a) {
  if(!state.settingsOpen) return null
  const group=el('section',{class:'audit stack','aria-label':'Источники и сбор'},el('h2',{},'Источники и сбор'))
  const config=state.settingsData
  if(!config) {group.append(meta('Загрузка сведений…'));return group}
  const d=config.diagnostics || {}
  const readings=[['Очередь',d.queueDepth??d.queued],['Прочитано, байт',d.bytesRead],['Пропущено записей',d.recordsSkipped??d.skipped],['Последнее обновление',d.lastUpdate??d.updatedAt]]
    .filter(([,v])=>v!=null).map(([k,v])=>[k,k==='Последнее обновление'?when(v):count(v)])
  if(readings.length) group.append(dl(readings))
  const names={discovery:'Обнаружение',identity:'Идентификация сессии',usage:'Расход',journal:'Журнал',boundaries:'Границы сессий',parent:'Связи агентов',lineage:'Родословная',hooks:'Наблюдения',coverage:'Покрытие',source:'Источник'}
  if(d.issues?.length) for(const issue of d.issues) group.append(notice(String(issue),true))
  for(const entry of config.providers || []) {
    const provider=entry.provider || entry.agent, details=el('details',{key:'provider-'+provider})
    const surfaces=sourceStatus(entry.surfaces??entry.surface??'unverified')
    details.append(el('summary',{},providerName(provider),' ',el('small',{},surfaces)),el('p',{class:'note'},entry.observed?'Обнаружен в проекте':'В проекте пока не наблюдался'))
    if(entry.modes?.length) {
      const modes={native:'Чат Orca',terminal:'Терминал',history:'Режим неизвестен'}
      details.append(el('table',{class:'data-table coverage-table','aria-label':'Покрытие истории проекта'},
        el('thead',{},el('tr',{},['Режим','Сессии','С журналом','Вызовы','Со счётчиками'].map(text=>el('th',{scope:'col'},text)))),
        el('tbody',{},entry.modes.map(row=>el('tr',{},el('th',{scope:'row'},modes[row.mode]??row.mode),
          [row.sessions,row.withJournal,row.calls,row.metered].map(value=>el('td',{},count(value))))))))
    }
    const fields={...entry,...entry.capabilities}
    const knownFields=Object.entries(names).filter(([key])=>fields[key]!=null).map(([key,title])=>[title,sourceStatus(fields[key])])
    if(knownFields.length) details.append(dl(knownFields))
    if(entry.gaps?.length) details.append(el('p',{class:'note'},sourceStatus(entry.gaps)))
    if(entry.reason || entry.note) details.append(el('p',{class:'note'},entry.reason || entry.note))
    if(entry.hookSupported) details.append(el('p',{class:'note'},entry.hookDescription || entry.description || 'Локальный хук наблюдает события этого агента.'),
      action('hook-'+provider,entry.hookEnabled?'Отключить хук':'Включить хук',()=>a.hook(provider,!entry.hookEnabled),{'aria-pressed':String(!!entry.hookEnabled),disabled:state.hookBusy===provider}))
    group.append(details)
  }
  if(!config.providers?.length) group.append(meta('Интеграции для этой рабочей области не обнаружены.'))
  return group
}

function chartBox(title,sub,graphic) {
  return el('div',{},el('div',{class:'section-title'},el('h2',{},title),sub&&el('span',{class:'small'},sub)),graphic)
}

function turnList(turns,state,a,stageId=null) {
  const filtered=stageId ? turns.filter(t=>t.stageIds?.includes(stageId)) : turns
  if(!filtered.length) return el('p',{class:'note'},'Запросы с доступными вызовами пока не обнаружены.')
  return el('ul',{class:'list'},filtered.slice(0,state.turnLimit).map(t=>el('li',{},action('turn-'+(stageId||'all')+'-'+t.id,[
    el('span',{class:'stack-label'},el('strong',{},turnName(t)),
      meta([when(t.at,true),t.task && ('Задача '+t.task),stageId && t.stageIds.length>1 && 'за весь запрос', t.totals?.subagents>0 && ('субагенты '+count(t.totals.subagents))].filter(Boolean).join(' · '))),
    el('span',{class:'row'},el('span',{class:'num'},amount(usage(t))),icon('next'))],()=>a.turn(t.id,stageId),{class:'list-button'}))),
    filtered.length>state.turnLimit && el('li',{},action('more-turns-'+(stageId||'all'),'Ещё запросы',a.moreTurns)))
}

function stages(session,state,a) {
  const list=session.stages||[]
  if(!list.length) return null
  return el('div',{class:'stage-list'},el('div',{class:'section-title'},el('h3',{},'Этапы сессии'),meta(count(list.length))),
    list.map(s=>el('details',{class:'stage',key:'stage-'+s.id},el('summary',{},stageName(s),' ',el('span',{},'· '+amount(usage(s),'ток.'))),
      (known(s.before) || known(s.after)) && el('p',{class:'note'},'Вход до сжатия · '+count(s.before,'ток.')+' · после · '+count(s.after,'ток.')),
      turnList(session.turns||[],state,a,s.id))))
}

function children(session,data,a,onlyTurn=null) {
  const list=(session.children || []).filter(child=>!onlyTurn || child.turnId===onlyTurn)
  const parent=session.parentId && data.sessions?.find(s=>s.id===session.parentId)
  if(!list.length && (!session.parentId || onlyTurn)) return null
  return el('div',{class:'section'},el('div',{class:'section-title'},el('h3',{},'Связи агентов'),icon('branch')),
    !onlyTurn && session.parentId && action('parent-'+session.parentId,'Родительская сессия'+(parent?' · '+providerName(parent.provider):''),()=>a.session(session.parentId)),
    el('ul',{class:'list'},list.map(ch=>el('li',{},action('child-'+ch.id,[
      el('span',{class:'stack-label'},providerName(ch.provider),meta('Субагент'+(ch.turnId?' · '+turnName(session.turns?.find(t=>t.id===ch.turnId)||{ordinal:1}):''))),
      el('span',{class:'num'},amount(usage(ch),'ток.'))],()=>a.session(ch.id),{class:'list-button'})))))
}

function callUsage(call) {
  if(!call) return null
  const val=(field,n)=>el('span',{},count(n),el('div',{class:'meta'},[basisName(call.usage?.[field]?.basis || (field==='input'?call.inputBasis:null)),call.usage?.[field]?.method].filter(Boolean).join(' · ')))
  const rows=[['Вход, включая кэш',val('input',call.input)],['Из них из кэша',val('cached',call.cached)],['Выход',val('output',call.output)],['Из них рассуждения',val('reasoning',call.reasoning)],['Всего',amount(usage(call))]]
  for(const [field,value] of Object.entries(call.fields || {})) if(typeof value==='number') rows.push([field,count(value)])
  return el('details',{class:'stage',key:'call-usage-'+call.id},el('summary',{},'Счётчики вызова'),dl(rows))
}

function itemTable(call,state,a) {
  const list=sortItems(call.items||[])
  const hasDelta=list.some(row=>Number.isFinite(row.delta))
  const table=el('table',{class:'data-table','aria-label':'Состав выбранного вызова'},
    el('thead',{},el('tr',{},el('th',{scope:'col',class:'origin-col'},'Источник'),
      el('th',{scope:'col'},'Операция и ссылка'),el('th',{scope:'col',class:'right token-col'},'Токены'),hasDelta&&el('th',{scope:'col',class:'right token-col'},'Δ входа'))))
  const body=el('tbody')
  for(const row of list.slice(0,state.itemLimit)) {
    const k=row.origin in originLabels ? row.origin : 'unknown'
    const key=rowKey(row), open=state.openItems.has(key), info=state.bodies.get(row.id)
    const shortRef=row.ref?.replace(/\b[\da-f]{64}\b/ig,hash=>hash.slice(0,12)+'…')
    const ref=[shortRef,basisName(row.basis)].filter(Boolean).join(' · ')
    const source=[row.operation,row.source].filter((s,i,arr)=>s&&arr.indexOf(s)===i).join(' · ')
    body.append(el('tr',{},el('td',{},action('item-'+key,[icon(open?'down':'next'),swatch(k,originLabels),originLabels[k]],()=>a.item(row),{class:'row-toggle','aria-expanded':String(open)})),
      el('td',{},el('div',{class:'source-name'},source||'—'),el('div',{class:'ref',title:row.ref},ref)),
      el('td',{class:'right'},itemCount(row.size,row.basis)),hasDelta&&el('td',{class:'right'},deltaText(row.delta))))
    if(open) {
      const content=el('div',{class:'body-box'},el('div',{class:'meta'},[basisName(row.basis),row.method,row.ref].filter(Boolean).join(' · ')))
      if(info?.text!=null) content.append(el('pre',{key:'body-'+key,'data-scroll':'true',tabindex:'0'},info.text || 'Пустой текст'))
      if(info?.available===false || row.hasLocator===false || state.sessionSourceMissing) content.append(notice('Исходный текст недоступен'))
      else if(info?.error) content.append(notice(info.error,true),action('retry-body-'+key,'Повторить',()=>a.body(row.id,info?.nextOffset??0)))
      else if(info?.loading || !info) content.append(meta('Загрузка фрагмента…'))
      else {
        if(info.trail?.length) content.append(action('previous-body-'+key,'Предыдущий фрагмент',()=>a.body(row.id,info.trail.at(-1))))
        if(info.nextOffset!=null) content.append(action('more-body-'+key,'Следующий фрагмент',()=>a.body(row.id,info.nextOffset)))
      }
      body.append(el('tr',{},el('td',{colspan:hasDelta?4:3},content)))
    }
  }
  const c=call.composition||{}
  if(c.unattributed>0) body.append(el('tr',{},el('td',{},swatch('unattributed',originLabels),' ',originLabels.unattributed),el('td',{},'Разница с измеренным входом'),el('td',{class:'right'},count(c.unattributed)),hasDelta&&el('td',{class:'right'},'—')))
  table.append(body)
  const total=call.itemCount??list.length
  return [list.length || c.unattributed>0 ? table : el('p',{class:'note'},'Для этого вызова нет доступных строк входа.'),
    (list.length>state.itemLimit || total>list.length) && el('div',{class:'pager'},action('more-items','Ещё источники',a.moreItems),meta('Показано '+Math.min(state.itemLimit,list.length)+' из '+total))]
}

function rowMode(call) {
  return modeLabels[call?.composition?.mode] || modeLabels.partial
}

function callDetail(turn,call,state,a) {
  if(!call) return empty('Нет данных о вызовах','У источника есть только сводная статистика.')
  const calls=turn?.calls||[], index=calls.findIndex(c=>c.id===call.id), c=call.composition||{}
  const prevNext=el('div',{class:'controls'},action('previous-call',icon('prev'),()=>a.call(calls[index-1].id),{class:'pill-button','aria-label':'Предыдущий вызов',title:'Предыдущий вызов',disabled:index<=0}),
    action('next-call',icon('next'),()=>a.call(calls[index+1].id),{class:'pill-button','aria-label':'Следующий вызов',title:'Следующий вызов',disabled:index<0 || index>=calls.length-1}))
  const undetermined=c.unknownItems>0
  const removed=call.removed||[]
  return el('section',{},el('div',{class:'section-title'},el('h2',{},callName(call)+' · состав'),prevNext),
    el('p',{class:'note'},[rowMode(call),'Вход '+count(call.input,'ток.'),when(call.at,true)].join(' · ')),
    c.excess>0 && notice('Оценки источников выше измеренного входа на '+count(c.excess)+' ток. Масштаб разбивки · '+count(c.scale)+' ток.',true),
    undetermined && notice('Есть источники неизвестного размера · '+count(c.unknownItems)+'.'),
    call.inputDelta!=null && el('p',{class:'note'},'Изменение входа · '+deltaText(call.inputDelta)+' ток.'),
    ...itemTable(call,state,a),
    removed.length>0 && el('details',{key:'removed-'+call.id,class:'stage'},el('summary',{},'Вышли из контекста · '+count(removed.length)),
      dl(removed.slice(0,state.itemLimit).map(r=>[[originLabels[r.origin],r.source||r.operation].filter(Boolean).join(' · '),deltaText(r.delta)])),
      removed.length>state.itemLimit && action('more-removed','Ещё строки',a.moreRemoved)),
    call.observations?.length>0 && el('details',{key:'observations-'+call.id,class:'stage'},el('summary',{},'Наблюдения инструментов · '+count(call.observations.length)),dl(call.observations.map(r=>[[r.operation,r.source].filter(Boolean).join(' · '),when(r.at,true)]))),
    callUsage(call))
}

function consumption(session,data,state,a) {
  const turns=session.turns||[]
  const steps=turns.map(t=>({id:t.id,label:turnName(t),number:t.ordinal,values:usage(t),totals:usage(t)}))
  return el('div',{class:'split'},el('div',{class:'chart-side'},chartBox('Расход по запросам',amount(usage(session),'ток.'),chart({steps,labels:usageLabels,selected:state.turnId,page:state.chartPage,setPage:a.chartPage,onSelect:a.turn,key:'usage',title:'Расход токенов по запросам'})),stages(session,state,a),children(session,data,a)),
    el('section',{class:'detail-side'},el('div',{class:'section-title'},el('h2',{},'Запросы'),meta(count(turns.length))),turnList(turns,state,a),
      !turns.length && notice(session.reason || 'Детализация по запросам отсутствует в доступной истории.')))
}

function composition(session,data,state,a) {
  const turn=data.selectedTurn, calls=turn?.calls||[], call=data.selectedCall
  const stageById=new Map((session.stages||[]).map(s=>[s.id,s]))
  const steps=calls.map((c,i)=>({id:c.id,label:callName(c),number:c.ordinal,values:c.composition?.counts||{},
    totals:{total:c.composition?.scale,estimated:(c.composition?.measuredInput==null || c.composition?.excess>0) && (c.composition?.basis?.coarse>0 || c.composition?.basis?.tokenizer>0)},
    basis:[rowMode(c),compositionBasis(c.composition?.basis)].join(' · '),
    basisByKey:Object.fromEntries(Object.entries(c.composition?.basisByOrigin||{}).map(([origin,sizes])=>[origin,compositionBasis(sizes)])),stage:stageById.has(c.stageId)?stageName(stageById.get(c.stageId)):null,
    boundary:i>0 && c.stageId!==calls[i-1].stageId}))
  const turnPicker=select('turn',(session.turns||[]).map(t=>[t.id,turnName(t)+' · '+amount(usage(t),'ток.')]),turn?.id,id=>a.turn(id),'Выбрать запрос')
  const currentAlignedStage=stageById.get(call?.stageId)
  return el('div',{class:'split'},el('div',{class:'chart-side'},el('div',{class:'section-title'},el('h2',{},'Состав по вызовам'),turnPicker),
    chart({steps,labels:originLabels,selected:call?.id,page:state.chartPage,setPage:a.chartPage,onSelect:a.call,key:'composition',title:'Состав входа модели по вызовам'}),
    currentAlignedStage&&el('p',{class:'note'},'Этап · '+stageName(currentAlignedStage)),
    children(session,data,a,turn?.id || null), stages(session,state,a)),
    el('div',{class:'detail-side'},callDetail(turn,call,state,a)))
}

export function report(data,state,a) {
  const row=data.selectedSession
  const header=projectTop(data,state,a)
  if(!row) return [...header,noSession(data,state)]
  return [...header,el('section',{class:'section'},el('div',{class:'session-nav spread wrap'},sessionPicker(data,state,a),
    action('history',[icon('history'),'История'],a.history,{'aria-expanded':String(state.historyOpen)})),history(data,state,a)),
    el('section',{class:'analysis'},el('div',{class:'spread wrap'},el('div',{class:'segmented',role:'group','aria-label':'Вид отчёта'},
      action('usage-view','Расход',()=>a.mode('usage'),{'aria-pressed':String(state.mode==='usage')}),
      action('composition-view','Состав',()=>a.mode('composition'),{'aria-pressed':String(state.mode==='composition'),disabled:!row.turns?.length})),
      el('span',{class:'meta session-totals'},[(state.fromDay||state.toDay?'За период ':'Всего за сессию ')+amount(usage(row),'ток.'), 'из них субагенты '+count(usage(row).subagents),
        (state.fromDay||state.toDay)&&'за всю сессию '+amount(row.lifetime,'ток.'),(row.afterClear || row.ordinal>1)&&'после /clear'].filter(Boolean).join(' · '))),
    state.mode==='composition'?composition(row,data,state,a):consumption(row,data,state,a))]
}
