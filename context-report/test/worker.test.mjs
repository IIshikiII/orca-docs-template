import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ReportIndex} from '../src/index.mjs'
import {createProviders} from '../src/providers.mjs'
import {NativeJournal} from '../src/native.mjs'
import {registerWorker} from '../worker.mjs'
import {writeOracle} from '../qa/oracle.mjs'
import {launcherPath} from '../src/workspace.mjs'

test('worker discovers the two-worktree oracle without a frame, opens the editor and reads a scoped source',async t=>{
  const root=await mkdtemp(join(tmpdir(),'orca-report-worker-')), main=join(root,'main'),other=join(root,'other')
  for(const dir of [main,other]) await mkdir(dir)
  const fixture=await writeOracle({directory:join(root,'.codex','sessions','2022','02','03'),main,other})
  const workspaces=[{id:'wmain',kind:'worktree',projectId:'p',hostId:'local',name:'Main',path:main},
    {id:'wother',kind:'worktree',projectId:'p',hostId:null,name:'Other',path:other}]
  const handlers=new Map(),events=new Map(),opened=[]
  const host={panels:{handle:(k,h)=>handlers.set(k,h),post(){}},commands:{register(){}},events:{on:(k,h)=>events.set(k,h)},hooks:{on(){}},
    host:{call:async(method,params)=>{
      switch(method){
        case 'workspace.readContext':return {workspaceId:'wmain'}
        case 'workspace.list':return {workspaces}
        case 'project.list':return {projects:[{id:'p',name:'Demo',kind:'git',hostId:'local'}]}
        case 'agent.listSessions':return {sessions:params.workspaceId==='wmain'?
          [{workspaceId:'wmain',hostId:'local',sessionId:fixture.parent,agent:'codex',totalTokens:1950,updatedAt:fixture.to}]:[]}
        case 'agents.list':return {agents:[]}
        case 'editor.open':opened.push(params);return {opened:true}
        default:throw new Error('unexpected host method '+method)
      }
    }}}
  const db=join(root,'private','statistics.sqlite'),index=new ReportIndex(db)
  const worker=registerWorker(host,{index,native:new NativeJournal(join(root,'missing.sqlite')),
    providers:createProviders({home:root,env:{},dataDir:join(root,'private')})})
  t.after(async()=>{worker.close();await rm(root,{recursive:true,force:true})})
  // No panel has opened or issued a read. The worker has to finish collection on its own.
  const until=Date.now()+5000
  while(index.report('p',{from:fixture.from,to:fixture.to}).totals.total!==2300 && Date.now()<until) {
    await new Promise(resolve=>setTimeout(resolve,25))
  }
  const request=(k,data)=>handlers.get('report.'+k)(data,{panel:{id:'test',surface:'editor'}})
  const range={projectId:'p',from:fixture.from,to:fixture.to}
  const list=await request('read',range)
  assert.equal(list.totals.total,2300)
  assert.equal(list.totals.subagents,350)
  const parent=list.sessions.find(s=>s.nativeId===fixture.parent && s.ordinal===1)
  const detail=await request('read',{...range,sessionId:parent.id})
  assert.deepEqual(detail.selectedSession.stages.map(s=>s.totals.total),[1450,580])
  assert.equal(detail.selectedTurn.calls.length,2)
  assert.deepEqual(detail.selectedSession.turns.map(t=>t.totals.total),[2030])
  assert.equal((await request('read',{...range,from:fixture.to-1000})).totals.total,270)
  const item=detail.selectedCall.items.find(i=>i.origin==='user')
  assert.ok((await request('body',{projectId:'p',itemId:item.id})).text.includes(fixture.marker))
  await assert.rejects(request('body',{projectId:'foreign',itemId:item.id}))
  await request('open',{projectId:'p',sessionId:parent.id})
  assert.deepEqual(opened,[{workspaceId:'wmain',path:launcherPath}])
  assert.deepEqual(JSON.parse(await readFile(join(main,launcherPath))),{version:1,projectId:'p'})
  await rm(fixture.files[0])
  assert.equal((await request('body',{projectId:'p',itemId:item.id})).available,false)
  assert.equal((await request('read',range)).totals.total,2300)
  for(const name of [db,db+'-wal',db+'-shm']) {
    const data=await readFile(name).catch(()=>Buffer.alloc(0))
    assert.equal(data.includes(Buffer.from(fixture.marker)),false)
  }
})
