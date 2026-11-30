// Run the real collector against an isolated provider home, bound to a registered demo
// worktree. --desktop also supports an independent, short check through the live worker.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Collector } from '../src/collector.mjs'
import { ReportIndex } from '../src/index.mjs'
import { NativeJournal } from '../src/native.mjs'
import { createProviders } from '../src/providers.mjs'

const execute = promisify(execFile)
const cli = process.env.ORCA_BENCH_CLI || 'orca-ide'
const day = Date.UTC(2021,9,17,12)
const marker = 'Synthetic-benchmark-' + randomUUID()
const stamp = () => ({wall:performance.now(),cpu:process.cpuUsage(),rss:process.memoryUsage.rss()})
function measure(before) {
  const after = stamp()
  return {ms:Math.round(after.wall-before.wall),cpuMs:Math.round(
    (after.cpu.user+after.cpu.system-before.cpu.user-before.cpu.system)/1000),
  rssBeforeMiB:Math.round(before.rss/1048576),rssAfterMiB:Math.round(after.rss/1048576)}
}
async function orca(...args) {
  const {stdout} = await execute(cli,[...args,'--json'],{maxBuffer:16*1024*1024})
  const data = JSON.parse(stdout)
  assert.ok(data.ok,'Orca CLI rejected a QA request')
  return data.result
}
async function until(check,timeout = 90000,interval = 35) {
  const end = Date.now()+timeout
  while (Date.now()<end) {
    const value = await check()
    if (value) return value
    await delay(interval)
  }
  throw new Error('QA condition timed out')
}
function line(type,payload,sec) {
  return JSON.stringify({type,payload,timestamp:new Date(day+sec*1000).toISOString()})+'\n'
}
function usage(id,n) {
  return line('token_usage_record',{thread_id:id,turn_id:'bench-turn',response_id:'r'+n,
    usage:{input_tokens:10,cached_input_tokens:2,output_tokens:2,total_tokens:12}},n+3)
}
function journal(id,cwd,calls) {
  const rows = [line('session_meta',{id,cwd,model:'qa-unknown'},0),
    line('event_msg',{type:'task_started',turn_id:'bench-turn'},1)]
  for (let i=0;i<calls;i++) {
    const text = (i === 0 ? marker+' ':String(i)+' ') + 'Synthetic observation. '.repeat(64)
    rows.push(line('response_item',{type:'message',role:'user',content:[{type:'input_text',text}]},i+2),usage(id,i))
  }
  return rows.join('')
}
function today(root) {
  const date = new Date()
  return join(root,'sessions',String(date.getFullYear()),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0'))
}
async function markerCount(dir) {
  let hits = 0
  for (const file of await readdir(dir,{withFileTypes:true})) {
    const path = join(dir,file.name)
    if (file.isDirectory()) hits += await markerCount(path)
    else if (file.isFile() && (await readFile(path)).includes(marker)) hits++
  }
  return hits
}
async function runIsolated(workspaces) {
  const dir = await mkdtemp(join(tmpdir(),'orca-context-benchmark-'))
  const privateDir = join(dir,'statistics')
  const sourceDir = today(join(dir,'.codex'))
  const ids = Array.from({length:6},()=>randomUUID())
  const calls = 440
  const files = ids.map(id=>join(sourceDir,'rollout-benchmark-'+id+'.jsonl'))
  const baseline = execute(process.execPath,[fileURLToPath(import.meta.url),'--baseline'])
  let index, collector, openReads = 0, maxReads = 0, maxQueue = 0, reused = false, attempts = 0
  const netConnect = Socket.prototype.connect, fetch = globalThis.fetch
  const projectId = workspaces[0].projectId
  const measured = {}
  try {
    // Local files and watches remain available. Any attempted network connection fails
    // the check even if a decoder swallowed its own fetch or transport error.
    Socket.prototype.connect = function () { attempts++; throw new Error('QA offline') }
    globalThis.fetch = async () => { attempts++; throw new Error('QA offline') }
    await mkdir(sourceDir,{recursive:true})
    await Promise.all(files.map((path,i)=>writeFile(path,journal(ids[i],workspaces[i%workspaces.length].path,calls),{flag:'wx'})))
    const sizes = await Promise.all(files.map(async path=>(await stat(path)).size))
    const host = {call:async method=>{
      if (method === 'workspace.readContext') return {workspaceId:workspaces[0].id}
      if (method === 'workspace.list') return {workspaces}
      if (method === 'project.list') return {projects:[{id:projectId,hostId:'local',name:'docs-harness-demo'}]}
      if (method === 'agent.listSessions') return {sessions:[]}
      if (method === 'agents.list') return {agents:[]}
      throw new Error('Unexpected host method')
    }}
    async function start() {
      index = new ReportIndex(join(privateDir,'statistics.sqlite'))
      const providers = createProviders({home:dir,env:{},dataDir:privateDir})
      const read = providers.readBatch
      providers.readBatch = async (s,cp,opts)=>{
        reused ||= !!cp?.offset
        openReads++; maxReads = Math.max(maxReads,openReads)
        maxQueue = Math.max(maxQueue,collector.queue.size)
        try { return await read(s,cp,opts) } finally { openReads-- }
      }
      collector = new Collector({orca:{host},index,providers,
        native:new NativeJournal(join(dir,'absent-guest-journal')),notify:()=>{}})
      await collector.refreshScope()
      assert.equal(collector.scope.id,projectId)
      return providers
    }
    const cold = stamp()
    await start()
    const cp = await until(()=>index.listCheckpoints(projectId).find(c=>c.offset>0 && c.offset<sizes[files.indexOf(c.path)]))
    const bytesBeforeRestart = collector.diagnostics().bytesRead
    collector.close(); index.close()
    reused = false
    const providers = await start()
    await until(()=>index.report(projectId,{summaryOnly:true}).totals.total === calls*ids.length*12)
    const coldDone = collector.diagnostics()
    measured.cold = {...measure(cold),fileBytes:sizes.reduce((a,b)=>a+b,0),diagnosticBytes:bytesBeforeRestart+coldDone.bytesRead,
      files:files.length,calls:calls*ids.length,maxQueue,maxConcurrentReads:maxReads,
      restartOffset:cp.offset,resumedFromSavedCursor:reused}
    assert.equal(maxReads,1)
    const first = index.report(projectId,{nativeId:ids[0]}).selectedCall.items[0]
    const locator = index.itemLocator(projectId,first.id)
    assert.ok((await providers.readBody(locator,{offset:0,limit:100})).text.includes(marker))
    const tail = usage(ids[0],calls)
    const cursor = () => index.listCheckpoints(projectId).find(c=>c.path===files[0])
    const originalOffset = cursor().offset
    const atTail = stamp(), oldBytes = collector.diagnostics().bytesRead
    await appendFile(files[0],tail.slice(0,30))
    await delay(350)
    assert.equal(cursor().offset,originalOffset)
    await appendFile(files[0],tail.slice(30)+'{malformed sample}\n')
    await until(()=>cursor().offset>originalOffset)
    assert.equal(index.report(projectId,{summaryOnly:true}).totals.total,(calls*ids.length+1)*12)
    measured.tail = {...measure(atTail),appendBytes:Buffer.byteLength(tail+'{malformed sample}\n'),
      diagnosticBytes:collector.diagnostics().bytesRead-oldBytes,skipped:collector.diagnostics().recordsSkipped,
      previouslyIndexedFileBytes:originalOffset,completedPartialRecord:true}
    const rotated = files[0]+'.previous'
    await rename(files[0],rotated)
    await writeFile(files[0],(await readFile(rotated,'utf8'))+usage(ids[0],calls+1),{flag:'wx'})
    await until(()=>index.report(projectId,{summaryOnly:true}).totals.total === (calls*ids.length+2)*12)
    await rm(files[0])
    await until(()=>cursor().available===false)
    assert.equal((await providers.readBody(locator,{offset:0,limit:100})).available,false)
    assert.equal(index.report(projectId,{nativeId:ids[0]}).selectedCall.items[0].id,first.id)
    await until(()=>!collector.diagnostics().indexing)
    const beforeIdle = collector.diagnostics(), idle = stamp()
    await delay(60000)
    const afterIdle = collector.diagnostics()
    measured.idle = {...measure(idle),newDiagnosticBytes:afterIdle.bytesRead-beforeIdle.bytesRead,
      newRecords:afterIdle.recordsRead-beforeIdle.recordsRead,queue:afterIdle.queueDepth}
    measured.baseline = JSON.parse((await baseline).stdout)
    measured.recovery = {expectedTokens:(calls*ids.length+2)*12,actualTokens:index.report(projectId,{summaryOnly:true}).totals.total,
      sourceUnavailable:true,retainedItem:true,privateMarkerHits:await markerCount(privateDir),networkAttempts:attempts}
    assert.equal(measured.idle.newDiagnosticBytes,0)
    assert.equal(measured.recovery.privateMarkerHits,0)
    assert.equal(attempts,0)
    return measured
  } finally {
    Socket.prototype.connect = netConnect
    globalThis.fetch = fetch
    collector?.close()
    index?.close()
    await rm(dir,{recursive:true,force:true})
  }
}
async function runDesktop(workspaces) {
  const id = randomUUID()
  const workspace = workspaces[0], projectId = workspace.projectId
  const home = process.env.CODEX_HOME || join(homedir(),'.codex'), directory = today(home)
  const file = join(directory,'rollout-benchmark-'+id+'.jsonl')
  const request = async (name,input) => (await orca('plugin','dev','request','local.context-report',name,
    '--data',JSON.stringify({projectId,...input}))).result
  const options = {nativeId:id,from:day,to:day+86400000,summaryOnly:true}
  const current = await request('report.read',options)
  assert.equal(current.project?.id,projectId,'Activate the demo before the desktop benchmark')
  const calls = 250
  const text = journal(id,workspace.path,calls)
  await mkdir(directory,{recursive:true})
  await writeFile(file,text,{flag:'wx',mode:0o600})
  try {
    const waitSession = async (predicate) => until(async ()=>{
      const d = await request('report.read',options)
      return d.selectedSession?.nativeId === id && predicate(d.selectedSession) ? d:null
    },90000,500)
    const ready = await waitSession(s=>s.totals.total===calls*12)
    const full = await request('report.read',{...options,summaryOnly:false,itemLimit:4})
    const item = full.selectedCall.items[0]
    const body = () => request('report.body',{itemId:item.id,offset:0})
    assert.ok((await body()).text.includes(marker))
    const start = performance.now(), addition = usage(id,calls)
    await appendFile(file,addition)
    const appended = await waitSession(s=>s.totals.total===(calls+1)*12)
    const latency = Math.round(performance.now()-start)
    await rm(file)
    const removed = await waitSession(s=>s.available===false && s.totals.total===(calls+1)*12)
    assert.equal((await body()).available,false)
    return {nativeId:id,projectId,inputBytes:Buffer.byteLength(text),calls:calls+1,
      expectedTokens:(calls+1)*12,actualTokens:removed.selectedSession.totals.total,
      tailBytes:Buffer.byteLength(addition),tailLatencyMs:latency,
      projectDiagnosticTailBytes:appended.diagnostics.bytesRead-ready.diagnostics.bytesRead,
      archivedUnavailable:removed.selectedSession.available===false}
  } finally { await rm(file,{force:true}) }
}

if (process.argv.includes('--baseline')) {
  const before = stamp(); await delay(60000); console.log(JSON.stringify(measure(before)))
} else {
  const result = await orca('worktree','list','--repo','name:docs-harness-demo')
  const workspaces = result.worktrees.filter(w=>w.hostId==='local' && !w.isArchived).map(w=>
    ({id:w.identity?.key ? 'identity:'+w.identity.key : w.id,
      projectId:w.repoId,path:w.path,name:w.displayName,hostId:w.hostId}))
  assert.ok(workspaces.length)
  const desktop = process.argv.includes('--desktop')
  const measurement = await (desktop ? runDesktop(workspaces):runIsolated(workspaces))
  console.log(JSON.stringify({mode:desktop?'live Orca worker':'isolated production collector',
    node:process.version,projectId:workspaces[0].projectId,workspaceIds:workspaces.map(w=>w.id),...measurement},null,2))
}
