import {test} from 'node:test'
import assert from 'node:assert/strict'
import {amount,basisName,cellSlices,chartLayout,dateBounds,decodeLauncher,sessionLabel,sortItems,usageLabels} from '../ui/model.mjs'

test('one scale covers the whole map; adjacent tiny sources share cells', () => {
  const steps=[{values:{input:1,cached:1,output:1,unallocated:997}}, {values:{input:10}}]
  const map=chartLayout(steps,usageLabels,80)
  assert.equal(map.unit,20)
  assert.deepEqual(map.present,['input','cached','output','unallocated'])
  assert.equal(map.rows,18)
  assert.equal(map.lanes,4)
  const first=cellSlices(map.steps[0].entries,map.unit,0)
  assert.deepEqual(first.map(s=>s.size),[.05,.05,.05,.85])
  assert.equal(cellSlices(map.steps[1].entries,map.unit,0)[0].size,.5)
  assert.deepEqual(cellSlices(map.steps[1].entries,map.unit,1),[])
  for(const column of map.steps) {
    let tokens=0
    for(let c=0;c<map.rows*map.lanes;c++) tokens+=cellSlices(column.entries,map.unit,c).reduce((sum,s)=>sum+s.size*map.unit,0)
    assert.equal(tokens,column.sum)
  }
})

test('dense charts retain one bounded column per step and ignore absent sources', () => {
  const map=chartLayout(Array.from({length:1200},()=>({values:{input:1234567,cached:null,output:0}})),usageLabels)
  assert.equal(map.lanes,1)
  assert.equal(map.steps.length,1200)
  assert.ok(Math.ceil(map.steps[0].sum/map.unit)<=map.rows)
  assert.deepEqual(map.present,['input'])
})

test('period bounds use local midnights, with an inclusive end date in the control', () => {
  assert.deepEqual(dateBounds('',''),{})
  assert.deepEqual(dateBounds('2026-11-29','2026-11-30'),{from:new Date(2026,10,29).getTime(),to:new Date(2026,11,1).getTime()})
  assert.deepEqual(dateBounds('','2026-03-08'),{to:new Date(2026,2,9).getTime()})
  assert.throws(()=>dateBounds('2026-02-30',''))
  assert.throws(()=>dateBounds('2026-12-01','2026-11-30'))
})

test('missing, known zero, provenance and explicit clear remain distinguishable', () => {
  assert.equal(amount({total:0}),'0')
  assert.equal(amount({total:null}),'Нет данных')
  assert.equal(amount({total:null},'ток.'),'Нет данных')
  assert.equal(amount({total:0},'ток.'),'0 ток.')
  assert.equal(amount({total:3,estimated:true}),'≈ 3')
  assert.equal(basisName('coarse'),'≈ грубая оценка')
  assert.doesNotMatch(sessionLabel({provider:'codex',ordinal:1}),/clear/)
  assert.match(sessionLabel({provider:'codex',ordinal:2}),/clear/)
})

test('composition sorts by size, then source order; unknown follows observed zero', () => {
  assert.deepEqual(sortItems([{id:1,size:null},{id:2,size:20,order:6},{id:3,size:0},{id:4,size:20,order:4}]).map(i=>i.id),[4,2,3,1])
})

test('editor reads only a versioned, project-bound text launcher', () => {
  assert.equal(decodeLauncher({kind:'text',text:'{"version":1,"projectId":"demo"}'}),'demo')
  for(const doc of [{kind:'bytes'},{kind:'text',text:'{}'},{kind:'text',text:'oops'},{kind:'text',text:'{"version":2,"projectId":""}'}]) assert.throws(()=>decodeLauncher(doc))
})
