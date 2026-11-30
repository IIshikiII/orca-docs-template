import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {discoverKimi,decodeKimi} from '../src/kimi.mjs'
import {ReportIndex} from '../src/index.mjs'

test('Kimi commits the applied compacted input once and rehomes previously indexed calls on upgrade',t=>{
  const source={provider:'kimi',nativeId:'session',projectId:'demo',workspaceId:'w',cwd:'/demo'}
  const step=(name,input)=>[
    {type:'context.append_loop_event',event:{type:'step.begin',uuid:name}},
    {type:'usage.record'},
    {type:'context.append_loop_event',event:{type:'step.end',usage:{inputOther:input,inputCacheRead:0,inputCacheCreation:0,output:2}}}
  ]
  const records=[{type:'profile.bind',systemPrompt:'profile'},{type:'turn.prompt',turnId:0},
    {type:'context.append_message',message:{role:'user',content:[{type:'text',text:'original'}]}},...step('first',100),
    {type:'full_compaction.begin',source:'manual'},{type:'full_compaction.cancel'},
    {type:'full_compaction.begin',source:'auto'},{type:'context.apply_compaction',contextSummary:'retained summary',
      summary:'different display summary',compactedCount:3,tokensBefore:104,tokensAfter:28},
    {type:'full_compaction.complete'},...step('second',28)]
  const fresh=new ReportIndex(':memory:'), upgrade=new ReportIndex(':memory:')
  t.after(()=>{fresh.close();upgrade.close()})
  function replay(index,previous,repair) {
    const state=repair ? {reconcileThrough:1000} : {}
    records.forEach((line,i)=>{
      if(previous && line.type.includes('compaction')) return
      const events=decodeKimi({...line,time:100+i},{hash:String(i),line:i+1,offset:i},source,state)
      index.ingest(source,events)
    })
    assert.ok(!JSON.stringify(state).includes('retained summary'))
  }
  replay(fresh,false,false);replay(upgrade,true,false);replay(upgrade,false,true)
  for (const index of [fresh,upgrade]) {
    const report=index.report('demo')
    assert.equal(report.selectedSession.turns.length,1)
    assert.deepEqual(report.selectedSession.stages.map(s=>[s.kind,s.totals.total,s.before,s.after]),
      [['initial',102,null,null],['automatic',30,104,28]])
    const second=report.selectedTurn.calls[1]
    const selected=index.report('demo',{callId:second.id}).selectedCall
    assert.deepEqual(selected.items.map(i=>i.origin).sort(),['summary','system'])
    const summary=selected.items.find(i=>i.origin==='summary')
    assert.deepEqual(index.itemLocator('demo',summary.id).field,['contextSummary'])
  }
})

test('Kimi wire accounts a step once and excludes content produced after its frozen input', async t=>{
  const root=await mkdtemp(join(tmpdir(),'orca-kimi-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const home=join(root,'.kimi-code'),work=join(root,'work'),other=join(root,'other')
  for(const dir of [home,work,other]) await mkdir(dir)
  const project=join(home,'sessions','demo','session_123','agents','main')
  await mkdir(project,{recursive:true})
  await writeFile(join(home,'projects.json'),JSON.stringify({projects:{demo:{root:work},other:{root:other}}}))
  await writeFile(join(project,'wire.jsonl'),'')
  const sources=await Array.fromAsync(discoverKimi({home:root,env:{},workspaces:[{id:'w',path:work}]}))
  assert.equal(sources.length,1)
  const u={inputOther:200,inputCacheRead:50,inputCacheCreation:10,output:18}
  const events=[],state={}
  for (const [i,r] of [
    {type:'profile.bind',systemPrompt:'Private body',modelAlias:'unknown'},
    {type:'turn.prompt',turnId:0},
    {type:'context.append_loop_event',event:{type:'step.begin',uuid:'s',turnId:'0',step:1}},
    {type:'llm.tools_snapshot',hash:'one',tools:[{name:'ReadFile'}]},
    {type:'usage.record',usage:u},
    {type:'context.append_loop_event',event:{type:'content.part',part:{type:'text',text:'Test output'}}},
    {type:'context.append_loop_event',event:{type:'step.end',usage:u,step:1,turnId:'0'}}
  ].entries()) events.push(...decodeKimi(r,{hash:String(i)},sources[0],state))
  assert.deepEqual(events.map(e=>e.type),['item','turn','item','call','item','usage'])
  const usage=events.at(-1)
  assert.deepEqual([usage.input,usage.cached,usage.output],[260,50,18])
  assert.equal(JSON.stringify(events).includes('Private body'),false)
  assert.equal(JSON.stringify(state).includes('Test output'),false)
})
