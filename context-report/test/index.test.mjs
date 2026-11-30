import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ReportIndex } from '../src/index.mjs'

const parent = { projectId:'demo',hostId:'local',workspaceId:'demo:main',workspaceName:'Demo',
  provider:'codex',nativeId:'parent',surface:'native' }
const child = { ...parent,nativeId:'child' }
function event(type,id,at,fields = {}) { return { type,id,at,...fields } }
function use(callId,at,input,cached,output,other = {}) {
  return event('usage',callId+'-usage',at,{ callId,input,cached,output,...other })
}
function checkScope(t) {
  const ix = new ReportIndex(':memory:')
  t.after(()=>ix.close())
  return ix
}

test('project, session, compaction and originating turn count distinct charges including a late child',t=>{
  const ix = checkScope(t)
  const events = [
    event('turn','work',1),event('call','a',1),use('a',2,1000,200,100,{reasoning:40}),
    event('spawn','spawn-child',3,{childNativeId:'child',parentTurnId:'work'}),
    event('compact','automatic',4,{automatic:true,before:1000,after:500}),
    event('call','b',5),use('b',6,500,100,80),
    event('clear','clear',7),event('turn','next',8),event('call','c',8),use('c',9,250,0,20)
  ]
  const childEvents = [event('turn','child-turn',2),event('call','d',2),use('d',3,300,0,50)]
  ix.ingest(parent,events)
  ix.ingest(child,childEvents)
  ix.recordSession({...parent,totalTokens:1950,updatedAt:10})
  ix.ingest(parent,events)
  ix.ingest(child,childEvents)
  let view = ix.report('demo')
  assert.deepEqual([view.totals.total,view.totals.subagents],[2300,350])
  const first = view.sessions.find(s=>s.nativeId === 'parent' && s.ordinal === 1)
  const second = view.sessions.find(s=>s.nativeId === 'parent' && s.ordinal === 2)
  assert.equal(second.totals.total,270)
  assert.equal(second.startedAt,7)
  view = ix.report('demo',{ sessionId:first.id })
  assert.deepEqual([view.selectedSession.totals.total,view.selectedSession.totals.subagents],[2030,350])
  assert.equal(view.selectedSession.turns.length,1)
  assert.deepEqual([view.selectedTurn.totals.total,view.selectedTurn.totals.subagents],[2030,350])
  assert.deepEqual(view.selectedSession.stages.map(s=>[s.kind,s.totals.total]),[['initial',1450],['automatic',580]])
  assert.deepEqual(view.selectedTurn.calls.map(c=>[c.totals.input,c.totals.cached,c.totals.output]),
    [[800,200,100],[400,100,80]])
  assert.deepEqual(ix.report('demo',{from:9,to:10}).totals.total,270)
  assert.deepEqual(ix.report('demo',{from:7,to:9}).totals.total,null)
  ix.recordSession({...parent,totalTokens:2300,includesChildren:true,updatedAt:11})
  assert.equal(ix.report('demo').totals.total,2300)
})

test('scopes workspace identity by project, links nested agents once and clears to a new native ID',t=>{
  const ix = checkScope(t)
  ix.ingest(parent,[event('turn','broad',1),use('a',2,10,0,5),
    event('spawn','spawn',3,{childNativeId:'child'}),event('clear','clear',4,{nextNativeId:'successor'})])
  ix.ingest(child,[event('turn','child-turn',3),use('b',18,5,0,5),event('spawn','grand',5,{childNativeId:'grand'})])
  ix.ingest({...parent,nativeId:'grand'},[use('c',14,2,0,3)])
  ix.ingest({...parent,nativeId:'successor',workspaceId:'demo:other'},[use('d',11,6,0,4)])
  ix.ingest({...parent,projectId:'different'},[use('a',10,10000,0,5)])
  const view = ix.report('demo',{nativeId:'parent'})
  assert.deepEqual([view.totals.total,view.totals.subagents],[40,15])
  assert.equal(view.sessions.length,4)
  assert.equal(view.sessions.find(s=>s.nativeId==='successor').workspaceId,'demo:other')
  assert.equal(view.selectedTurn.totals.total,30)
  assert.deepEqual(view.selectedSession.stages.map(s=>s.totals.total),[30])
  assert.deepEqual(view.selectedSession.children.map(s=>s.totals.total),[15])
})

