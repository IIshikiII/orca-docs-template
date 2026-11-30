import assert from 'node:assert/strict'
import {test} from 'node:test'
import {existsSync} from 'node:fs'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'

const browser=[process.env.CHROMIUM,'/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .filter(Boolean).find(existsSync)

// Chromium's DevTools pipe keeps this test local, without a debugging port or a browser driver.
async function page(t) {
  const dir=await mkdtemp(join(tmpdir(),'orca-report-view-'))
  const proc=spawn(browser,['--headless','--disable-gpu','--no-sandbox','--disable-background-networking',
    '--remote-debugging-pipe','--user-data-dir='+dir,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']})
  const pending=new Map(), pageErrors=[]
  let seq=0, buffer=Buffer.alloc(0), sessionId
  proc.stdio[4].on('data',chunk=>{
    buffer=Buffer.concat([buffer,chunk])
    let stop
    while((stop=buffer.indexOf(0))!==-1) {
      const msg=JSON.parse(buffer.subarray(0,stop).toString());buffer=buffer.subarray(stop+1)
      if(msg.method==='Runtime.exceptionThrown') pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text)
      if(!pending.has(msg.id))continue
      const {resolve,reject}=pending.get(msg.id); pending.delete(msg.id)
      if(msg.error) reject(new Error(msg.error.message));else resolve(msg.result)
    }
  })
  const send=(method,params={},session=sessionId)=>new Promise((resolve,reject)=>{
    const id=++seq;pending.set(id,{resolve,reject})
    proc.stdio[3].write(JSON.stringify({id,method,params,sessionId:session})+'\0')
  })
  t.after(async()=>{
    if(proc.exitCode==null && proc.signalCode==null){const done=once(proc,'exit');proc.kill('SIGTERM');await done}
    await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100})
  })
  const {targetId}=await send('Target.createTarget',{url:'about:blank'})
  sessionId=(await send('Target.attachToTarget',{targetId,flatten:true})).sessionId
  await send('Runtime.enable')
  await send('Page.enable')
  const evaluate=async expression=>{
    const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true})
    assert.equal(result.exceptionDetails,undefined,result.exceptionDetails?.exception?.description)
    return result.result.value
  }
  const until=async expression=>{
    const deadline=Date.now()+5000
    while(!await evaluate(expression)) {
      if(Date.now()>deadline) assert.fail('Timed out: '+expression+'\n'+(await evaluate('document.body?.innerText')))
      await new Promise(r=>setTimeout(r,20))
    }
  }
  return {send,evaluate,until,pageErrors}
}

function bridge() {
  const totals={total:2300,subagents:350,input:1660,cached:300,output:340,unallocated:0}
  const session={id:'s',nativeId:'test',ordinal:1,provider:'codex',workspaceName:'demo-main',startedAt:1750000000000,
    totals,available:true,stages:[{id:'a',ordinal:1,kind:'initial',totals}],children:[],
    turns:[{id:'u',ordinal:1,totals,at:1750000000020,stageIds:['a']}]}
  const one={id:'c1',ordinal:1,at:1750000000030,stageId:'a',totals,input:1100,cached:200,output:100,reasoning:40,
    composition:{scale:1100,mode:'reconstructed',counts:{instructions:20,user:10,unattributed:1070},unattributed:1070,knownSize:30}}
  const two={...one,id:'c2',ordinal:2,input:500}
  const items=[{id:'file',origin:'instructions',size:20,basis:'coarse',method:'utf8/4 v1',ref:'JSONL · 3',source:'AGENTS.md',hasLocator:true,delta:20},
    {id:'msg',origin:'user',size:10,basis:'measured',ref:'JSONL · 4',hasLocator:true,delta:0}]
  const events={}, calls=[]
  window.demo={events,calls,session,sourceExists:true}
  const state=()=>({project:{id:'project',name:'docs-harness-demo'},currentSessionId:'s',sessions:[session],totals,selectedSession:session,
    selectedTurn:{...session.turns[0],calls:[one,two]},diagnostics:{indexing:false},undated:{},pagination:{sessions:{offset:0,total:1,more:false},items:{offset:0,total:2,more:false}}})
  window.orca={
    on:()=>({dispose(){}}),
    document:{onDidChange(fn){queueMicrotask(()=>fn({content:{kind:'text',text:JSON.stringify({version:1,projectId:'project'})}}));return {dispose(){}}}},
    plugin:{on(name,fn){events[name]=fn;return {dispose(){}}},async request(name,args) {
      calls.push({name,args})
      if(name==='report.body') return window.demo.sourceExists?
        {available:true,text:args.offset?'PAGE 2':'<script>private source</script>',nextOffset:args.offset?null:20}:
        {available:false,text:'',nextOffset:null}
      if(name==='report.settings') return {providers:[{provider:'codex',surfaces:['Терминал'],usage:'call',observed:true,
        modes:[{mode:'terminal',sessions:2,withJournal:1,calls:5,metered:3}],hookSupported:true,hookEnabled:false}],diagnostics:{}}
      if(name==='report.read' && window.demo.empty) return {...state(),sessions:[],currentSessionId:null,selectedSession:null,selectedTurn:null,selectedCall:null,totals:{total:null,subagents:null}}
      if(name==='report.read') return {...state(),selectedCall:{...(args.callId==='c2'?two:one),items}}
      if(name==='report.open') return {opened:true}
      return {}
    }}
  }
}

