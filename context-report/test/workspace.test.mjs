import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ensureLauncher,launcherPath,resolveProject} from '../src/workspace.mjs'
import {Collector} from '../src/collector.mjs'
import {ReportIndex} from '../src/index.mjs'
import {nativeKey} from '../src/provider-identity.mjs'
import {NativeJournal} from '../src/native.mjs'
import {DatabaseSync} from 'node:sqlite'

test('Orca identity includes other worktrees, excludes another host, same-named project and WSL', () => {
  const workspaces = {workspaces:[
    {id:'w1',projectId:'p',path:'/project/main',hostId:'local'},
    {id:'w2',projectId:'p',path:'/worktrees/other',hostId:null},
    {id:'other',projectId:'q',path:'/project/main2',hostId:'local'},
    {id:'remote',projectId:'p',path:'/project/main',hostId:'ssh:h'},
    {id:'wsl',projectId:'p',path:'//wsl.localhost/Distro/data',hostId:'local'}
  ],truncated:true}
  const projects = {projects:[{id:'p',name:'demo',kind:'folder',hostId:'local'},{id:'q',name:'demo',hostId:'ssh:h'}]}
  assert.deepEqual(resolveProject({workspaceId:'w1'},workspaces,projects).workspaces.map(w=>w.id),['w1','w2'])
  assert.equal(resolveProject({workspaceId:'w2'},workspaces,projects).partial,true)
  for (const id of ['other','remote','wsl','unknown']) assert.equal(resolveProject({workspaceId:id},workspaces,projects),null)
})

test('two explicit opens reuse the marker and preserve conflicting files and symlinks', async t => {
  const dir = await mkdtemp(join(tmpdir(),'orca-launcher-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path = join(dir,launcherPath)
  await Promise.all([ensureLauncher(dir,'p'),ensureLauncher(dir,'p')])
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),{version:1,projectId:'p'})
  await assert.rejects(ensureLauncher(dir,'different'))
  await writeFile(path,'private file')
  await assert.rejects(ensureLauncher(dir,'p'))
  assert.equal(await readFile(path,'utf8'),'private file')
  await rm(join(dir,'.orca'),{recursive:true})
  await mkdir(join(dir,'unrelated'))
  await symlink(join(dir,'unrelated'),join(dir,'.orca'))
  await assert.rejects(ensureLauncher(dir,'p'))
})

