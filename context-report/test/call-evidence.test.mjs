import assert from 'node:assert/strict'
import test from 'node:test'
import {ReportIndex} from '../src/index.mjs'
import {decode} from '../src/providers/decode.mjs'

const scope = {projectId:'demo',workspaceId:'main',provider:'opencode2',nativeId:'session'}
const item = (id,size,origin,detached=true) => ({type:'item',id,size,origin,basis:'coarse',detached})
const supplement = (callId,...itemIds) => ({type:'call-context',id:'context:'+callId,callId,itemIds})

test('separate instruction evidence follows its exact call across updates, late metadata and pagination', t => {
  const index = new ReportIndex(':memory:')
  t.after(()=>index.close())
  const write = (...events) => index.ingest(scope,events)
  write({type:'turn',id:'request',at:1},item('question',2,'user',false),{type:'call',id:'a',at:2},
    item('reply',1,'assistant',false),{type:'call',id:'b',at:3},
    {type:'usage',id:'measured',callId:'b',input:12,output:1,at:4},{type:'clear',id:'clear',at:5})
  const sid = index.report('demo').sessions.find(s=>s.ordinal===1).id
  const read = options => index.report('demo',{sessionId:sid,...options})
  const [a,b] = read().selectedTurn.calls
  write(item('old',8,'instructions'),item('new',9,'instructions'),supplement('a','old'),supplement('b','new'))
  const first = read({callId:a.id}).selectedCall
  assert.deepEqual([first.input,first.composition.knownSize,first.itemPage.total],[10,10,2])
  assert.deepEqual(first.items.map(i=>i.origin),['instructions','user'])
  const second = read({callId:b.id,itemLimit:1}).selectedCall
  assert.deepEqual([second.input,second.composition.knownSize,second.itemPage.more],[12,12,true])
  assert.deepEqual(second.items.map(i=>i.delta),[9])
  assert.deepEqual(second.removed.map(i=>i.delta),[-8])
  assert.deepEqual(read({callId:b.id,itemOffset:1}).selectedCall.items.map(i=>i.delta),[0,1])
  write({...item('new',10,'instructions'),basis:'measured'})
  assert.equal(read({callId:b.id}).selectedCall.composition.excess,1)
  write(supplement('b','old'),supplement('b','old'))
  write({...supplement('b'),partial:true})
  assert.deepEqual(read({callId:b.id}).selectedCall.items.map(i=>i.delta),[0,0,1])
  write(supplement('b'))
  assert.equal(read({callId:b.id}).selectedCall.composition.knownSize,3)
  assert.equal(read().selectedSession.totals.total,23)
  assert.equal(read().selectedSession.endedAt,5)
})

test('a Copilot answer explicitly binds the old persisted message ID to its metered call on replay', t => {
  const index = new ReportIndex(':memory:')
  t.after(()=>index.close())
  const session = {...scope,provider:'copilot'}
  const state = {}, loc = {hash:'record'}, record = {type:'assistant.message',id:'event',timestamp:5,
    data:{apiCallId:'provider-call',messageId:'message',content:'OK'}}
  index.ingest(session,[{type:'turn',id:'request'},item('question',27,'user',false),{type:'call',id:'message',at:1}])
  const answer = decode(record,loc,session,state)
  const id = answer.find(e=>e.type==='call').callId
  index.ingest(session,[{type:'usage',id:'meter',callId:id,input:17242,output:6,at:4}])
  assert.equal(index.report('demo').totals.total,17275)
  index.ingest(session,answer)
  index.ingest(session,answer)
  const view = index.report('demo')
  assert.equal(view.selectedTurn.calls.length,1)
  assert.equal(view.totals.total,17248)
  assert.equal(view.totals.estimated,false)
})

test('Copilot user and event IDs on a single record repair the historical empty first turn', t => {
  const index = new ReportIndex(':memory:')
  t.after(()=>index.close())
  const session = {...scope,provider:'copilot'}
  index.ingest(session,[{type:'turn',id:'old',turnId:'event'},{type:'turn',id:'new',turnId:'message'},
    {type:'usage',id:'call',input:1,output:2}])
  const user = decode({type:'user.message',id:'event',data:{messageId:'message',content:'hi'}},{hash:'user'},session,{})
  index.ingest(session,user)
  const view = index.report('demo')
  assert.equal(view.selectedSession.turns.length,1)
  assert.equal(view.selectedTurn.ordinal,1)
  assert.equal(view.selectedCall.totals.total,3)
})

test('splitting an old input in place preserves each frozen prefix and its original turn', t => {
  for (const upgraded of [true,false]) {
    const index = new ReportIndex(':memory:')
    t.after(()=>index.close())
    const session = {...scope,provider:'kimi'}
    const loc = {hash:'known JSONL record'}
    const start = [{type:'turn',id:'request'},item('q',2,'user',false),{type:'call',id:'before'}]
    const original = {...item('prompt',12,'system',false),locator:loc}
    const slices = [
      {...item('prefix',3,'system'),locator:{...loc,range:[0,10]}},
      {...item('file',7,'instructions'),locator:{...loc,range:[10,37]}},
      {type:'item-split',id:'split:prompt',originalItemId:'prompt',itemIds:['prefix','file']}
    ]
    const later = [{type:'call',id:'after'},item('out',4,'assistant',false),{type:'call',id:'last'},
      {type:'usage',id:'meter',callId:'last',input:20,output:2}]
    index.ingest(session,[...start,...(upgraded?[original]:slices),...later])
    index.ingest(session,slices)
    const first = index.report('demo')
    const read = id => index.report('demo',{callId:id}).selectedCall
    const calls = first.selectedTurn.calls
    assert.deepEqual(calls.map(c=>c.totals.total),[2,12,22])
    assert.deepEqual(calls.map(c=>read(c.id).itemPage.total),[1,3,4])
    assert.deepEqual(read(calls[2].id).items.map(i=>i.origin),['instructions','assistant','system','user'])
  }
})
