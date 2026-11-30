// Large projections cross the Orca bridge in bounded replies. A transfer is
// scoped to its project and frame and holds one consistent report revision.
export async function requestReport(plugin,name,args) {
  const result=await plugin.request('report.'+name,args)
  if(result?.encoding!=='orca-report/gzip-v1') return result
  const bytes=text=>Uint8Array.from(atob(text),c=>c.charCodeAt(0))
  const buffers=[bytes(result.head)]
  for(let i=1;i<result.count;i++) {
    buffers.push(bytes(await plugin.request('report.chunk',{projectId:result.projectId,key:result.key,number:i})))
  }
  const json=new Blob(buffers).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Response(json).json()
}