test('native clear is taken from a completed structured event and uses the preceding thread', async t => {
  const dir = await mkdtemp(join(tmpdir(),'orca-native-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const dbpath=join(dir,'chat.sqlite'), db=new DatabaseSync(dbpath)
  db.exec(`CREATE TABLE agent_session_records(session_id,record_json,adopted_native_id);
    CREATE TABLE journal_chat_state(session_id,workspace_id,epoch,last_sequence,last_activity_at);
    CREATE TABLE journal_items(session_id,epoch,ordinal,payload_json,context_clear,hidden,codex_thread_id,kind,turn_id);`)
  db.prepare('INSERT INTO agent_session_records VALUES(?,?,?)').run('host',JSON.stringify({provider:'codex',location:{executionHostId:'local'}}),'second')
  db.exec("INSERT INTO journal_chat_state VALUES('host','w',2,9,12)")
  const stmt=db.prepare("INSERT INTO journal_items VALUES('host',2,?,?,?,0,?,?,?)")
  stmt.run(1,'{}',0,'first','turn','turn-1')
  stmt.run(2,JSON.stringify({body:{text:'Example /clear'}}),0,null,'message',null)
  stmt.run(3,JSON.stringify({body:{contextClear:{operationId:'finished',clearedAt:8}}}),1,null,'status',null)
  stmt.run(4,'{}',0,'second','message',null)
  stmt.run(5,'{}',0,null,'turn','turn-2')
  db.close()
  const native = new NativeJournal(dbpath)
  const rows = native.snapshot([{id:'w'}])
  assert.equal(rows.length,2)
  assert.deepEqual(rows[0].events,[{type:'clear',id:'finished',at:8,nextNativeId:'second'}])
  assert.equal(rows[1].events.length,0)
  assert.deepEqual(native.turns(rows[0]).map(t=>t.id),['turn-1'])
  assert.deepEqual(native.turns(rows[1]).map(t=>t.id),['turn-2'])
  assert.equal(native.snapshot([{id:'unrelated'}]).length,0)
  native.reset()
})

test('an idle outgoing journal receives a late successor ID even after its last byte',async t=>{
  const index=new ReportIndex(':memory:')
  const workspace={id:'w',projectId:'p',name:'Demo'}, source={key:'journal',path:'/fixed',
    nativeId:'old',workspaceId:'w',provider:'codex'}
  const scope={...source,projectId:'p'}
  const clear={type:'clear',id:'executed',at:2}
  const cp={...source,generation:'same-file',offset:666,nativeBoundaries:'executed|'}
  index.ingest(scope,[{type:'usage',id:'paid',callId:'paid',at:1,input:8,output:2},clear],cp)
  const providers={async readBatch(s,prior){return {events:[],checkpoint:prior,bytesRead:0,available:true}}}
  const collector=new Collector({index,providers,native:{reset(){}},notify(){}})
  t.after(()=>{collector.close();index.close()})
  collector.scope={id:'p',workspace,workspaces:[workspace]}
  collector.sources.set(source.key,source)
  collector.available.add(source.key)
  collector.hints.set(nativeKey('codex','old'),{...scope,hostSessionId:'host',sequence:3,epoch:1,
    events:[{...clear,nextNativeId:'new'}]})
  collector.nativeOnly()
  assert.equal(collector.queue.has(source.key),true)
  await collector.drain()
  const sessions=index.report('p').sessions
  assert.deepEqual(sessions.map(s=>[s.nativeId,s.afterClear]).sort(),[['new',true],['old',false]])
  assert.equal(index.checkpoint('p',source.key).offset,666)
  assert.equal(collector.stats.bytesRead,0)
  collector.nativeOnly()
  assert.equal(collector.queue.size,0)
})

test('a project switch retires a pending read and late rows cannot enter either project', async t => {
  const members={a:{id:'one',projectId:'a',path:'/a',hostId:'local'},b:{id:'two',projectId:'b',path:'/b',hostId:'local'}}
  let selected = 'a', finish, entered
  const reading = new Promise(ok => { entered=ok })
  const saved = []
  const orca={host:{call:async method => {
    if(method==='workspace.readContext') return {workspaceId:members[selected].id}
    if(method==='workspace.list') return {workspaces:Object.values(members)}
    if(method==='project.list') return {projects:['a','b'].map(id=>({id,hostId:'local',name:'Demo'}))}
    if(method==='agents.list') return {agents:[]}
    return {sessions:[]}
  }}}
  const providers={setActiveWorkspaces:async()=>{},watchPaths:async()=>[],
    async *discover({workspaces}) { if(workspaces[0].id==='one') yield {path:'/missing/test',workspaceId:'one',nativeId:'n',provider:'p'} },
    async readBatch(){ entered(); return new Promise(resolve=>{finish=resolve}) }}
  const index={listCheckpoints:()=>[],checkpoint:()=>null,ingest:(scope)=>saved.push(scope.projectId)}
  const collector=new Collector({orca,index,providers,native:{reset(){},snapshot:()=>[]},notify(){}})
  t.after(()=>collector.close())
  await collector.refreshScope()
  await reading
  selected='b'
  await collector.refreshScope()
  finish({available:true,bytesRead:10,events:[],checkpoint:{offset:10}})
  await new Promise(resolve=>setTimeout(resolve,30))
  assert.deepEqual(saved,[])
  assert.equal(collector.scope.id,'b')
})
