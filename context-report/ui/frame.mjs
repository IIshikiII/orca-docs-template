import {requestReport} from './transport.mjs'
import {action, el, empty, notice} from './dom.mjs'
import {pageForStep} from './chart.mjs'
import {dateBounds, decodeLauncher, localDay, rowKey} from './model.mjs'
import {report, sidebar} from './views.mjs'

const app = document.getElementById('app')
const side = document.body.dataset.surface==='summary'
const api = window.orca
const request = (name, args) => requestReport(api.plugin,name,args)
const fields = ['sessionId','turnId','callId']
const keys = {sessionId:'selectedSession',turnId:'selectedTurn',callId:'selectedCall'}
let data, projectBinding, bindingReady=side, revision=0, updateTimer, pendingLive=false, busy=0, errorText='', renderFocus=null
let settingsRequest=0
const state = {
  mode:'usage', sessionId:null, turnId:null, callId:null, chartPage:0,
  fromDay:'', toDay:'', draftFrom:'', draftTo:'', rangeOpen:false, historyOpen:false, settingsOpen:false, settingsData:null,
  itemLimit:24, historyLimit:30, turnLimit:30, openItems:new Map(), bodies:new Map(),
  opening:false, hookBusy:null, sessionSourceMissing:false
}
const scrollByView = new Map()
const disposables=[]
function on(d) { if(d) disposables.push(d) }
const currentKey=()=>[projectBinding ?? data?.project?.id,state.sessionId,state.mode,state.mode==='composition'?state.turnId:''].join('|')
const scroll=()=>({x:window.scrollX,y:window.scrollY})
const selectedProject=()=>projectBinding || data?.project?.id
const scoped=()=>({...(selectedProject()&&{projectId:selectedProject()}),sessionId:state.sessionId,turnId:state.turnId,callId:state.callId})
function clearItems() {
  state.openItems.clear();state.bodies.clear();state.itemLimit=24
}
function resetSelection() {
  for(const key of fields) state[key]=null
  clearItems()
  state.chartPage=0; state.mode='usage'; state.turnLimit=30
}

function friendly(error) {
  const reasons={invalid_params:'Параметры отчёта или привязка проекта недействительны.',not_permitted:'Orca не разрешила это действие.', unavailable:'Рабочий процесс временно недоступен.',unknown_method:'Обработчик отчёта недоступен. Проверьте версию плагина.',timeout:'Рабочий процесс не успел ответить.',conflict:'Файл отчёта уже существует с другим содержимым.',action_failed:'Не удалось выполнить действие.'}
  const msg=typeof error?.message==='string'?error.message:''
  // The worker returns actionable errors in Russian, without body content.
  return /[А-Яа-яЁё]/u.test(msg) ? msg : reasons[error?.code] || 'Не удалось получить данные отчёта.'
}

function keyNode(key) {
  return key==null ? null : app.querySelector('[data-key="'+CSS.escape(String(key))+'"]')
}

function draw(targetScroll) {
  const focused=app.contains(document.activeElement)?document.activeElement.dataset.key:null
  const preserved=[...app.querySelectorAll('[data-scroll]')].map(n=>[n.dataset.key,n.scrollLeft,n.scrollTop])
  const expanded=[...app.querySelectorAll('details[open][data-key]')].map(n=>n.dataset.key)
  const pos=targetScroll??scroll()
  const nodes=data ? (side?sidebar:report)(data,state,actions) : [
    errorText ? empty('Отчёт недоступен',errorText) : el('p',{role:'status',class:'note'},'Загрузка отчёта…')]
  if(errorText && data) nodes.unshift(el('div',{role:'alert'},notice(errorText,true)))
  if(errorText && bindingReady) nodes.push(action('retry','Повторить',()=>refresh()))
  app.replaceChildren(...nodes.flat(Infinity).filter(n=>n!=null && n!==false))
  for(const key of expanded) {const n=keyNode(key);if(n)n.open=true}
  for(const [key,x,y] of preserved) {const n=keyNode(key);if(n){n.scrollLeft=x;n.scrollTop=y}}
  const focus=keyNode(renderFocus)||keyNode(focused)
  renderedFocus(focus)
  window.scrollTo(pos.x,pos.y)
}
function renderedFocus(node) {
  renderFocus=null
  if(node) node.focus({preventScroll:true})
}

