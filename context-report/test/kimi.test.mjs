import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {discoverKimi,decodeKimi} from '../src/kimi.mjs'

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
