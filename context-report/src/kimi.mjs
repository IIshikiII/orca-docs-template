import {readdir,readFile,realpath,stat} from 'node:fs/promises'
import {basename,isAbsolute,join,relative,resolve} from 'node:path'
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

export function decodeKimi(record,loc,source,state) {
  const id='kimi:'+loc.hash, at=Number.isFinite(record.time) ? record.time : null
  const events=[], e=record.event || {}
  const emit=(type,native,rest={})=>events.push({type,id:native,at,...rest})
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
    case 'profile.bind':
      state.model=safe(record.modelAlias)
      if(typeof record.systemPrompt==='string') item(['systemPrompt'],'system','profile.bind','Kimi Code')
      break
    case 'turn.prompt':
      state.turn=turn(record.turnId) || safe(record.promptId) || id
      emit('turn',state.turn,{turnId:state.turn})
      break
    case 'context.append_message': {
      const m=record.message
      if(!Array.isArray(m?.content)) break
      const origin={user:'user',assistant:'assistant',system:'system',tool:'command'}[m.role] ?? 'unknown'
      if(m.role==='assistant') freeze()
      m.content.forEach((v,i)=>item(['message','content',i,...(typeof v?.text==='string'?['text']:[])],origin,'context.append_message',null))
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
  return events
}