function changeView(next) {
  scrollByView.set(currentKey(),scroll())
  next()
  return scrollByView.get(currentKey())||{x:0,y:0}
}

function retainPage(first, previous, page) {
  if(!page?.more || !previous || first.length>=previous.length) return first
  const ids=new Set(first.map(x=>x.id))
  return [...first,...previous.slice(first.length).filter(x=>!ids.has(x.id))]
}

async function refresh({position, live=false, includeCurrent=true, stageId=null, explicitSession=false}={}) {
  if(!bindingReady) return
  const rev=++revision
  let range
  try { range=dateBounds(state.fromDay,state.toDay) } catch(error) {errorText=error.message;draw();return}
  busy++
  try {
    const args={...scoped(),...range,summaryOnly:side,sessionLimit:state.historyLimit,itemLimit:side?1:state.itemLimit}
    // A sidebar discovers the focused project anew on every notification.
    if(side) delete args.projectId
    const next=await request('read',args)
    if(rev!==revision) return
    if(projectBinding && next.project?.id!==projectBinding) throw new Error('Отчёт привязан к другому проекту. Выберите его рабочую область в Orca.')
    const projectChanged=data?.project?.id!==next.project?.id
    if(projectChanged && data) {
      resetSelection()
      state.historyOpen=false;state.settingsOpen=false;state.settingsData=null;state.rangeOpen=false
      state.historyLimit=30;state.fromDay='';state.toDay='';scrollByView.clear()
    }
    if(explicitSession && state.sessionId && next.selectedSession?.id!==state.sessionId && (state.fromDay || state.toDay)) {
      state.fromDay='';state.toDay='';state.rangeOpen=false
      return refresh({position,includeCurrent:false})
    }
    const firstChoice=includeCurrent && (!state.sessionId || projectChanged) && ((side && next.activeSessionId) || next.currentSessionId)
    if(firstChoice && next.selectedSession?.id!==firstChoice) {
      data=next;state.sessionId=firstChoice
      return refresh({position,includeCurrent:false})
    }
    if(stageId && next.selectedTurn?.calls?.length) {
      const first=next.selectedTurn.calls.find(c=>c.stageId===stageId)
      if(first && first.id!==next.selectedCall?.id) {
        state.callId=first.id
        return refresh({position,includeCurrent:false})
      }
    }
    if(live && !projectChanged && data) {
      next.sessions=retainPage(next.sessions||[],data.sessions,next.pagination?.sessions)
      if(next.selectedCall && next.selectedCall.id===data.selectedCall?.id) {
        next.selectedCall.items=retainPage(next.selectedCall.items||[],data.selectedCall.items,next.pagination?.items)
      }
    }
    if(data?.selectedCall?.id!==next.selectedCall?.id || data?.selectedSession?.id!==next.selectedSession?.id) clearItems()
    if(next.selectedSession?.available===false) state.bodies.clear()
    state.sessionSourceMissing=next.selectedSession?.available===false
    data=next
    data.sessionCount=data.pagination?.sessions?.total??data.sessions?.length
    if(data.selectedCall) data.selectedCall.itemCount=data.pagination?.items?.total??data.selectedCall.itemCount
    for(const f of fields) state[f]=data[keys[f]]?.id??null
    if(!live && !side) {
      const steps=state.mode==='usage'?data.selectedSession?.turns:data.selectedTurn?.calls
      state.chartPage=pageForStep(steps || [],state.mode==='usage'?state.turnId:state.callId)
    }
    errorText=''
    draw(position)
    if(live && !state.sessionSourceMissing) {
      for(const id of new Set(state.openItems.values())) {
        const info=state.bodies.get(id)
        if(!info || info.loading || !state.bodies.has(id) || rev!==revision) continue
        await loadBody(id,info.offset??0,true)
      }
    }
  } catch(error) {
    if(rev===revision) {
      if(projectBinding && error?.code==='invalid_params') {data=null;clearItems()}
      errorText=friendly(error);draw(position)
    }
  } finally {
    busy--
    if(!busy && pendingLive) schedule()
  }
}