test('both frames render, open a real detail path, page source text and retain focus on live updates', {skip:!browser,timeout:20000},async t=>{
  const names=new Set(['summary.html','report.html','report.css','frame.mjs','model.mjs','dom.mjs','chart.mjs','views.mjs','transport.mjs'])
  const server=createServer(async(req,res)=>{
    const name=req.url?.slice(1)
    if(!names.has(name)){res.writeHead(404).end();return}
    res.setHeader('Content-Type',name.endsWith('html')?'text/html; charset=utf-8':name.endsWith('css')?'text/css':'text/javascript')
    res.end(await readFile(new URL('../ui/'+name,import.meta.url)))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const origin='http://127.0.0.1:'+server.address().port
  const {send,evaluate,until,pageErrors}=await page(t)
  await send('Page.addScriptToEvaluateOnNewDocument',{source:'('+bridge.toString()+')()'})
  const click=key=>evaluate('document.querySelector(\'[data-key="'+key+'"]\').click()')
  const text=content=>'document.body.innerText.includes('+JSON.stringify(content)+')'
  const sized=async width=>send('Emulation.setDeviceMetricsOverride',{width,height:700,deviceScaleFactor:1,mobile:false})
  await sized(340)
  await send('Page.navigate',{url:origin+'/summary.html'})
  await until(text('Открыть отчёт'))
  assert.ok(await evaluate(text('Из них субагенты')))
  await click('open-report')
  await until('demo.calls.some(c=>c.name==="report.open" && c.args.sessionId==="s" && c.args.projectId==="project")')
  assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'))
  await sized(1100)
  await send('Page.navigate',{url:origin+'/report.html'})
  await until(text('Расход по запросам'))
  assert.ok(await evaluate('document.querySelector(".chart-side").getBoundingClientRect().right<=document.querySelector(".detail-side").getBoundingClientRect().left+1'))
  assert.ok(await evaluate('document.querySelector(".map-step canvas").width>0'))
  await click('period')
  await evaluate(`for(const [key,value] of [['fromDay','2022-02-03'],['toDay','2022-02-04']]) {const input=document.querySelector('[data-key="'+key+'"]');input.value=value;input.dispatchEvent(new Event('input'))}`)
  assert.equal(await evaluate('demo.calls.some(c=>c.args.from)'),false)
  await click('apply-dates')
  await until(text('03.02.2022 – 04.02.2022'))
  await click('period')
  await click('session-day')
  await until('demo.calls.some(c=>c.name==="report.read" && typeof c.args.from==="number" && c.args.to>c.args.from)')
  await until(text('Расход по запросам'))
  await click('turn-all-u')
  await until(text('Вызов 1 · состав'))
  assert.equal(await evaluate('demo.calls.filter(c=>c.name==="report.body").length'),0)
  await click('next-call')
  await until(text('Вызов 2 · состав'))
  await click('item-file')
  await until(text('<script>private source</script>'))
  assert.equal(await evaluate('document.querySelector(".body-box script")'),null)
  await click('more-body-file')
  await until(text('PAGE 2'))
  await click('previous-body-file')
  await until(text('<script>private source</script>'))
  await evaluate('document.querySelector(\'[data-key="item-file"]\').focus();demo.sourceExists=false;demo.events["report.changed"]({projectId:"project",revision:4})')
  await until(text('Исходный текст недоступен'))
  assert.equal(await evaluate('document.activeElement.dataset.key'),'item-file')
  assert.ok(await evaluate(text('Вызов 2 · состав')))
  assert.equal(await evaluate(text('<script>private source</script>')),false)
  await sized(760)
  assert.ok(await evaluate('document.querySelector(".grid-scroll").getBoundingClientRect().bottom<=document.querySelector(".detail-side").getBoundingClientRect().top+1 && document.querySelector(".stage-list").getBoundingClientRect().top>=document.querySelector(".detail-side").getBoundingClientRect().bottom-1'))
  assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'))
  await click('sources')
  await until(text('Источники и сбор'))
  await until('!!document.querySelector(\'[data-key="provider-codex"]\')')
  await evaluate('document.querySelector(\'[data-key="provider-codex"] summary\').click()')
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".coverage-table tbody tr>*")].map(cell=>cell.innerText)'),
    ['Терминал','2','1','5','3'])
  await click('usage-view')
  await until(text('Расход по запросам'))
  await evaluate('demo.empty=true;demo.events["report.changed"]({projectId:"project",revision:5})')
  await until(text('За этот период нет сессий'))
  assert.equal(await evaluate('document.querySelectorAll(".metrics .unit-label").length'),0)
  assert.deepEqual(pageErrors,[])
})