test('native adoption retires replayable metadata and reconciles two sightings of one clear',t=>{
  const ix = checkScope(t)
  ix.ingest(parent,[event('turn','work',1),use('before',2,5,0,1),event('clear','host-operation',3)])
  assert.equal(ix.report('demo').sessions.length,2)
  ix.ingest(parent,[event('clear','clear:host-operation',3,{nextNativeId:'next'})])
  ix.ingest({...parent,nativeId:'next'},[use('after',4,2,0,1)])
  const view = ix.report('demo')
  assert.deepEqual(view.sessions.map(s=>s.nativeId).sort(),['next','parent'])
  assert.equal(view.totals.total,9)
  const pending = {...parent,nativeId:'host-uuid'}
  ix.ingest(pending,[event('turn','replayable',1)],{key:'orca-native:host-uuid:host-uuid',path:'orca-native:host-uuid:host-uuid',offset:1})
  assert.equal(ix.forgetEmptySession('demo','codex','host-uuid'),true)
  assert.equal(ix.forgetEmptySession('demo','codex','parent'),false)
})

test('confirmed duplicate Claude fragments cannot inflate unique usage via the Orca lifetime',t=>{
  const ix = checkScope(t), scope = {...parent,provider:'claude'}
  const raw = [
    use('one',1,22079,0,10,{historyPartId:'part1',historyPartTotal:22089}),
    use('two',2,23059,0,10,{historyPartId:'part2',historyPartTotal:23069}),
    use('two',3,23059,0,10,{historyPartId:'part3',historyPartTotal:23069})]
  ix.ingest(scope,raw)
  ix.ingest(scope,raw)
  ix.recordSession({...scope,totalTokens:68227,updatedAt:4})
  let view = ix.report('demo')
  assert.equal(view.totals.total,45158)
  assert.deepEqual(view.selectedSession.historyReconciliation,
    {reported:68227,uniqueTokens:45158,duplicateFragments:1,duplicateTokens:23069})
  ix.recordSession({...scope,totalTokens:68229,updatedAt:5})
  view = ix.report('demo')
  assert.equal(view.totals.total,68229)
  assert.equal(view.selectedSession.historyReconciliation,null)
})

test('a late executed clear repairs ownership and the reconstructed input before the next call',t=>{
  const ix = checkScope(t)
  const data = [event('turn','prior',1),event('item','a',1,{size:8,basis:'coarse',origin:'file'}),
    event('call','one',2),use('one',3,10,0,2),event('turn','next',5),
    event('item','b',5,{size:4,basis:'coarse',origin:'user'}),event('call','two',6),use('two',7,5,0,1),
    event('compact','compacted',8),event('item','summary',9,{size:2,basis:'coarse',origin:'summary'}),
    event('call','three',10),use('three',11,3,0,2)]
  ix.ingest(parent,data)
  ix.ingest(parent,[event('clear','from-host',4)])
  ix.ingest(parent,data)
  const second = ix.report('demo').sessions.find(s=>s.ordinal===2)
  const view = ix.report('demo',{sessionId:second.id})
  assert.equal(view.totals.total,23)
  assert.equal(view.selectedSession.totals.total,11)
  assert.deepEqual(view.selectedSession.stages.map(s=>s.totals.total),[6,5])
  assert.deepEqual(view.selectedSession.turns.map(t=>t.totals.total),[11])
  assert.deepEqual(view.selectedCall.items.map(i=>i.origin),['user'])
  ix.ingest(parent,[event('call','four',12),use('four',13,3,0,1)])
  assert.deepEqual(ix.report('demo',{sessionId:second.id}).selectedSession.stages.map(s=>s.totals.total),[6,9])
})

test('stronger item measurements replace estimates across repeated membership and paged snapshots',t=>{
  const ix = checkScope(t)
  const item = event('item','content',1,{origin:'user',size:8,basis:'coarse',detached:true})
  ix.ingest(parent,[item,event('call','one',2,{itemIds:['content','content']}),
    event('call','two',3,{itemIds:['content','missing'],composition:'partial'}),
    {...item,size:4,basis:'measured'}])
  const view = ix.report('demo',{itemLimit:1,itemOffset:1})
  assert.equal(view.selectedCall.composition.knownSize,8)
  assert.equal(view.selectedCall.composition.basisByOrigin.user.measured,2)
  assert.equal(view.selectedCall.composition.basisByOrigin.user.coarse,0)
  assert.deepEqual(view.selectedCall.itemPage,{offset:1,total:2,more:false})
  assert.deepEqual(view.selectedCall.items.map(i=>i.size),[4])
  const second = ix.report('demo',{callId:view.selectedTurn.calls[1].id}).selectedCall
  assert.equal(second.composition.mode,'partial')
  assert.deepEqual(second.removed.map(i=>i.size),[4])
  assert.equal(ix.report('demo',{summaryOnly:true}).selectedCall,null)
})