function schedule() {
  pendingLive=true
  if(!bindingReady || updateTimer || busy || document.visibilityState==='hidden') return
  // Preserve a native date/select picker while it is accepting input.
  if(['INPUT','SELECT'].includes(document.activeElement?.tagName)) return
  updateTimer=setTimeout(()=>{
    updateTimer=null
    if(!pendingLive || document.visibilityState==='hidden') return
    pendingLive=false
    void refresh({live:true})
  },120)
}

async function loadSettings() {
  const id=++settingsRequest, projectId=selectedProject()
  try {
    const result=await request('settings',{projectId})
    if(id!==settingsRequest || projectId!==selectedProject() || !state.settingsOpen)return
    state.settingsData=result
    draw()
  } catch(error) {if(id===settingsRequest){errorText=friendly(error);state.settingsData={};draw()}}
}

async function more(kind) {
  const isHistory=kind==='sessions'
  const previous=isHistory?data.sessions:data.selectedCall.items
  const display=isHistory?'historyLimit':'itemLimit'
  const offset=previous.length, add=isHistory?30:24
  state[display]+=add
  if(offset>=state[display] || !data.pagination?.[kind]?.more) {draw();return}
  const rev=++revision
  try {
    const next=await request('read',{...scoped(),...dateBounds(state.fromDay,state.toDay),sessionLimit:isHistory?add:1,
      sessionOffset:isHistory?offset:0,itemLimit:isHistory?1:add,itemOffset:isHistory?0:offset})
    if(rev!==revision) return
    const chunk=isHistory?next.sessions:next.selectedCall?.items
    if(!Array.isArray(chunk))return
    const ids=new Set(previous.map(x=>x.id))
    previous.push(...chunk.filter(x=>!ids.has(x.id)))
    data.pagination[kind]=next.pagination?.[kind] || {offset,total:previous.length,more:false}
    draw()
  } catch(error) {if(rev===revision){errorText=friendly(error);draw()}}
}

async function loadBody(itemId,offset=0,background=false) {
  const callId=state.callId, projectId=selectedProject(), bodies=state.bodies
  const old=bodies.get(itemId)
  if(old?.loading || state.sessionSourceMissing) return
  const pending={...(old || {}),loading:true,error:null}
  bodies.set(itemId,pending); if(!background) draw()
  try {
    const result=await request('body',{...scoped(),projectId,itemId,offset})
    if(callId!==state.callId || projectId!==selectedProject() || bodies.get(itemId)!==pending) return
    const available=result?.available!==false && typeof result?.text==='string'
    const chunk=available?result.text:''
    // Keep one bounded page on screen. A deleted source never retains a cached body.
    const trail=old?.trail || []
    const history=offset===(old?.nextOffset ?? -1) ? [...trail,old?.offset??0] : trail.includes(offset) ? trail.slice(0,trail.lastIndexOf(offset)) : trail
    bodies.set(itemId,{available,text:available?chunk:null,offset,trail:history,nextOffset:result?.nextOffset??null,loading:false})
  } catch(error) {
    if(callId!==state.callId || projectId!==selectedProject() || bodies.get(itemId)!==pending) return
    bodies.set(itemId,{...old,error:friendly(error),nextOffset:offset,loading:false})
  }
  draw()
}

