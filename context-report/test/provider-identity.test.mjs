import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {Collector} from '../src/collector.mjs'
import {ReportIndex} from '../src/index.mjs'
import {key} from '../src/ledger-schema.mjs'
import {migrateProviderIdentities, nativeKey} from '../src/provider-identity.mjs'

const scope = {projectId:'demo',workspaceId:'main',nativeId:'shared-session',hostId:'local'}
const use = (id,input,at) => ({type:'usage',id:'usage-'+id,callId:id,input,output:2,at})

test('shared journals have one owner, and an observed launch identifies the agent and surface',t=>{
  const db = new ReportIndex(':memory:')
  t.after(()=>db.close())
  db.recordSession({...scope,provider:'opencode2',workspaceId:'secondary',surface:'history',totalTokens:23})
  db.ingest({...scope,provider:'opencode'},[use('one',21,1)])
  const before = db.report('demo').selectedSession.id
  db.recordSession({...scope,provider:'opencode',workspaceName:'Demo',surface:'terminal'})
  db.recordSession({...scope,provider:'opencode2',workspaceId:'secondary',workspaceName:'Secondary',surface:'history',totalTokens:23})
  db.ingest({...scope,provider:'opencode2'},[use('one',21,1)])
  const view = db.report('demo',{nativeId:scope.nativeId,provider:'opencode2'})
  const row = view.selectedSession
  assert.equal(view.sessions.length,1)
  assert.deepEqual([row.id,row.provider,row.surface,row.workspaceId,row.workspaceName,row.totals.total],
    [before,'opencode','terminal','main','Demo',23])
  assert.equal(nativeKey('opencode','s'),nativeKey('opencode2','s'))
  db.recordSession({...scope,provider:'claude-agent-teams',surface:'terminal',totalTokens:6})
  db.recordSession({...scope,provider:'claude',surface:'history',totalTokens:6})
  db.ingest({...scope,provider:'claude'},[use('two',4,3)])
  db.recordSession({...scope,provider:'codex',totalTokens:29})
  db.recordSession({...scope,provider:'opencode2',projectId:'other',totalTokens:900})
  const all = db.report('demo')
  assert.deepEqual(all.sessions.map(s=>s.provider).sort(),['claude-agent-teams','codex','opencode'])
  assert.equal(all.totals.total,58)
  assert.equal(db.report('other').totals.total,900)
})

test('the collector binds native and terminal launches across overlapping Orca history catalogs',async t=>{
  const db=new ReportIndex(':memory:')
  const workspace={id:'main',projectId:'demo',hostId:'local',path:'/demo',name:'Demo'}
  const nativeRow={provider:'opencode2',nativeId:'native',hostSessionId:'host-native',surface:'native',
    workspaceId:workspace.id,current:true,active:true}
  const history=['native','terminal'].flatMap(sessionId=>['opencode','opencode2'].map(agent=>({
    sessionId,agent,workspaceId:workspace.id,totalTokens:20})))
  const host={call:async method=>{
    if (method==='agent.listSessions') return {sessions:history}
    if (method==='agents.list') return {agents:[{sessionId:'terminal',agent:'opencode',terminalId:'term'}]}
    throw Error('unexpected host call')
  }}
  const collector=new Collector({orca:{host},index:db,native:{snapshot:()=>[nativeRow],reset(){}},providers:{},notify(){}})
  t.after(()=>{collector.close();db.close()})
  collector.scope={id:'demo',workspace,workspaces:[workspace]}
  await collector.refreshMetadata()
  const rows=db.report('demo').sessions.map(s=>[s.nativeId,s.provider,s.surface]).sort()
  assert.deepEqual(rows,[['native','opencode2','native'],['terminal','opencode','terminal']])
  assert.deepEqual([...collector.activeIds].sort(),['native','terminal'].map(id=>nativeKey('opencode',id)))
  assert.equal(collector.hints.size,2)
  assert.equal(db.report('demo').totals.total,40)
})

function oldScope(db, kind, surface, native = scope.nativeId) {
  // Create the IDs and independent rows that v5 generated for each launcher.
  const id = key('n',scope.projectId,kind,native)
  const provider = 'v5/'+kind
  db.run(`INSERT INTO streams(id,project,workspace,provider,agentKind,native,surface)
    VALUES(?,?,?,?,?,?,?)`,id,scope.projectId,scope.workspaceId,provider,kind,native,surface)
  db.newSession(id,1,0)
  return {...scope,nativeId:native,provider,surface}
}

