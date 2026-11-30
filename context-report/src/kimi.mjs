import {readdir,readFile,realpath,stat} from 'node:fs/promises'
import {basename,isAbsolute,join,relative,resolve,sep} from 'node:path'
import {createHash} from 'node:crypto'
import {measure} from './providers/tokens.mjs'

// Kimi Code uses a project registry and a wire-v1 stream per agent.
export async function* discoverKimi({home,workspaces,sessions=[],signal,env=process.env}) {
  const roots=new Set([env.KIMI_CODE_HOME || join(home,'.kimi-code'),...sessions.filter(s=>s.provider==='kimi' && isAbsolute(s.accountHome || '')).map(s=>s.accountHome)])
  const owners=new Map()
  for(const w of workspaces) {
    const dir=await realpath(w.path).catch(()=>null)
    if(dir) owners.set(dir, owners.has(dir) ? null : w.id)
  }
  for(const root of roots) {
    const registry=join(root,'projects.json')
    const meta=await stat(registry).catch(()=>null)
    if(!meta || meta.size>2*1024*1024) continue
    let projects
    try { projects=JSON.parse(await readFile(registry,'utf8')).projects } catch {continue}
    for(const [key,p] of Object.entries(projects || {})) {
      if(signal?.aborted) return
      if(!/^[\w.-]+$/.test(key) || key==='.' || key==='..' || typeof p?.root!=='string') continue
      const cwd=await realpath(p.root).catch(()=>null), workspaceId=owners.get(cwd)
      if(!workspaceId) continue
      const dir=join(root,'sessions',key)
      for(const session of await readdir(dir,{withFileTypes:true}).catch(()=>[])) {
        if(signal?.aborted) return
        if(!session.isDirectory() || !/^session_[\w-]{1,110}$/.test(session.name)) continue
        const agents=join(dir,session.name,'agents')
        for (const agent of await readdir(agents,{withFileTypes:true}).catch(()=>[])) {
          if(!agent.isDirectory() || !/^[\w.-]+$/.test(agent.name)) continue
          const path=join(agents,agent.name,'wire.jsonl'), file=await stat(path).catch(()=>null)
          if(!file?.isFile() || await realpath(path).catch(()=>null)!==join(await realpath(dir),session.name,'agents',agent.name,'wire.jsonl')) continue
          const match=sessions.find(s=>s.provider==='kimi' && s.workspaceId===workspaceId &&
            [session.name,session.name.slice(8)].includes(s.nativeId))
          const main=match?.nativeId || session.name
          const nativeId=agent.name==='main' ? main : main+'/'+agent.name
          yield {key:'kimi|'+nativeId+'|'+path,path,provider:'kimi',nativeId,workspaceId,cwd,
            ...(agent.name!=='main' && {parentNativeId:main})}
        }
      }
    }
  }
}

const sha256 = value => createHash('sha256').update(value).digest('hex')
const fileLimit = 64
const instructionPath = path => typeof path==='string' && path.length<=500 && isAbsolute(path) &&
  basename(path).toLowerCase()==='agents.md' && !/[<>\u0000-\u001f]/.test(path)

function instructionHashes(files) {
  const hashes={}
  if (!files || typeof files!=='object' || Array.isArray(files)) return hashes
  let count=0
  for (const path in files) {
    if (++count > fileLimit) return {}
    if (instructionPath(path) && typeof files[path]==='string' && /^[0-9a-f]{64}$/i.test(files[path])) {
      hashes[sha256(path)]=files[path].toLowerCase()
    }
  }
  return hashes
}

// A path marker alone can also occur in file content. Require the bounded
// provider envelope, its complete declared path set and independently recorded
// digests of the trimmed instruction bodies. Keep wrappers in the system input.
function instructionPlan(prompt, paths, cwd, model) {
  if (!Array.isArray(paths) || !paths.length || paths.length>fileLimit || !paths.every(instructionPath)) return null
  const declared = new Set(paths)
  if (declared.size!==paths.length) return null
  const intro=/^The applicable `AGENTS\.md` instructions are:\r?\n\r?\n`{7}\r?\n/gm
  const header=intro.exec(prompt)
  if (!header || intro.exec(prompt)) return null
  const start=header.index+header[0].length
  const fence=/^`{7}\r?$/gm
  fence.lastIndex=start
  const close=fence.exec(prompt)
  if (!close) return null
  const marker=/^<!-- From: ([^\r\n]+?) -->\r?\n/gm
  marker.lastIndex=start
  const markers=[]
  for (let m; (m=marker.exec(prompt)) && m.index<close.index;) {
    if (!declared.delete(m[1])) return null
    markers.push({path:m[1],start:m.index,end:marker.lastIndex})
  }
  if (declared.size || markers[0]?.start!==start) return null
  const pieces=[]
  function piece(start,end,origin,source,proof) {
    const text=prompt.slice(start,end)
    pieces.push({origin,source,range:[start,end],...measure(text,model),...proof})
  }
  let cursor=0
  markers.forEach((m,i)=>{
    const raw=prompt.slice(m.end,markers[i+1]?.start ?? close.index)
    const body=raw.trim()
    const from=m.end+raw.length-raw.trimStart().length, to=from+body.length
    if (cursor<from) piece(cursor,from,'system','Kimi Code')
    const rel=cwd && relative(cwd,m.path)
    const label=rel && rel!=='..' && !rel.startsWith('..'+sep) && !isAbsolute(rel) ? rel : m.path
    piece(from,to,'instructions',label,{pathHash:sha256(m.path),bodyHash:sha256(body)})
    cursor=to
  })
  if (cursor<prompt.length) piece(cursor,prompt.length,'system','Kimi Code')
  return pieces
}