const actions = {
  async open() {
    state.opening=true;draw()
    try { await request('open',{projectId:selectedProject(),sessionId:state.sessionId});errorText='' }
    catch(error){errorText=friendly(error)}
    finally {state.opening=false;draw()}
  },
  session(id,explicitSession=false) {
    const pos=changeView(()=>{resetSelection();state.sessionId=id;state.historyOpen=false})
    void refresh({position:pos,includeCurrent:false,explicitSession})
  },
  turn(id,stageId=null) {
    const pos=changeView(()=>{if(id!==state.turnId){state.callId=null;clearItems()}state.turnId=id;state.mode='composition'})
    renderFocus='turn'
    void refresh({position:pos,includeCurrent:false,stageId})
  },
  call(id) {
    state.callId=id;clearItems()
    void refresh({includeCurrent:false})
  },
  mode(mode) {
    if(state.mode===mode)return
    const pos=changeView(()=>{state.mode=mode})
    const steps=mode==='usage'?data.selectedSession?.turns:data.selectedTurn?.calls
    state.chartPage=pageForStep(steps||[],mode==='usage'?state.turnId:state.callId)
    draw(pos)
  },
  chartPage(page,edge) {
    state.chartPage=page
    if(edge) {
      const steps=state.mode==='usage'?data.selectedSession.turns:data.selectedTurn.calls
      const index=edge==='last'?Math.min(steps.length-1,(page+1)*48-1):page*48
      renderFocus=(state.mode==='usage'?'usage-':'composition-')+steps[index].id
    }
    draw()
  },
  item(row) {
    const key=rowKey(row)
    if(state.openItems.delete(key)) {
      if(![...state.openItems.values()].includes(row.id)) state.bodies.delete(row.id)
      draw();return
    }
    state.openItems.set(key,row.id)
    if(row.hasLocator===false || state.sessionSourceMissing || state.bodies.has(row.id)) draw()
    else void loadBody(row.id)
  },
  body:loadBody,
  moreItems:()=>void more('items'), moreHistory:()=>void more('sessions'),
  moreRemoved:()=>{state.itemLimit+=24;draw()},
  moreTurns:()=>{state.turnLimit+=30;draw()},
  toggleRange() {
    state.rangeOpen=!state.rangeOpen
    state.draftFrom=state.fromDay;state.draftTo=state.toDay
    draw()
  },
  draftDate(key,value) {
    state[key==='fromDay'?'draftFrom':'draftTo']=value
  },
  applyDates() {
    try {dateBounds(state.draftFrom,state.draftTo)} catch(error){errorText=error.message;draw();return}
    state.fromDay=state.draftFrom;state.toDay=state.draftTo
    state.rangeOpen=false;state.historyLimit=30
    void refresh({includeCurrent:false})
  },
  sessionDate() {
    const day=localDay(data?.selectedSession?.startedAt ?? data?.selectedSession?.updatedAt)
    if(!day)return
    state.fromDay=day;state.toDay=day;state.rangeOpen=false;state.historyLimit=30
    void refresh({includeCurrent:false})
  },
  resetDate() {
    state.fromDay='';state.toDay='';state.rangeOpen=false;state.historyLimit=30
    void refresh({includeCurrent:false})
  },
  history() {state.historyOpen=!state.historyOpen;draw()},
  settings() {
    state.settingsOpen=!state.settingsOpen;state.settingsData=null;settingsRequest++;draw()
    if(state.settingsOpen)void loadSettings()
  },
  async hook(provider,enabled) {
    state.hookBusy=provider;draw()
    try {await request('hook',{projectId:selectedProject(),agent:provider,enabled});await loadSettings()}
    catch(error){errorText=friendly(error)}
    finally {state.hookBusy=null;draw()}
  }
}

function launcher(doc) {
  try {
    const id=decodeLauncher(doc.content)
    if(bindingReady && id===projectBinding)return
    projectBinding=id;bindingReady=true;data=null;resetSelection()
    void refresh()
  } catch(error) {
    revision++;bindingReady=false;projectBinding=null;data=null;resetSelection()
    errorText=friendly(error);draw()
  }
}

function start() {
  on(api.plugin.on('report.changed',schedule))
  on(api.plugin.on('report.selection',event=>{
    if(side || !bindingReady || event?.projectId!==projectBinding || !event.sessionId)return
    actions.session(event.sessionId,true)
  }))
  on(api.on('theme',()=>{if(data)draw()}))
  let resizeFrame, lastWidth=window.innerWidth
  window.addEventListener('resize',()=>{
    if(side || !data || lastWidth===window.innerWidth)return
    lastWidth=window.innerWidth
    cancelAnimationFrame(resizeFrame)
    resizeFrame=requestAnimationFrame(()=>{if(data)draw()})
  })
  document.addEventListener('visibilitychange',()=>{if(!document.hidden && pendingLive)schedule()})
  document.addEventListener('focusout',()=>{if(pendingLive)queueMicrotask(schedule)})
  if(side) void refresh()
  else {
    if(!api.document) throw new Error('Откройте отчёт во вкладке редактора Orca.')
    on(api.document.onDidChange(launcher))
  }
}

try {start()} catch(error) {errorText=friendly(error);draw()}

window.addEventListener('pagehide',()=>{
  clearTimeout(updateTimer)
  for(const d of disposables) d.dispose?.()
  state.bodies.clear()
},{once:true})