function historical(t) {
  const dir=mkdtempSync(join(tmpdir(),'report-v5-'))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  const path=join(dir,'old.sqlite')
  const old=new ReportIndex(path)
  function reopen() {
    old.db.exec(`UPDATE streams SET provider=agentKind;
      ALTER TABLE streams DROP COLUMN agentKind;
      ALTER TABLE sessions DROP COLUMN afterClear;
      DROP TABLE call_context;
      PRAGMA user_version=5`)
    old.close()
    const current=new ReportIndex(path)
    t.after(()=>current.close())
    return current
  }
  return {old,reopen}
}

test('v5 migrates a passive counter beside a detailed archive, preserving IDs, ownership and lineage',t=>{
  const {old,reopen} = historical(t)
  const active=oldScope(old,'opencode','terminal'), located=oldScope(old,'opencode2','history')
  old.recordSession({...active,totalTokens:51})
  const events = [{type:'turn',id:'request',at:1},{type:'item',id:'source',origin:'file',size:5,
    basis:'coarse',locator:{path:'/archived',line:9}}, use('a',49,2)]
  old.ingest(located,events,{key:'archived',path:'/archived',offset:20})
  old.setSourceAvailable(scope.projectId,'archived',false)
  const oldId=old.one("SELECT id FROM streams WHERE provider='v5/opencode2'").id
  const before=old.one('SELECT id,sid,turn FROM calls WHERE stream=?',oldId)
  const previous=old.one('SELECT id FROM items WHERE stream=?',oldId).id
  const child=oldScope(old,'claude','terminal','child')
  old.ingest(child,[use('b',3,3)])
  old.link(key('n','demo','claude','child'),key('n','demo','opencode',scope.nativeId),{nativeCall:'a'})
  const ix=reopen()
  const view=ix.report('demo',{sessionId:before.sid})
  assert.deepEqual([view.sessions.length,view.totals.total,view.totals.subagents],[2,56,5])
  assert.deepEqual([view.selectedSession.provider,view.selectedSession.surface,view.selectedSession.available],
    ['opencode','terminal',false])
  assert.deepEqual([view.selectedCall.id,view.selectedTurn.id,view.selectedCall.items[0].id],[before.id,before.turn,previous])
  assert.equal(ix.itemLocator('demo',previous).line,9)
  assert.equal(ix.one("SELECT id FROM streams WHERE provider='opencode'").id,oldId)
  ix.ingest({...scope,provider:'opencode'},events)
  ix.ingest({...scope,provider:'opencode2',nativeId:'late'},[{type:'lineage',id:'link',parentNativeId:scope.nativeId,parentCallId:'a'},use('c',1,4)])
  assert.deepEqual([ix.report('demo').totals.total,ix.report('demo').totals.subagents],[59,8])
  ix.transaction(()=>migrateProviderIdentities(ix))
  assert.equal(ix.report('demo').totals.total,59)
})

test('v5 retains disjoint archived calls from both aliases and reconciles duplicate final response IDs',t=>{
  const {old,reopen}=historical(t)
  const a=oldScope(old,'claude','history'), b=oldScope(old,'claude-agent-teams','terminal')
  const turn={type:'turn',id:'one-turn',at:1}
  const clear={type:'clear',id:'reset',at:5}
  old.ingest(a,[turn,use('a',4,2),use('overlap',7,3),clear,{...turn,id:'next',at:6},use('post',9,7)])
  old.ingest(b,[turn,use('b',6,2),use('overlap',8,4),clear,{...turn,id:'next',at:6},use('post',9,7)])
  const ix=reopen()
  const view=ix.report('demo')
  assert.equal(view.sessions.length,2)
  assert.ok(view.sessions.every(s=>s.provider==='claude-agent-teams' && s.surface==='terminal'))
  assert.deepEqual(view.sessions.map(s=>s.totals.total).sort((a,b)=>a-b),[11,24])
  assert.equal(ix.one('SELECT count(*) AS n FROM calls').n,4)
  assert.equal(view.totals.total,35)
  ix.ingest({...scope,provider:'claude'},[use('post',9,7)])
  assert.equal(ix.report('demo').totals.total,35)
})

test('a clear recorded under only one v5 alias splits archived usage and future appends once',t=>{
  const {old,reopen}=historical(t)
  const a=oldScope(old,'opencode','native'), b=oldScope(old,'opencode2','history')
  old.ingest(a,[use('before',4,1),use('after',7,6)])
  old.ingest(b,[{type:'clear',id:'from-host',at:5}])
  const ix=reopen()
  ix.ingest({...scope,provider:'opencode2'},[use('another',10,7)])
  const sessions=ix.report('demo').sessions.sort((a,b)=>a.ordinal-b.ordinal)
  assert.deepEqual(sessions.map(s=>[s.ordinal,s.afterClear,s.totals.total]),[[1,false,6],[2,true,21]])
})
