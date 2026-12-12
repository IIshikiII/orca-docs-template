import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm, rename, truncate, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createProviders } from '../src/providers.mjs';
import { ReportIndex } from '../src/index.mjs';
import { measure } from '../src/providers/tokens.mjs';

const iso='2026-11-30T10:20:30Z';
const codex=(type,payload)=>({timestamp:iso,type,payload});
const asLines=records=>records.map(r=>JSON.stringify(r)+'\n').join('');
async function fixture(t) {
  const home=await mkdtemp(join(tmpdir(),'orca-journal-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const cwd=join(home,'work','docs-harness-demo'), other=join(home,'work','docs-harness-demo-copy');
  await Promise.all([mkdir(cwd,{recursive:true}),mkdir(other,{recursive:true})]);
  const dir=join(home,'.codex','sessions','2026','11','30');
  await mkdir(dir,{recursive:true});
  const make=(id,folder,rows)=>writeFile(join(dir,'rollout-'+id+'.jsonl'),asLines([codex('session_meta',{id,cwd:folder}),...rows]));
  const dataDir=join(home,'private');
  return {home,dir,cwd,other,make,dataDir,p:createProviders({home,env:{},dataDir}),opts:{workspaces:[{id:'workspace',path:cwd}],sessions:[]}};
}
async function gather(p,s,checkpoint) {
  let cp=checkpoint;
  const result={events:[],skipped:0,bytes:0};
  for (let n=0;n<100;n++) {
    const batch=await p.readBatch(s,cp);
    assert.ok(batch.available);
    result.events.push(...batch.events); result.bytes+=batch.bytesRead;result.skipped+=batch.skipped;
    cp=batch.checkpoint;
    if (!batch.more) return {...result,cp};
  }
  throw Error('batch made no progress');
}
const where=(arr,type)=>arr.filter(e=>e.type===type);
const msg=(role,text)=>codex('response_item',{type:'message',role,content:[{type:'input_text',text}]});
const u=(input,output,cache=0)=>({input_tokens:input,cached_input_tokens:cache,output_tokens:output,total_tokens:input+output});
const measured=(id,usage,cumulative)=>codex('token_usage_record',{thread_id:'demo',turn_id:'t',response_id:id,usage,thread_token_usage:cumulative});
const oldUsage=(last,total)=>codex('event_msg',{type:'token_count',info:{last_token_usage:last,total_token_usage:total}});

test('Codex separates compaction receipts, UI window readings and an opaque retained summary',async t=>{
  const {cwd,make,p,opts}=await fixture(t);
  const receipt=measured('compression',u(70,3),u(170,8));
  const compact=codex('compacted',{window_id:'second-window',compaction_response_id:'compression',
    latest_token_usage_record:receipt.payload,message:'',
    replacement_history:[{type:'compaction',encrypted_content:'opaque-provider-blob'}]});
  await make('demo',cwd,[codex('event_msg',{type:'task_started',turn_id:'t'}),
    codex('event_msg',{type:'item_completed',turn_id:'t',item:{type:'UserMessage'}}),
    measured('r1',u(100,5),u(100,5)),oldUsage(u(100,5),u(100,5)),receipt,compact,
    oldUsage({...u(0,0),total_tokens:54},u(100,5)),
    measured('r2',u(41,4),u(211,12)),oldUsage(u(41,4),u(141,9))]);
  const [s]=await Array.fromAsync(p.discover(opts)), {events,cp}=await gather(p,s);
  assert.deepEqual(where(events,'usage').map(e=>e.callId),['r1','compression','r2']);
  const fresh=new ReportIndex(':memory:'), upgraded=new ReportIndex(':memory:');
  t.after(()=>{fresh.close();upgraded.close()});
  const scope={...s,projectId:'demo'};
  fresh.ingest(scope,events);
  const r=fresh.report('demo');
  assert.equal(r.selectedSession.turns.length,1);
  assert.deepEqual(r.selectedSession.stages.map(g=>[g.kind,g.totals.total,g.before]),[['initial',178,null],['automatic',45,70]]);
  const summary=events.find(e=>e.origin==='summary');
  assert.equal(summary.size,null);
  assert.equal((await p.readBody(summary.locator)).available,false);
  assert.ok(!JSON.stringify(cp).includes('opaque-provider-blob'));

  // v3 stored a zero-token placeholder, a UI window counter and a repeated
  // last-response counter. Exercise replay using the real versioned checkpoint.
  const replay=(await gather(p,s,{...cp,decoderVersion:3})).events;
  const erroneous=[54,45];
  for (const e of replay) {
    if (e.type==='decoderRepair') upgraded.ingest(scope,[{type:'usage',id:e.legacyCallId,callId:e.legacyCallId,
      at:e.at,total:erroneous.shift(),input:0,output:0}]);
    else if (e.type==='compact') upgraded.ingest(scope,[{...e,automatic:false,before:undefined}]);
    else if (e.origin==='summary') upgraded.ingest(scope,[{...e,size:0,basis:'coarse',locator:{...e.locator,opaque:false}}]);
    else upgraded.ingest(scope,[e]);
  }
  assert.equal(erroneous.length,0);
  assert.equal(upgraded.report('demo').totals.total,322);
  upgraded.ingest(scope,replay);
  upgraded.ingest(scope,replay);
  assert.deepEqual(upgraded.report('demo').selectedSession.stages,r.selectedSession.stages);
  assert.equal(upgraded.report('demo').totals.total,223);
  assert.equal(upgraded.one("SELECT size FROM items WHERE origin='summary'").size,null);
});

test('Claude changed-ID clear opens its successor once and a later same-ID clear splits it',async t=>{
  const {home,cwd,p,opts}=await fixture(t);
  const dir=join(home,'.claude','projects',cwd.replace(/[^a-zA-Z0-9-]/g,'-'));
  await mkdir(dir,{recursive:true});
  const add=(type,data)=>({type,cwd,sessionId:'successor',timestamp:iso,...data});
  const user=(id,text,rest={})=>add('user',{uuid:id,message:{role:'user',content:text},...rest});
  const command=id=>add('system',{uuid:id,subtype:'local_command',commandRun:{command:'clear',args:''}});
  const answer=id=>add('assistant',{uuid:'a'+id,message:{id,role:'assistant',content:[{type:'text',text:'ok'}],
    usage:{input_tokens:8,output_tokens:2}}});
  const path=join(dir,'successor.jsonl');
  await writeFile(path,asLines([user('local','command display',{rowSource:'local'}),command('clear1'),
    user('a','A quoted /clear'),answer('r1'),command('clear2'),user('b','next'),answer('r2')]));
  const [s]=await Array.fromAsync(p.discover(opts)), initial=await gather(p,s);
  assert.deepEqual(where(initial.events,'clear').map(e=>e.opensSession),[true,false]);
  assert.deepEqual(where(initial.events,'turn').map(e=>e.turnId),['a','b']);
  const index=new ReportIndex(':memory:');t.after(()=>index.close());
  const scope={...s,projectId:'demo'};
  index.ingest(scope,initial.events);index.ingest(scope,initial.events);
  assert.deepEqual(index.report('demo').sessions.map(s=>[s.afterClear,s.totals.total]),[[true,10],[true,10]]);
});

test('discovery binds exact working directories, genuine launches and changed projects',async t=>{
  const {cwd,other,make,p,opts}=await fixture(t);
  await make('demo',cwd,[]);await make('neighbour',other,[]);
  assert.deepEqual((await Array.fromAsync(p.discover(opts))).map(s=>s.nativeId),['demo']);
  const second={workspaces:[{id:'sibling',path:other}],sessions:[]};
  assert.deepEqual((await Array.fromAsync(p.discover(second))).map(s=>s.nativeId),['neighbour']);
  const ambiguous={...opts,workspaces:[...opts.workspaces,{id:'alias',path:cwd}]};
  assert.deepEqual(await Array.fromAsync(p.discover(ambiguous)),[]);
  ambiguous.sessions.push({id:'demo',provider:'codex',workspaceId:'alias'});
  assert.equal((await Array.fromAsync(p.discover(ambiguous)))[0].workspaceId,'alias');
});

test('archived Codex rollouts follow changes in workspace ownership without waiting for a rescan',async t=>{
  const {home,dir,cwd,make,p,opts}=await fixture(t);
  await make('demo',cwd,[]);
  const archive=join(home,'.codex','archived_sessions');
  await mkdir(archive);
  await rename(join(dir,'rollout-demo.jsonl'),join(archive,'rollout-demo.jsonl'));
  const owners=async ()=> (await Array.fromAsync(p.discover(opts))).map(s=>s.workspaceId);
  assert.deepEqual(await owners(),['workspace']);
  opts.workspaces.push({id:'alias',path:cwd});
  assert.deepEqual(await owners(),[]);
  opts.sessions.push({nativeId:'demo',provider:'codex',workspaceId:'alias'});
  assert.deepEqual(await owners(),['alias']);
  opts.sessions.push({nativeId:'demo',provider:'codex',workspaceId:'workspace'});
  assert.deepEqual(await owners(),[]);
  opts.sessions.pop();
  assert.deepEqual(await owners(),['alias']);
});

test('Codex freezes input before its answer and reconciles per-response / legacy counters',async t=>{
  const {cwd,make,p,opts}=await fixture(t);
  const count=u(1000,100,200);
  const tool=codex('response_item',{type:'custom_tool_call',name:'exec',call_id:'tool',input:'text(await tools.exec_command({cmd:"cat docs/architecture/overview.md"}))'});
  const answer=codex('response_item',{type:'custom_tool_call_output',call_id:'tool',output:[{type:'text',text:'private-file-marker'}]});
  const args=codex('response_item',{type:'function_call',name:'exec_command',arguments:JSON.stringify({cmd:'echo AGENTS.md'}),call_id:'echo'});
  const printed=codex('response_item',{type:'function_call_output',call_id:'echo',output:'AGENTS.md'});
  await make('demo',cwd,[codex('event_msg',{type:'task_started',turn_id:'t'}),msg('user','/clear and /compact are examples'),
    tool,measured('r1',count,count),answer,oldUsage(count,count),args,measured('r2',count,u(2000,200,400)),printed,oldUsage(count,u(2000,200,400)),
    codex('compacted',{window_id:'stage2',trigger:'auto',message:'summary'}),codex('event_msg',{type:'context_cleared'}),msg('user','abcdef12')]);
  const [s]=await Array.fromAsync(p.discover(opts)), {events,cp,skipped}=await gather(p,s);
  assert.equal(skipped,0);
  assert.deepEqual(where(events,'usage').map(e=>e.callId),['r1','r2']);
  assert.deepEqual(where(events,'usage').map(e=>e.cached),[200,200]);
  const file=events.find(e=>e.origin==='file');
  const first=events.findIndex(e=>e.callId==='r1' && e.type==='usage');
  assert.ok(events.indexOf(file)>first);
  assert.ok(events.some(e=>e.type==='call' && e.callId===events[first].startedCallId));
  assert.equal(file.source,'docs/architecture/overview.md');
  assert.ok(events.some(e=>e.origin==='command' && e.source==='exec_command'));
  assert.equal(where(events,'clear').length,1);assert.equal(where(events,'compact')[0].automatic,true);
  const last=events.findLast(e=>e.origin==='user');
  assert.equal(last.size,2);assert.equal(last.basis,'coarse');
  assert.equal(JSON.stringify({events,cp}).includes('private-file-marker'),false);
  assert.deepEqual(await p.readBody(file.locator,{offset:8,limit:4}),{available:true,text:'file',nextOffset:12});
});

test('a partial tail, corruption, restart, rotation and deletion retain verifiable evidence',async t=>{
  const {home,cwd,make,p,opts}=await fixture(t);
  await make('demo',cwd,[msg('user','old body')]);
  const [s]=await Array.fromAsync(p.discover(opts)), scanned=await gather(p,s);
  const loc=where(scanned.events,'item')[0].locator;
  const expected=JSON.stringify(msg('user','новый полный текст 🐋'));
  await appendFile(s.path,expected.slice(0,-12));
  const partial=await gather(p,s,scanned.cp);
  assert.equal(partial.cp.offset,scanned.cp.offset);
  assert.equal(partial.events.length,0);
  await appendFile(s.path,expected.slice(-12)+'\nmalformed\n'+asLines([msg('user','valid after error')]));
  const restart=createProviders({home,env:{}});
  const completed=await gather(restart,s,partial.cp);
  assert.equal(completed.skipped,1); assert.equal(where(completed.events,'item').length,2);
  assert.equal((await gather(restart,s,completed.cp)).bytes,0);
  await rename(s.path,s.path+'.old');
  await make('demo',cwd,[msg('user','different body')]);
  const replacement=await gather(restart,s,completed.cp);
  assert.notEqual(replacement.cp.generation,completed.cp.generation);
  assert.equal((await p.readBody(loc)).available,false);
  const newer=where(replacement.events,'item')[0];
  await rm(s.path); assert.equal((await p.readBody(newer.locator)).available,false);
  assert.equal((await p.readBatch(s,replacement.cp)).available,false);
});

test('known model encodings match official multilingual and long tiktoken vectors offline',()=>{
  const strings=['hello, world!','Привет, мир 🌍',"DON'T + whitespace \n ↗",' '.repeat(10000),'ж'.repeat(1000)];
  for (const [model,expected] of [['gpt-4o',[4,6,7,79,1000]],['gpt-4',[4,9,7,79,1000]]]) {
    assert.deepEqual(strings.map(s=>measure(s,model).size),expected);
    assert.equal(measure('visible',model).basis,'tokenizer');
  }
  assert.equal(measure('','unknown').size,0);
  assert.deepEqual(measure(undefined,'gpt-4o'),{size:null,basis:'unknown',method:'unavailable'});
  assert.equal(measure(undefined,'gpt-4o',0).basis,'measured');
});

test('Claude preserves request blobs, explicit membership, cache write/read semantics, and optional hook chains',async t=>{
  const {home,cwd,p,opts,dataDir}=await fixture(t);
  const cdir=join(home,'.claude'), folder=join(cdir,'projects',cwd.replace(/[^a-zA-Z0-9-]/g,'-'));
  await mkdir(folder,{recursive:true});
  const transcript=join(folder,'session-1.jsonl');
  const b=(type,rest)=>({type,sessionId:'session-1',cwd,timestamp:iso,...rest});
  await writeFile(transcript,asLines([
    b('user',{uuid:'u',message:{role:'user',content:'UniqueBodyMarker'}}),
    b('api-request-shape',{shapeHash:'shape',shape:{system:[{type:'text',text:'system'}],tools:[]}}),
    b('api-request-blob',{hash:'blob',message:{role:'user',content:'UniqueBodyMarker'}}),
    b('api-request',{id:'request',shapeHash:'shape',keep:0,tail:['blob']}),
    b('assistant',{uuid:'a',requestRef:'request',message:{id:'m',role:'assistant',content:[{type:'text',text:'answer'}],usage:{input_tokens:10,cache_read_input_tokens:25,cache_creation_input_tokens:5,output_tokens:4}}}),
  ]));
  const [s]=await Array.fromAsync(p.discover(opts));
  const initial=await gather(p,s);
  assert.equal(where(initial.events,'call')[0].composition,'snapshot');assert.equal(where(initial.events,'call')[0].itemIds.length,2);
  assert.equal(where(initial.events,'usage')[0].input,40);assert.equal(where(initial.events,'usage')[0].cached,25);
  assert.equal(JSON.stringify(initial.cp).includes('UniqueBodyMarker'),false);
  const original={hooks:{SessionStart:[{matcher:'clear',hooks:[{type:'command',command:'other-tool'}]}]},theme:'dark'};
  const settings=join(cdir,'settings.json');await writeFile(settings,JSON.stringify(original));
  await p.setActiveWorkspaces(opts.workspaces);
  await p.setHook('claude',true);await p.setHook('claude',true);
  const configured=JSON.parse(await readFile(settings,'utf8'));assert.equal(configured.hooks.SessionStart.length,2);
  const program=join(dataDir,'hooks','observe-clear.cjs');
  const event={hook_event_name:'SessionStart',source:'clear',session_id:'session-1',cwd,transcript_path:transcript};
  const launch=e=>spawnSync(process.execPath,[program],{input:JSON.stringify(e),encoding:'utf8'});
  assert.equal(launch(event).status,0);assert.equal(launch({...event,cwd:'/unrelated/missing'}).status,0);
  await appendFile(transcript,asLines([b('user',{uuid:'after',message:{role:'user',content:'next'}})]));
  const second=await gather(p,s,initial.cp);
  assert.equal(second.events[0].type,'clear');
  assert.equal(where(second.events,'turn').length,1);
  assert.equal((await p.setHook('claude',false)).enabled,false);
  assert.deepEqual(JSON.parse(await readFile(settings,'utf8')),original);
});

test('legacy counters and inherited fork evidence never charge the parent twice',async t=>{
  const {cwd,make,p,opts}=await fixture(t);
  await make('child',cwd,[codex('session_meta',{id:'parent',cwd}),msg('assistant','inherited'),oldUsage(u(100,2),u(100,2)),
    codex('event_msg',{type:'thread_settings_applied',thread_id:'child'}),codex('event_msg',{type:'task_started',turn_id:'child-turn'}),
    msg('assistant','mine'),oldUsage(u(50,4),u(150,6)),oldUsage(u(50,4),u(150,6))]);
  const [s]=await Array.fromAsync(p.discover(opts)), {events}=await gather(p,s);
  assert.deepEqual(where(events,'usage').map(e=>e.total),[54]);assert.equal(where(events,'call').length,1);
  assert.equal(where(events,'item').filter(e=>e.origin==='assistant').length,2);
});

test('OpenCode SQLite rows are scoped, paged and located by record hash',async t=>{
  const {home,cwd,other,p,opts}=await fixture(t);
  const dir=join(home,'.local','share','opencode');await mkdir(dir,{recursive:true});const path=join(dir,'opencode.db');
  const db=new DatabaseSync(path);
  db.exec('CREATE TABLE session(id,directory,parent_id,time_updated);CREATE TABLE message(id,session_id,time_created,time_updated,data);CREATE TABLE part(id,session_id,message_id,time_created,data)');
  const put=db.prepare('INSERT INTO session VALUES(?,?,null,0)');put.run('s1',cwd);put.run('other',other);
  db.prepare('INSERT INTO message VALUES(?,?,?,?,?)').run('m1','s1',1,1,JSON.stringify({role:'user'}));
  db.prepare('INSERT INTO part VALUES(?,?,?,?,?)').run('p','s1','m1',1,JSON.stringify({type:'text',text:'sqlite secret'}));
  db.prepare('INSERT INTO message VALUES(?,?,?,?,?)').run('m2','s1',2,2,JSON.stringify({role:'assistant',parentID:'m1',tokens:{input:2,output:3,cache:{read:4,write:1},total:10}}));
  const [s]=await Array.fromAsync(p.discover(opts));assert.equal(s.nativeId,'s1');
  const result=await gather(p,s);assert.equal(where(result.events,'usage')[0].input,7);const loc=where(result.events,'item')[0].locator;
  assert.equal((await p.readBody(loc)).text,'sqlite secret');assert.equal(JSON.stringify(result.cp).includes('secret'),false);
  db.prepare('UPDATE part SET data=?').run(JSON.stringify({type:'text',text:'changed'}));db.close();assert.equal((await p.readBody(loc)).available,false);
});

test('OpenCode v2 keeps the SQLite type column, inline user text, disjoint reasoning, and compaction',async t=>{
  const {home,cwd,p,opts}=await fixture(t);
  const dir=join(home,'.local','share','opencode');await mkdir(dir,{recursive:true});const db=new DatabaseSync(join(dir,'opencode.db'));
  db.exec('CREATE TABLE session_v2(id,directory,parent_id,time_created,time_updated,fork_session_id,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write);CREATE TABLE session_message(id,session_id,type,seq,time_created,time_updated,data);CREATE TABLE session_part(message_id,session_id,ordinal,type,time_created,time_updated,data)');
  db.prepare('INSERT INTO session_v2 VALUES(?,?,null,0,3,null,10,4,3,30,2)').run('v2',cwd);
  const put=db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)');
  put.run('u','v2','user',0,1,1,JSON.stringify({text:'ordinary V2 request'}));
  put.run('a','v2','assistant',1,2,2,JSON.stringify({tokens:{input:10,output:4,reasoning:3,cache:{read:30,write:2}},time:{completed:2}}));
  put.run('c','v2','compaction',2,3,3,JSON.stringify({reason:'auto',status:'completed',summary:'short summary'}));
  db.prepare('INSERT INTO session_part VALUES(?,?,?,?,?,?,?)').run('a','v2',0,'tool',2,2,JSON.stringify({type:'tool',name:'read',state:{status:'completed',input:{filePath:'AGENTS.md'},content:[{type:'text',text:'real instructions'}]}}));
  db.close();
  const hint={provider:'opencode2',nativeId:'v2',workspaceId:'workspace'};
  const [s]=await Array.fromAsync(p.discover({...opts,sessions:[hint]}));assert.equal(s.provider,'opencode2');
  const history={...hint,surface:'history'}, launched={...hint,provider:'opencode',surface:'terminal'};
  for (const hints of [[history,launched],[launched,history]]) {
    const [bound]=await Array.fromAsync(p.discover({...opts,sessions:hints}));
    assert.equal(bound.provider,'opencode');
    assert.equal(bound.key,s.key);
  }
  const {events,cp}=await gather(p,s);
  assert.equal(where(events,'lifetime')[0].total,49);
  const call=where(events,'usage')[0];assert.equal(call.input,42);assert.equal(call.output,7);assert.equal(call.reasoning,3);
  assert.equal(where(events,'compact')[0].automatic,true);
  for (const [origin,text] of [['user','ordinary V2 request'],['instructions','real instructions'],['summary','short summary']]) {
    assert.equal((await p.readBody(events.find(e=>e.origin===origin).locator)).text,text);
  }
  assert.equal((await p.readBatch(s,cp)).bytesRead,0);
});

test('Claude usage records identify unique physical fragments for broad-counter reconciliation',async t=>{
  const {home,cwd,p,opts}=await fixture(t);
  const folder=join(home,'.claude','projects',cwd.replace(/[^a-zA-Z0-9-]/g,'-'));await mkdir(folder,{recursive:true});
  const m={id:'answer',role:'assistant',content:[{type:'text',text:'same response'}],
    usage:{input_tokens:10,cache_creation_input_tokens:3,cache_read_input_tokens:2,output_tokens:4}};
  await writeFile(join(folder,'session.jsonl'),asLines(['fragment1','fragment2'].map(uuid=>({type:'assistant',sessionId:'session',cwd,requestRef:'call',uuid,message:m}))));
  const [s]=await Array.fromAsync(p.discover(opts));const {events}=await gather(p,s);const usage=where(events,'usage');
  assert.deepEqual(usage.map(e=>[e.callId,e.historyPartId,e.historyPartTotal]),[['call','fragment1',19],['call','fragment2',19]]);
});

test('older AppImage observer registrations migrate and keep the provider running when their wrapper is missing',async t=>{
  const {home,cwd,p,opts,dataDir}=await fixture(t);
  const folder=join(home,'.claude');const script=join(dataDir,'hooks','observe-clear.cjs');
  await mkdir(folder,{recursive:true});
  const own={type:'command',command:"ELECTRON_RUN_AS_NODE=1 '/tmp/.mount_Orca.stale/orca-ide' '"+script+"'"};
  const unrelated={type:'command',command:'true'};
  const settings=join(folder,'settings.json');
  await writeFile(settings,JSON.stringify({hooks:{SessionStart:[{matcher:'clear',hooks:[unrelated,own]}]}}));
  assert.equal((await p.hookState('claude')).enabled,true);
  await p.setActiveWorkspaces(opts.workspaces);
  const newGroups=JSON.parse(await readFile(settings)).hooks.SessionStart;
  assert.deepEqual(newGroups[0].hooks,[unrelated]);
  const command=newGroups[1].hooks[0].command;
  assert.equal(command.includes('.mount_Orca'),false);
  await rm(join(dataDir,'hooks','observe-clear.sh'));
  assert.equal(spawnSync('sh',['-c',command],{cwd,input:'{}'}).status,0);
  await p.setHook('claude',false);
  assert.deepEqual(JSON.parse(await readFile(settings)).hooks.SessionStart,[{matcher:'clear',hooks:[unrelated]}]);
});

test('Copilot links a persistent usage ID to the answer and counts the tool baseline once',async t=>{
  const {home,cwd,p,opts}=await fixture(t);
  const session='copilot-test',folder=join(home,'.copilot','session-state',session),apiCallId='x'.repeat(512);
  await mkdir(folder,{recursive:true});
  const row=(type,data,id=type)=>({type,data,id,timestamp:iso});
  const usage={accounting:{sourceSessionId:session,usageId:apiCallId},inputTokens:17242,cacheReadTokens:42,
    cacheWriteTokens:3,outputTokens:6,reasoningTokens:2,toolTokenCount:10070};
  await writeFile(join(folder,'events.jsonl'),asLines([
    row('session.start',{sessionId:session,context:{cwd}}),
    row('user.message',{content:'fixture',messageId:'user'}),
    row('system.message',{content:'visible system'}),
    row('session.tool_baseline',{tools:[{name:'read',deferred:false}]}),
    row('session.usage_record',{apiCallIdFromUsageId:true,usage}),
    row('assistant.message',{apiCallId,content:'fixture answer'}),
  ]));
  const [s]=await Array.fromAsync(p.discover(opts)), {events,cp}=await gather(p,s);
  const calls=where(events,'call'),usageRows=where(events,'usage');
  assert.equal(calls.length,1);assert.equal(calls[0].itemIds.length,3);
  assert.deepEqual(usageRows.map(u=>[u.input,u.output,u.cached,u.reasoning]),[[17242,6,42,2]]);
  assert.equal(calls[0].callId,usageRows[0].callId);
  const tools=events.find(e=>e.origin==='tools');
  assert.equal(tools.size,10070);assert.equal(tools.basis,'measured');
  assert.equal((await p.readBody(tools.locator)).text,'[{"name":"read","deferred":false}]');
  assert.equal(JSON.stringify(cp).includes(apiCallId),false);
});

test('a model named in the Codex header covers its base prompt; structured task IDs survive',async t=>{
  const {cwd,dir,p,opts}=await fixture(t);
  await writeFile(join(dir,'rollout-header.jsonl'),asLines([
    codex('session_meta',{id:'known',cwd,model:'gpt-4o',base_instructions:{text:'hello, world!'}}),
    codex('event_msg',{type:'task_started',turn_id:'t',turn_attribution:{task_id:'ticket-123'}})
  ]));
  const [s]=await Array.fromAsync(p.discover(opts)), {events}=await gather(p,s);
  assert.equal(where(events,'item')[0].size,4);assert.equal(where(events,'item')[0].basis,'tokenizer');assert.equal(where(events,'turn')[0].task,'ticket-123');
});
