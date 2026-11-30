import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {ReportIndex} from '../src/index.mjs'
import {decodeKimi} from '../src/kimi.mjs'
import {createProviders} from '../src/providers.mjs'

const hash=value=>createHash('sha256').update(value).digest('hex')
const cwd='/tmp/kimi-example'
const paths=[join(cwd,'AGENTS.md'),join(cwd,'docs','AGENTS.md')]
const bodies=['Historical project instructions 🐋','Детальные правила\nдля документации']
const fence='`'.repeat(7)
const prompt=['System header 🌒','The applicable `AGENTS.md` instructions are:','',fence,
  ...paths.flatMap((path,i)=>['<!-- From: '+path+' -->','',' '+bodies[i]+'  ','']),
  fence,'Protected system footer.'].join('\r\n')
const profile={type:'profile.bind',agentsMdPaths:paths,systemPrompt:prompt,modelAlias:'kimi',time:1}
const snapshot={type:'changeNotifier.snapshot',agentsMdFiles:Object.fromEntries(paths.map((path,i)=>[path,hash(bodies[i])])),time:2}
const source={projectId:'demo',workspaceId:'main',provider:'kimi',nativeId:'session_kimi',cwd}
const message=(role,origin,text)=>({type:'context.append_message',message:{role,origin,content:[{type:'text',text}]}})
const step=(type,fields={})=>({type:'context.append_loop_event',event:{type,...fields}})
const use=[step('step.begin',{uuid:'call'}),step('step.end',{usage:{inputOther:10,inputCacheRead:5,inputCacheCreation:1,output:2}})]

test('Kimi verifies each recorded instruction independently, partitions the prompt and exposes bounded source text',async t=>{
  const root=await mkdtemp(join(tmpdir(),'kimi-recorded-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const path=join(root,'wire.jsonl')
  const messages=[message('user',{kind:'user'},'The word injection is part of the request.'),
    message('user',{kind:'injection',variant:'date_change'},'System date'),
    message('user',{kind:'injection',variant:'permission_mode'},'System permission')]
  await writeFile(path,[snapshot,profile,...messages,...use].map(r=>JSON.stringify(r)).join('\n')+'\n')
  const providers=createProviders({home:root,env:{}})
  const {events,checkpoint}=await providers.readBatch({...source,path})
  const split=events.find(e=>e.type==='item-split')
  const parts=events.filter(e=>e.operation==='profile.bind')
  assert.deepEqual(parts.map(p=>p.origin),['system','instructions','system','instructions','system'])
  assert.deepEqual(parts.map(p=>p.itemId),split.itemIds)
  assert.ok(parts.every(p=>p.detached))
  let reconstructed=''
  for (const p of parts) {
    const [from,to]=p.locator.range
    assert.equal(from,reconstructed.length)
    const read=await providers.readBody(p.locator,{offset:0,limit:4096})
    assert.deepEqual(read,{available:true,text:prompt.slice(from,to),nextOffset:null})
    reconstructed+=read.text
  }
  assert.equal(reconstructed,prompt)
  assert.deepEqual(parts.filter(p=>p.origin==='instructions').map(x=>x.source),['AGENTS.md',join('docs','AGENTS.md')])
  const inputs=events.filter(e=>['injection','context.append_message'].includes(e.operation))
  assert.deepEqual(inputs.map(e=>[e.origin,e.operation,e.source]),[
    ['user','context.append_message',null],['system','injection','date_change'],['system','injection','permission_mode']])
  for (const text of [...bodies,'Protected system footer.']) assert.ok(!JSON.stringify({events,checkpoint}).includes(text))
})

test('a delayed Kimi hash snapshot upgrades the original call even across a reader checkpoint',()=>{
  const db=new ReportIndex(':memory:')
  try {
    let state={}
    function ingest(r) {
      const loc={hash:hash(JSON.stringify(r)),path:'/archived',field:[]}
      const events=decodeKimi(r,loc,source,state)
      db.ingest(source,events)
      return events
    }
    assert.deepEqual(ingest(profile).map(e=>e.type),['item'])
    for (const e of use) ingest(e)
    const before=db.report('demo',{nativeId:source.nativeId}).selectedCall
    assert.deepEqual(before.items.map(i=>i.origin),['system'])
    const checkpoint=JSON.stringify(state)
    for (const text of [...bodies,'Protected system footer.']) assert.ok(!checkpoint.includes(text))
    state=JSON.parse(checkpoint)
    assert.equal(ingest(snapshot).at(-1).type,'item-split')
    const after=db.report('demo',{nativeId:source.nativeId}).selectedCall
    assert.equal(after.id,before.id)
    assert.equal(after.totals.total,18)
    assert.deepEqual(after.items.sort((a,b)=>a.order-b.order).map(i=>i.origin),['system','instructions','system','instructions','system'])
    assert.deepEqual(ingest(snapshot),[])
  } finally { db.close() }
})

test('missing, ambiguous or contradictory Kimi evidence leaves the full system prompt intact',()=>{
  const cases=[
    [{...snapshot,agentsMdFiles:{}},profile],
    [{...snapshot,agentsMdFiles:{...snapshot.agentsMdFiles,[paths[1]]:'0'.repeat(64)}},profile],
    [snapshot,{...profile,agentsMdPaths:[...paths,paths[0]]}],
    [snapshot,{...profile,systemPrompt:prompt.replace(fence,'```')}],
    [snapshot,{...profile,systemPrompt:prompt.replace(paths[1],paths[0])}],
    [snapshot,{...profile,systemPrompt:prompt.replace(/<\!-- From: [^\r\n]+ -->/,'Unstructured input')}]
  ]
  for (const [snap,p] of cases) {
    const state={}
    decodeKimi(snap,{hash:'snapshot'},source,state)
    const events=decodeKimi(p,{hash:'bind'},source,state)
    assert.deepEqual(events.map(e=>[e.type,e.origin,e.locator.range]),[['item','system',undefined]])
  }
})
