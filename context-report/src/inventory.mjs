import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {basename} from 'node:path'

const execute=promisify(execFile)
const nativeKinds=new Set('claude codebuddy codex qoder qoder-cn qwen-code antigravity opencode opencode2 pi mimo-code droid grok devin omp prime-agent copilot cursor kimi muse zcode dsh jcode kiro hermes'.split(' '))
const terminalKinds='claude-agent-teams amp kilo crush freebuff'.split(' ')
let cached

// The worker host API lists sessions; the local CLI inventories also the
// installed agents which have never opened a session. Query only on demand.
export async function installedProviders(observed, now=Date.now()) {
  if (!cached || cached.until < now) {
    const cli=/^orca(-ide)?(\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : 'orca-ide'
    const env={...process.env}
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ORCA_ENVIRONMENT
    delete env.ORCA_PAIRING_CODE
    const result=execute(cli,['agent','installed','--environment','local','--json'],{env,timeout:3500,maxBuffer:512*1024})
      .then(({stdout})=>{
        const rows=JSON.parse(stdout)?.result?.agents
        return Array.isArray(rows) ? new Set(rows.map(a=>a.id).filter(id=>typeof id==='string' && id.length<180)) : null
      }).catch(()=>null)
    cached={until:now+300_000,result}
  }
  const installed=await cached.result
  const ids=new Set([...(installed ?? [...nativeKinds,...terminalKinds]),...observed])
  return [...ids].sort().map(provider=>({provider,installed:installed ? installed.has(provider) : null,
    surfaces:nativeKinds.has(provider) ? ['Встроенный чат','Терминал'] : ['Терминал']}))
}
