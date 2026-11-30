import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {reportTransport} from '../src/transport.mjs'
import {requestReport} from '../ui/transport.mjs'

test('oversized UTF-8 reports cross multiple bounded bridge replies without mixing frames or projects',async()=>{
  const transport=reportTransport(),view={project:{id:'p'},values:['Отчёт',randomBytes(1000*1024).toString('hex')]}
  try {
    let parts=0
    const plugin={request:async(name,args)=>{
      if(name==='report.read') return transport.encode(view,'caller')
      assert.throws(()=>transport.part(args.key,'another','caller',args.number))
      assert.throws(()=>transport.part(args.key,'p','another',args.number))
      const part=transport.part(args.key,'p','caller',args.number)
      assert.ok(Buffer.byteLength(part)<1024*1024)
      parts++
      return part
    }}
    assert.deepEqual(await requestReport(plugin,'read',{}),view)
    assert.ok(parts>=2)
    assert.deepEqual(await transport.encode({a:1},'x'),{a:1})
  } finally {transport.clear()}
})