test('a child lifetime spanning its own clear reconciles against a parent-inclusive lifetime',t=>{
  const ix = checkScope(t)
  ix.ingest(parent,[event('turn','p',1),use('parent',1,30,0,0),event('spawn','child',1,{childNativeId:'child'})])
  ix.ingest(child,[use('c1',2,20,0,0),event('clear','command',3),use('c2',4,10,0,0)])
  ix.recordSession({...child,totalTokens:60})
  ix.recordSession({...parent,totalTokens:90,includesChildren:true})
  const v = ix.report('demo',{nativeId:'parent'})
  assert.deepEqual([v.totals.total,v.totals.subagents,v.selectedTurn.totals.total],[90,60,90])
  assert.equal(v.unassignedCoverage.total,30)
})

test('unspecified lifetime coverage preserves the known family without assigning a possible double count',t=>{
  const ix = checkScope(t)
  ix.ingest(parent,[use('one',1,50,0,0),event('spawn','child',2,{childNativeId:'child'})])
  ix.ingest(child,[use('child-call',2,10,0,0)])
  ix.recordSession({...parent,totalTokens:60})
  let v = ix.report('demo',{nativeId:'parent'})
  assert.deepEqual([v.totals.total,v.totals.subagents,v.totals.partial],[60,10,true])
  assert.equal(v.selectedSession.ambiguousLifetime.reported,60)
  ix.recordSession({...parent,totalTokens:60,includesChildren:false})
  v = ix.report('demo',{nativeId:'parent'})
  assert.equal(v.totals.total,70)
})

test('journal replay refines a shell result into a verified project file in every frozen breakdown',t=>{
  const ix = checkScope(t)
  const row = event('item','shell-result',1,{origin:'command',source:'exec_command',size:8,basis:'coarse'})
  ix.ingest(parent,[row,event('call','a',1),use('a',2,9,0,1),event('call','b',3),use('b',4,10,0,1)])
  ix.ingest(parent,[{...row,origin:'instructions',source:'AGENTS.md'}])
  const d = ix.report('demo')
  assert.deepEqual(d.selectedTurn.calls.map(c=>c.composition.counts),[
    {instructions:8,unattributed:1},{instructions:8,unattributed:2}])
  assert.deepEqual(d.selectedCall.items.map(i=>[i.source,i.origin]),[['AGENTS.md','instructions']])
})

test('an authoritative lifetime spanning clear supersedes a conflicting estimate only at its known scope',t=>{
  const ix = checkScope(t)
  ix.ingest(parent,[event('usage','a',1,{callId:'a',input:60,inputBasis:'coarse',output:5}),
    event('clear','clear',2),event('usage','b',3,{callId:'b',input:20,inputBasis:'coarse',output:5})])
  ix.recordSession({...parent,totalTokens:70,updatedAt:4})
  const v = ix.report('demo')
  assert.deepEqual([v.totals.total,v.totals.unallocated,v.totals.estimated],[70,70,false])
  assert.deepEqual(v.sessions.map(s=>s.totals.total),[25,65])
  assert.equal(v.coverageConflicts[0].details,90)
  assert.equal(ix.report('demo',{from:3,to:4}).totals.total,25)
})

test('per-call snapshots share metadata and capture only the recorded input before the response',t=>{
  const ix = checkScope(t)
  const add = (id,at,n,more={})=>event('item',id,at,{size:n,basis:n==null?'unknown':'coarse',origin:'file',...more})
  ix.ingest(parent,[event('turn','work',1),
    add('a',1,2,{source:'a.md',locator:{path:'/journal',line:4,field:['text']}}),
    add('opaque',1,null),event('call','provisional',2),add('answer',3,3,{origin:'assistant'}),
    use('response',4,5,0,1,{startedCallId:'provisional'}),add('schema',5,9,{origin:'tools',detached:true}),
    event('call','b',6),use('b',7,4,1,1),
    event('call','c',8,{itemIds:['schema','a'],composition:'snapshot'}),use('c',9,12,0,1)])
  const project = ix.report('demo')
  assert.equal(project.selectedTurn.calls.length,3)
  assert.deepEqual(project.selectedCall.items.map(i=>i.size),[2,null])
  assert.equal(project.selectedCall.composition.unattributed,3)
  assert.equal(project.selectedCall.composition.unknownItems,1)
  assert.equal(project.selectedCall.items[0].ref,'JSONL · 4')
  assert.equal(ix.itemLocator('other',project.selectedCall.items[0].id),null)
  assert.equal(ix.itemLocator('demo',project.selectedCall.items[0].id).line,4)
  const middle = ix.report('demo',{callId:project.selectedTurn.calls[1].id}).selectedCall
  assert.deepEqual(middle.items.map(i=>[i.size,i.delta]),[[3,3],[2,0],[null,null]])
  assert.deepEqual([middle.composition.excess,middle.composition.scale],[1,5])
  const last = ix.report('demo',{callId:project.selectedTurn.calls[2].id}).selectedCall
  assert.deepEqual(last.items.map(i=>i.origin),['tools','file'])
  assert.equal(last.composition.mode,'snapshot')
  assert.equal(last.removed.length,2)
})

