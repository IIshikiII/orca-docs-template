import {randomUUID} from 'node:crypto'
import {promisify} from 'node:util'
import {gzip} from 'node:zlib'

const compress=promisify(gzip)
const block=384*1024
export function reportTransport() {
  const snapshots=new Map()
  function remove(key) {
    clearTimeout(snapshots.get(key)?.timer)
    snapshots.delete(key)
  }
  function part(key,project,caller,number) {
    const stored=snapshots.get(key)
    if(!stored || stored.project!==project || stored.caller!==caller || !Number.isSafeInteger(number) || number<1 || number>=stored.count)
      throw Object.assign(new Error('Снимок отчёта устарел. Обновите отчёт.'),{code:'conflict'})
    return stored.bytes.subarray(number*block,(number+1)*block).toString('base64')
  }
  return {
    async encode(view,caller) {
      const text=JSON.stringify(view)
      if(Buffer.byteLength(text)<800*1024) return view
      // Large histories can exceed Orca's 1 MiB reply limit. Compress once off
      // the worker thread and serve identical bounded chunks to the same frame.
      const bytes=await compress(text,{level:1})
      const count=Math.ceil(bytes.length/block), key=randomUUID(),project=view.project.id
      if(count>1) {
        while(snapshots.size>=4) remove(snapshots.keys().next().value)
        const timer=setTimeout(()=>remove(key),60_000)
        timer.unref()
        snapshots.set(key,{bytes,project,caller,count,timer})
      }
      return {encoding:'orca-report/gzip-v1',projectId:project,key,count,head:bytes.subarray(0,block).toString('base64')}
    },
    part,
    clear() { for(const key of snapshots.keys()) remove(key) }
  }
}