function verifiedSlices(plan, hashes) {
  if (!plan || !plan.pieces.every(p=>!p.pathHash || hashes?.[p.pathHash]===p.bodyHash)) return []
  const originalItemId='kimi:'+plan.loc.hash+':systemPrompt'
  const pieces=plan.pieces.map(({origin,source,range,size,basis,method},i)=>{
    const itemId=originalItemId+':slice:'+i
    return {type:'item',id:itemId,itemId,detached:true,at:plan.at,origin,source,operation:'profile.bind',
      size,basis,method,locator:{...plan.loc,field:['systemPrompt'],range}}
  })
  return [...pieces,{type:'item-split',id:originalItemId+':split',originalItemId,itemIds:pieces.map(p=>p.itemId),at:plan.at}]
}

export function decodeKimi(record,loc,source,state) {
  const id='kimi:'+loc.hash, at=Number.isFinite(record.time) ? record.time : null
  const events=[], e=record.event || {}
  const emit=(type,native,rest={})=>{
    events.push({type,id:native,at,...rest})
    if (state.kimiStage && loc.offset < state.reconcileThrough && (type==='call' || type==='item' && !rest.detached)) {
      events.push({type:'decoderRepair',id:'kimi-stage:'+native,at,compactId:state.kimiStage,
        ...(type==='call' ? {callId:rest.callId} : {itemId:rest.itemId})})
    }
  }
  const safe=v=>typeof v==='string' && /^[\w./:-]{1,200}$/.test(v) ? v : null
  const item=(field,origin,operation,label,format) => {
    const value=field.reduce((v,k)=>v!=null && Object.hasOwn(v,k) ? v[k] : null,record)
    const text=typeof value==='string' ? value : format==='json' && value!=null ? JSON.stringify(value) : undefined
    const itemId=id+':'+field.join('.')
    emit('item',itemId,{itemId,origin,operation,source:label,...measure(text,state.model),
      locator:text==null ? undefined : {...loc,field,format}})
  }
  const turn=value=>Number.isInteger(value) || typeof value==='string' && /^\d{1,12}$/.test(value) ? 'turn:'+value : null
  const freeze=()=> {
    if(state.kimiStep && !state.kimiFrozen) {
      emit('call',state.kimiStep,{callId:state.kimiStep,turnId:state.turn,mode:'partial'})
      state.kimiFrozen=true
    }
  }
  switch(record.type) {
    case 'metadata':
      if(source.parentNativeId) emit('lineage','parent:'+source.nativeId,{parentNativeId:source.parentNativeId})
      break
    case 'changeNotifier.snapshot': {
      state.kimiInstructionHashes=instructionHashes(record.agentsMdFiles)
      const split=verifiedSlices(state.kimiPendingProfile,state.kimiInstructionHashes)
      if (split.length) {
        events.push(...split)
        delete state.kimiPendingProfile
      }
      break
    }
    case 'profile.bind': {
      state.model=safe(record.modelAlias)
      delete state.kimiPendingProfile
      if(typeof record.systemPrompt!=='string') break
      const pieces=instructionPlan(record.systemPrompt,record.agentsMdPaths,source.cwd,state.model)
      const plan=pieces && {pieces,loc,at}
      const split=verifiedSlices(plan,state.kimiInstructionHashes)
      if (split.length) events.push(...split)
      else {
        item(['systemPrompt'],'system','profile.bind','Kimi Code')
        // A later snapshot may certify this profile. Checkpoints retain only
        // bounded ranges, provenance, measurements, hashes and the record locator.
        if (plan) state.kimiPendingProfile=plan
      }
      break
    }
    case 'turn.prompt':
      state.turn=turn(record.turnId) || safe(record.promptId) || id
      emit('turn',state.turn,{turnId:state.turn})
      break
    case 'full_compaction.begin':
      state.kimiCompactTrigger=record.source==='auto' || record.source==='manual' ? record.source : null
      break
    case 'full_compaction.complete':
    case 'full_compaction.cancel':
      delete state.kimiCompactTrigger
      break
    case 'context.apply_compaction': {
      // Only the committed replacement changes the input. The surrounding
      // begin, cancellation and completion notifications carry no other stage.
      const count=value=>Number.isSafeInteger(value) && value>=0 ? value : undefined
      const field=typeof record.contextSummary==='string' ? 'contextSummary' :
        typeof record.summary==='string' ? 'summary' : null
      if (count(record.compactedCount ?? record.count)==null || (!field && !Array.isArray(record.summary?.content))) break
      state.kimiStage=id
      emit('compact',id,{automatic:state.kimiCompactTrigger==='auto',before:count(record.tokensBefore),
        after:count(record.tokensAfter),retainedItemIds:state.kimiProfileItems ?? []})
      if (field) item([field],'summary','context.apply_compaction',null)
      else record.summary.content.forEach((part,i)=>item(['summary','content',i,...(typeof part?.text==='string'?['text']:[])],
        'summary','context.apply_compaction',null))
      delete state.kimiTools
      delete state.kimiCompactTrigger
      break
    }
    case 'context.append_message': {
      const m=record.message
      if(!Array.isArray(m?.content)) break
      const injected=m.origin?.kind==='injection'
      const origin=injected ? 'system' : ({user:'user',assistant:'assistant',system:'system',tool:'command'}[m.role] ?? 'unknown')
      if(m.role==='assistant' && !injected) freeze()
      const variant=injected && typeof m.origin.variant==='string' && /^[a-z][a-z_]{0,63}$/.test(m.origin.variant) ? m.origin.variant : null
      m.content.forEach((v,i)=>item(['message','content',i,...(typeof v?.text==='string'?['text']:[])],
        origin,injected?'injection':'context.append_message',variant))
      break
    }
    case 'llm.tools_snapshot':
      if(Array.isArray(record.tools) && record.hash!==state.kimiTools) {
        record.tools.forEach((t,i)=>item(['tools',i],'tools','llm.tools_snapshot',safe(t?.name),'json'))
        state.kimiTools=safe(record.hash) ?? createHash('sha256').update(JSON.stringify(record.tools)).digest('hex')
      }
      break
    case 'usage.record': freeze(); break // the same usage is finalized at step.end
    case 'context.append_loop_event': {
      if(e.type==='step.begin') {
        state.kimiStep=safe(e.uuid) || id
        state.kimiFrozen=false
      } else if(e.type==='step.end' && state.kimiStep) {
        freeze()
        const u=e.usage
        if(u && ['inputOther','inputCacheRead','inputCacheCreation','output'].every(k=>Number.isSafeInteger(u[k]) && u[k]>=0)) {
          emit('usage','usage:'+state.kimiStep,{callId:state.kimiStep,turnId:state.turn,
            input:u.inputOther+u.inputCacheRead+u.inputCacheCreation,cached:u.inputCacheRead,output:u.output,
            fields:Object.fromEntries(['inputOther','inputCacheRead','inputCacheCreation','output'].map(k=>[k,u[k]]))})
        }
        delete state.kimiStep
      } else if(e.type==='content.part') {
        freeze()
        const field=e.part?.type==='think'?'think':'text'
        if(typeof e.part?.[field]==='string') item(['event','part',field],field==='think'?'reasoning':'assistant','content.part',null)
      } else if(e.type==='tool.call') {
        freeze()
        const tool=safe(e.name) || 'tool'
        const output={origin:tool.startsWith('mcp')?'external':'command',source:tool,operation:tool}
        if(typeof e.display?.path==='string' && ['read','file_read'].includes(e.display.operation)) {
          const path=relative(source.cwd,resolve(source.cwd,e.display.path))
          if(path && !path.startsWith('..') && !isAbsolute(path)) {
            output.origin=basename(path).toLowerCase()==='agents.md'?'instructions':'file'
            output.source=path
          }
        }
        if(safe(e.toolCallId)) {
          const tools=state.kimiCalls ||= {}
          if(Object.keys(tools).length>=128) delete tools[Object.keys(tools)[0]]
          tools['id:'+e.toolCallId]=output
        }
        if(typeof e.argsRaw==='string') item(['event','argsRaw'],'assistant','call',tool)
      } else if(e.type==='tool.result') {
        freeze()
        const result=state.kimiCalls?.['id:'+e.toolCallId] || {origin:'unknown',source:null,operation:'result'}
        item(['event','result','output'],result.origin,result.operation,result.source)
        if(state.kimiCalls) delete state.kimiCalls['id:'+e.toolCallId]
      }
      break
    }
    case 'turn.ended': emit('end',id,{turnId:state.turn});break
  }
  // Kimi keeps the bound system profile independently of its message history.
  if (record.type==='profile.bind' || record.type==='changeNotifier.snapshot') {
    const split=events.find(e=>e.type==='item-split')
    if (split) state.kimiProfileItems=split.itemIds
    else if (record.type==='profile.bind') state.kimiProfileItems=events.filter(e=>e.type==='item').map(e=>e.itemId)
  }
  return events
}