test('baseline-less cumulative samples, resets and lifetime residuals stay at their known scope',t=>{
  const ix = checkScope(t)
  const cum = (id,at,total) => event('usage',id,at,{callId:id,total,cumulative:true})
  ix.ingest(parent,[cum('a',1,100),cum('b',2,120),cum('c',3,10),cum('d',4,15)])
  let view = ix.report('demo')
  assert.equal(view.totals.total,125)
  assert.equal(view.selectedTurn.totals.total,25)
  assert.equal(view.undated.total,100)
  assert.equal(ix.report('demo',{from:2,to:5}).totals.total,25)
  ix.ingest(parent,[event('clear','clear',6),use('f',7,5,0,5)])
  ix.recordSession({...parent,totalTokens:135,updatedAt:8})
  view = ix.report('demo')
  assert.equal(view.totals.total,135)
  assert.equal(view.unassignedCoverage.total,100)
  assert.deepEqual(view.sessions.map(s=>s.totals.total),[10,25])
})

test('usage replacement keeps unknown, observed zero and estimates distinct',t=>{
  const ix = checkScope(t)
  ix.ingest(parent,[event('item','a',1,{origin:'file',size:2,basis:'coarse'}),event('call','c',2)])
  let view = ix.report('demo')
  assert.equal(view.totals.total,2)
  assert.equal(view.totals.estimated,true)
  assert.equal(view.selectedCall.output,null)
  ix.ingest(parent,[event('usage','estimate',3,{callId:'c',input:6,inputBasis:'tokenizer',output:3,outputBasis:'coarse',final:false}),
    event('usage','measured',4,{callId:'c',input:0})])
  view = ix.report('demo')
  assert.deepEqual([view.totals.total,view.totals.estimated],[3,true])
  assert.deepEqual([view.selectedCall.input,view.selectedCall.output],[0,3])
  ix.ingest(parent,[event('usage','measured',5,{callId:'c',output:0})])
  assert.deepEqual([ix.report('demo').totals.total,ix.report('demo').totals.estimated],[0,false])
})

test('checkpoints, statistics and locator survive restart and loss of the source without copying bodies',t=>{
  const dir = mkdtempSync(join(tmpdir(),'orca-ledger-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file = join(dir,'stats.db'), marker = 'PRIVATE-SOURCE-BODY-to-omit'
  let ix = new ReportIndex(file)
  const cp = {key:'store:n1',path:'/test/source',generation:'v1',offset:100,line:2,state:{turn:'u'}}
  ix.ingest(parent,[event('turn','work',1,{text:marker}),event('item','a',1,{
    origin:'user',size:4,basis:'tokenizer',method:'known-v1',body:marker,locator:{path:cp.path,line:1}}),
    use('response',2,10,2,1)],cp)
  ix.close()
  ix = new ReportIndex(file)
  assert.equal(ix.checkpoint('demo',cp.key).offset,100)
  assert.equal(ix.listCheckpoints('demo').length,1)
  ix.setSourceAvailable('demo',cp.key,false)
  const view = ix.report('demo')
  assert.equal(view.selectedSession.available,false)
  assert.deepEqual(view.selectedCall.items.map(i=>[i.size,i.method]),[[4,'known-v1']])
  assert.equal(statSync(file).mode & 0o777,0o600)
  for (const path of readdirSync(dir)) assert.equal(readFileSync(join(dir,path)).includes(marker),false)
  assert.throws(()=>ix.ingest(parent,[use('must-roll-back',4,11,0,5)],{path:null}))
  assert.equal(ix.report('demo').totals.total,11)
  ix.close()
})

test('concurrent index instances reject a stale tail and see externally committed usage',t=>{
  const dir = mkdtempSync(join(tmpdir(),'orca-race-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const a = new ReportIndex(join(dir,'stats.db')), b = new ReportIndex(join(dir,'stats.db'))
  const start = {path:'journal',generation:'first',offset:20,line:1}
  try {
    a.ingest(parent,[use('one',1,10,0,2)],start,null)
    assert.equal(a.report('demo').totals.total,12)
    const stale = a.checkpoint('demo',start.path)
    b.ingest(parent,[use('two',2,4,0,2)],{...start,offset:40,line:2},b.checkpoint('demo',start.path))
    a.ingest(parent,[use('obsolete',3,400,0,2)],{...start,offset:30,line:2},stale)
    assert.equal(a.checkpoint('demo',start.path).offset,40)
    assert.equal(a.report('demo').totals.total,18)
  } finally { a.close(); b.close() }
})
