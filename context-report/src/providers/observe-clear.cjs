// Passive Claude Code SessionStart hook. Never prints, blocks a command or
// retains transcripts. Claude runs this only for a completed clear.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
(async () => {
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > 65536) return;
    chunks.push(chunk);
  }
  const e = JSON.parse(Buffer.concat(chunks).toString());
  if (e.hook_event_name !== 'SessionStart' || e.source !== 'clear' || !/^[\w-]{1,160}$/.test(e.session_id)) return;
  const scope = JSON.parse(fs.readFileSync(path.join(__dirname,'scope.json'),'utf8'));
  if (!Number.isSafeInteger(scope.pid) || scope.pid <= 0) return;
  process.kill(scope.pid,0);
  if (!scope.workspaces.includes(fs.realpathSync(e.cwd))) return;
  const stat = fs.statSync(e.transcript_path);
  if (!stat.isFile() || stat.size === 0) return;
  const id = crypto.createHash('sha256').update(e.session_id).digest('hex');
  const out = path.join(__dirname,id + '.jsonl');
  const line = { event:'clear', dev:String(stat.dev), ino:String(stat.ino), offset:stat.size, at:Date.now() };
  fs.appendFileSync(out,JSON.stringify(line) + '\n',{mode:0o600});
})().catch(()=>{});
