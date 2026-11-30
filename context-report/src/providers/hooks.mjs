import { join } from 'node:path';
import { mkdir, readFile, rename, unlink, open, realpath, stat } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';

const about = 'Claude Code сообщает об исполнении /clear. Сохраняются ID сессии, время и позиция журнала текущего проекта.';
const quote = v => "'" + v.replaceAll("'", "'\\''") + "'";
const missing = e => e.code === 'ENOENT';
async function readSettings(file) {
  try { return { text: await readFile(file,'utf8'), mode: (await stat(file)).mode & 0o777 }; }
  catch (e) { if (missing(e)) return { text:null, mode:0o600 }; throw e; }
}
async function atomic(file, data, mode = 0o600) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = await open(temp,'wx',mode);
  try { await fd.writeFile(data); await fd.close(); await rename(temp,file); }
  finally { await fd.close().catch(()=>{}); await unlink(temp).catch(()=>{}); }
}

export function hooks(claudeHome, dataDir) {
  const dir = join(dataDir,'hooks');
  const settings = join(claudeHome,'settings.json');
  const script = join(dir,'observe-clear.cjs');
  const windows = process.platform === 'win32';
  const wrapper = join(dir,windows ? 'observe-clear.cmd' : 'observe-clear.sh');
  const command = windows ? 'cmd.exe /d /c call "' + wrapper + '" 2>nul || exit /b 0' : 'sh ' + quote(wrapper) + ' 2>/dev/null || :';
  // Recognize the first release's exact direct invocation even after the
  // temporary AppImage mount containing its old interpreter disappears.
  const oldSuffix = ' ' + quote(script);
  const own = h => h?.type === 'command' && (h.command === command ||
    (typeof h.command === 'string' && h.command.endsWith(oldSuffix) &&
      /^(?:ELECTRON_RUN_AS_NODE=1 )?'[^\n]+(?:node|orca-ide|electron)(?:\.exe)?'$/.test(h.command.slice(0,-oldSuffix.length))));
  const sidecar = id => join(dir,createHash('sha256').update(id).digest('hex') + '.jsonl');
  let active = [];
  async function writeScope() {
    await mkdir(dir,{recursive:true,mode:0o700});
    await atomic(join(dir,'scope.json'), JSON.stringify({pid:process.pid,workspaces:active}));
  }
  async function refreshObserver() {
    const env = process.versions.electron ? 'ELECTRON_RUN_AS_NODE=1 ' : '';
    const body = windows
      ? '@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\nif exist "' + process.execPath + '" ("' + process.execPath + '" "' + script + '") else (node "' + script + '")\r\nexit /b 0\r\n'
      : '#!/bin/sh\nif [ -x ' + quote(process.execPath) + ' ]; then\n  ' + env + quote(process.execPath) + ' ' + quote(script) +
        ' 2>/dev/null\nelif command -v node >/dev/null 2>&1; then\n  node ' + quote(script) + ' 2>/dev/null\nfi\nexit 0\n';
    for (const [target,content] of [[script,await readFile(new URL('./observe-clear.cjs',import.meta.url),'utf8')],[wrapper,body]]) {
      if (await readFile(target,'utf8').catch(()=>null) !== content) await atomic(target,content);
    }
  }
  async function hookState(provider) {
    const supported = provider === 'claude';
    if (!supported) return {supported,enabled:false,description:'Для этого агента нет зарегистрированного дополнительного наблюдателя.'};
    try {
      const { text } = await readSettings(settings);
      const conf = JSON.parse(text || '{}');
      const groups = conf?.hooks?.SessionStart ?? [];
      if (!Array.isArray(groups)) throw Error();
      return {supported,enabled:groups.some(g => g?.matcher === 'clear' && Array.isArray(g.hooks) && g.hooks.some(own)),description:about};
    } catch {
      return {supported,enabled:false,description:'Настройки наблюдателей Claude Code недоступны. Анализ журнала работает независимо.'};
    }
  }
  let editing = Promise.resolve();
  async function update(provider, enabled) {
    if (provider !== 'claude') return hookState(provider);
    await mkdir(claudeHome,{recursive:true,mode:0o700});
    if (enabled) {
      await writeScope();
      await refreshObserver();
    }
    const original = await readSettings(settings);
    let conf;
    try { conf = JSON.parse(original.text || '{}'); }
    catch { throw new Error('Не удалось прочитать JSON настроек Claude Code.'); }
    if (conf === null || typeof conf !== 'object' || Array.isArray(conf)) throw new Error('Настройки Claude Code имеют неизвестный формат.');
    const groups = conf.hooks?.SessionStart ?? [];
    if (!Array.isArray(groups)) throw new Error('Настройки наблюдателей Claude Code имеют неизвестный формат.');
    const registrations=groups.filter(g=>g?.matcher==='clear').flatMap(g=>g.hooks?.filter(own) || []);
    if (enabled ? registrations.length !== 1 || registrations[0].command !== command : registrations.length > 0) {
      conf.hooks ||= {};
      conf.hooks.SessionStart = groups.flatMap(g => {
        if (g?.matcher !== 'clear' || !g.hooks?.some(own)) return [g];
        const others = g.hooks.filter(h => !own(h));
        return others.length ? [{...g,hooks:others}] : [];
      });
      if (enabled) conf.hooks.SessionStart.push({matcher:'clear',hooks:[{type:'command',command,timeout:2}]});
      if (!conf.hooks.SessionStart.length) delete conf.hooks.SessionStart;
      if (!Object.keys(conf.hooks).length) delete conf.hooks;
      if ((await readSettings(settings)).text !== original.text) throw new Error('Настройки Claude Code изменились во время записи. Повторите действие.');
      await atomic(settings,JSON.stringify(conf,null,2) + '\n',original.mode);
    }
    if (!enabled) await unlink(join(dir,'scope.json')).catch(()=>{});
    return hookState(provider);
  }
  function setHook(provider,enabled) {
    const pending = editing.then(()=>update(provider,enabled === true));
    editing = pending.catch(()=>{});
    return pending;
  }
  return {dir,sidecar,hookState,setHook,
    async setActiveWorkspaces(ws) {
      active = (await Promise.all(ws.filter(w=>w.path).map(w=>realpath(w.path).catch(()=>null)))).filter(Boolean);
      // A disabled integration creates no extra worker lease or per-project file.
      if ((await hookState('claude')).enabled) await setHook('claude',true).catch(()=>{});
    },
  };
}
