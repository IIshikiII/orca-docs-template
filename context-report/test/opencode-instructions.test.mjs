import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ReportIndex } from '../src/index.mjs';
import { digest } from '../src/providers/decode.mjs';
import { readSqlBatch, readSqlBody } from '../src/providers/sql.mjs';

async function journal(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'orca-opencode-input-'));
  t.after(() => rm(cwd, {recursive:true, force:true}));
  const path = join(cwd, 'session.db');
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE session_v2(id TEXT PRIMARY KEY, directory, parent_id, time_created);
    CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id, type, seq, time_created, time_updated, data);
    CREATE TABLE session_part(message_id, session_id, ordinal, data, time_created, time_updated);
    CREATE TABLE instruction_state(session_id TEXT PRIMARY KEY, epoch_start, through_seq, initial_values, current_values);
    CREATE TABLE instruction_blob(hash TEXT PRIMARY KEY, value);`);
  db.prepare('INSERT INTO session_v2 VALUES(?,?,NULL,0)').run('demo', cwd);
  const source = {path, cwd, nativeId:'demo', provider:'opencode2'};
  function blob(data) {
    const body = JSON.stringify(data);
    const id = digest('provider encoding:' + body);
    db.prepare('INSERT OR IGNORE INTO instruction_blob VALUES(?,?)').run(id, body);
    return id;
  }
  function message(type, seq, data) {
    db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run('m' + seq, 'demo', type, seq, seq, seq, JSON.stringify(data));
  }
  const assistant = seq => message('assistant', seq, {model:{id:'unmapped-demo-model'}, tokens:{input:1024, output:10}, time:{completed:seq}});
  return {source, db, blob, message, assistant};
}

test('OpenCode uses the initial state of the correct sequence epoch and keeps raw source text in its SQL blob', async t => {
  const {source, db, blob, message, assistant} = await journal(t);
  const marker = 'marker-é-🙂-opencode-instruction';
  const files = blob([{path:join(source.cwd, 'AGENTS.md'), content:marker}, {path:join(source.cwd, 'docs.md'), content:'local notes'}]);
  const state = {
    'core/instructions':files,
    'core/agent':blob({id:'worker', active:'selected instructions', inactive:'unselected instructions'}),
    'core/codemode':blob({total:2, namespaces:[{name:'demo', description:'tool group', tools:['demo.read','absent.from.render'],
      entries:[{path:'demo.read', line:'read schema'}]}]}),
    'core/skill-guidance':blob([{id:'demo-skill', description:'first guidance'}]),
    'core/date':blob('recorded date'), 'core/environment':blob('recorded environment'),
    'extension/future':blob('unsupported')
  };
  const later = {'core/instructions':blob([{path:'AGENTS.md',content:'changed future instructions'}])};
  db.prepare('INSERT INTO instruction_state VALUES(?,?,?,?,?)').run('demo', 3, 7, JSON.stringify(state), JSON.stringify(later));
  message('user', 1, {text:'first input'});
  assistant(2);
  assistant(5);
  message('system', 7, {text:'recorded instruction change', metadata:{notice:'instructions'}});
  assistant(8);
  const result = await readSqlBatch(source);
  assert.equal(result.available, true);
  assert.equal(result.skipped, 0);
  const contexts = result.events.filter(e => e.type === 'call-context');
  const detached = result.events.filter(e => e.type === 'item' && e.detached);
  assert.deepEqual(contexts.map(e=>e.callId), ['m5','m8']);
  assert.deepEqual(contexts[0].itemIds, contexts[1].itemIds);
  assert.equal(detached.length, 8);
  assert.equal(new Set(contexts[0].itemIds).size, detached.length);
  const instruction = detached.find(e=>e.source==='AGENTS.md');
  assert.equal(instruction.origin, 'instructions');
  assert.equal(instruction.size, Math.ceil(Buffer.byteLength(marker)/4));
  assert.equal(instruction.basis, 'coarse');
  assert.equal(instruction.operation, 'core/instructions');
  assert.equal(detached.find(e=>e.source==='docs.md').origin, 'file');
  assert.equal(detached.find(e=>e.source==='demo.read').origin, 'tools');
  assert.equal(detached.find(e=>e.source==='demo-skill').origin, 'system');
  assert.equal(instruction.locator.recordId.includes(files), true);
  assert.ok(!JSON.stringify(result).includes(marker));
  const first = await readSqlBody(instruction.locator, {limit:8});
  assert.equal(first.available, true);
  const remaining = await readSqlBody(instruction.locator, {offset:first.nextOffset});
  assert.equal(first.text+remaining.text, marker);
  assert.ok(result.events.some(e=>e.type==='item' && e.origin==='system' && !e.detached));

  // Existing version-2 indexes have frozen base prefixes and measured calls.
  // Replaying the upgraded reader attaches new sources without new charges.
  const index = new ReportIndex(':memory:');
  t.after(()=>index.close());
  const scope = {...source, projectId:'project', workspaceId:'workspace'};
  const oldCheckpoint = {...result.checkpoint, path:source.path, decoderVersion:2};
  index.ingest(scope, result.events.filter(e=>!e.detached && e.type!=='call-context'), oldCheckpoint);
  const upgrade = await readSqlBatch(source, oldCheckpoint);
  assert.equal(upgrade.checkpoint.decoderVersion, 4);
  const checkpoint = {...upgrade.checkpoint, path:source.path};
  index.ingest(scope, upgrade.events, checkpoint, oldCheckpoint);
  index.ingest(scope, upgrade.events, checkpoint);
  const stream = index.ensure(scope);
  const reportFor = raw => index.report('project', {nativeId:'demo', callId:index.alias(stream.id, raw)});
  const old = reportFor('m2'), middle = reportFor('m5'), last = reportFor('m8');
  assert.deepEqual(old.selectedCall.items.map(i=>i.origin), ['user']);
  assert.equal(middle.selectedCall.items.length, 9);
  assert.equal(last.selectedCall.items.length, 10);
  assert.equal(last.totals.total, 3*1034);

  assistant(9);
  const append = await readSqlBatch(source, checkpoint);
  assert.ok(append.bytesRead < result.bytesRead);
  assert.deepEqual(append.events.filter(e=>e.type==='call-context').map(e=>e.itemIds), [contexts[0].itemIds]);
  assert.equal(append.events.filter(e=>e.detached).length, 0);
  assert.equal((await readSqlBatch(source, append.checkpoint)).bytesRead, 0);
  db.prepare('UPDATE instruction_state SET epoch_start=11,through_seq=11,initial_values=current_values').run();
  assistant(12);
  const next = await readSqlBatch(source, append.checkpoint);
  const nextInstruction = next.events.find(e=>e.detached);
  assert.equal((await readSqlBody(nextInstruction.locator)).text, 'changed future instructions');
  assert.equal((await readSqlBody(instruction.locator)).text, marker);
  db.prepare('UPDATE instruction_blob SET value=? WHERE hash=?').run(JSON.stringify([{content:'different bytes'}]), files);
  assert.equal((await readSqlBody(instruction.locator)).available, false);
  db.prepare('DELETE FROM instruction_blob WHERE hash=?').run(nextInstruction.locator.instructionBlob);
  assert.equal((await readSqlBody(nextInstruction.locator)).available, false);
  assert.equal(reportFor('m5').selectedCall.items.length, 9);
});

test('partial or unreadable OpenCode instruction blobs leave the measured call available', async t => {
  const {source, db, blob, assistant} = await journal(t);
  const missing = digest('not in the journal'), broken = digest('malformed');
  db.prepare('INSERT INTO instruction_blob VALUES(?,?)').run(broken, '{');
  const state = {'core/date':missing, 'core/environment':broken, 'core/instructions':blob([{path:'AGENTS.md',content:'usable'}])};
  db.prepare('INSERT INTO instruction_state VALUES(?,?,?,?,?)').run('demo', 0, 0, JSON.stringify(state), '{}');
  assistant(1);
  const result = await readSqlBatch(source);
  assert.equal(result.available, true);
  assert.equal(result.skipped, 2);
  assert.equal(result.events.find(e=>e.type==='usage').input, 1024);
  const context = result.events.find(e=>e.type==='call-context');
  assert.equal(context.itemIds.length, 1);
  assert.equal(context.partial, true);
  assert.equal(result.checkpoint.instructionSets, undefined);
  db.prepare('INSERT INTO instruction_blob VALUES(?,?)').run(missing,JSON.stringify('restored date'));
  db.prepare('UPDATE instruction_blob SET value=? WHERE hash=?').run(JSON.stringify('restored environment'),broken);
  db.prepare('UPDATE session_message SET time_updated=2 WHERE id=?').run('m1');
  const restored = await readSqlBatch(source,result.checkpoint);
  const index = new ReportIndex(':memory:');
  t.after(()=>index.close());
  const scope = {...source,projectId:'project',workspaceId:'workspace'};
  index.ingest(scope,restored.events);
  const complete = index.report('project').selectedCall.items.length;
  assert.equal(complete,3);
  index.ingest(scope,result.events);
  assert.equal(index.report('project').selectedCall.items.length,complete);
});

test('SQL revisions preserve call order, moved parts, and outputs seen only by later calls', async t => {
  const {source,db,message} = await journal(t);
  const index = new ReportIndex(':memory:');
  t.after(()=>index.close());
  const scope = {...source,projectId:'project',workspaceId:'workspace'};
  const stream = index.ensure(scope);
  const input = native => {
    const callId = index.alias(stream.id,native);
    const {turn} = index.one('SELECT turn FROM calls WHERE id=?',callId);
    return index.report('project',{callId,turnId:turn}).selectedCall.items;
  };
  const answer = {id:'part-text',type:'text',text:'first answer'};
  const usage = {time:{created:2,completed:3},tokens:{input:10,output:2},content:[answer]};
  message('user',1,{text:'request'});
  message('assistant',2,usage);
  db.prepare('UPDATE session_message SET time_updated=19 WHERE id=?').run('m1');
  const first = await readSqlBatch(source);
  assert.deepEqual(first.events.filter(e=>e.type==='turn'||e.type==='call').map(e=>e.type),['turn','call']);
  const user = first.events.find(e=>e.type==='item' && e.origin==='user');
  const outgoing = first.events.find(e=>e.type==='item' && e.origin==='assistant');
  const atRevision2 = {...first.checkpoint,path:source.path,decoderVersion:2};
  // Version 2 saw the revised user row last. It also retained an independent
  // item archived before this provider rewrote its message metadata.
  index.ingest(scope,[{type:'item',id:'archived',origin:'user',size:5},...first.events.filter(e=>e!==user && e.type!=='turn'),
    ...first.events.filter(e=>e===user || e.type==='turn')],atRevision2);
  assert.equal(input('m2').length,1);
  const repaired = await readSqlBatch(source,atRevision2);
  index.ingest(scope,repaired.events,{...repaired.checkpoint,path:source.path},atRevision2);
  assert.equal(input('m2').length,2);
  assert.ok(input('m2').every(i=>i.origin==='user'));

  // This write moves the same logical content to durable ordinal 0, appends
  // a second part, and never updates its parent row's timestamp.
  const part = db.prepare('INSERT INTO session_part VALUES(?,?,?,?,?,?)');
  part.run('m2','demo',0,JSON.stringify(answer),20,20);
  part.run('m2','demo',1,JSON.stringify({type:'text',text:'additional output'}),21,21);
  message('assistant',22,{tokens:{input:50,output:2},content:[]});
  const next = await readSqlBatch(source,repaired.checkpoint);
  index.ingest(scope,next.events);
  assert.equal(input('m2').length,2);
  const later = input('m22');
  assert.equal(later.filter(i=>i.origin==='assistant').length,2);
  assert.equal(next.events.filter(e=>e.type==='item' && e.itemId===outgoing.itemId).length,1);
  const texts = await Promise.all(later.filter(i=>i.origin==='assistant').map(i=>readSqlBody(index.itemLocator('project',i.id))));
  assert.deepEqual(texts.map(b=>b.text).sort(),['additional output','first answer']);
  db.prepare('UPDATE session_message SET time_updated=25,data=? WHERE id=?').run(JSON.stringify({...usage,content:[]}), 'm2');
  const revision = await readSqlBatch(source,next.checkpoint);
  index.ingest(scope,revision.events);
  assert.ok(input('m2').every(i=>i.origin==='user'));
  assert.equal(input('m22').filter(i=>i.origin==='assistant').length,2);
  assert.equal(index.report('project').totals.total,64);
});
