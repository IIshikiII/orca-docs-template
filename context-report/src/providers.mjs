import { homedir } from 'node:os';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join, resolve, dirname, basename, isAbsolute, relative, sep } from 'node:path';
import { hooks } from './providers/hooks.mjs';
import { jsonReader, peek, readJsonBody } from './providers/jsonl.mjs';
import { codexRows, sqlSessions, readSqlBatch, readSqlBody } from './providers/sql.mjs';
import { launchIdentity, nativeKey, providerFamily } from './provider-identity.mjs';
import { discoverKimi } from './kimi.mjs';

const canonical = async path => {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  return realpath(path).catch(()=>resolve(path));
};
const entries = async path => readdir(path,{withFileTypes:true}).catch(()=>[]);
const inside = (root,path) => {const rel=relative(root,path);return !!rel && !rel.startsWith('..'+sep) && rel!=='..' && !isAbsolute(rel);};
const validId = id => typeof id==='string' && id.length>0 && id.length<=256 && !/[\u0000-\u001f]/.test(id);
const maxCache = (map,k,v,cap) => {if (!map.has(k) && map.size>=cap) map.delete(map.keys().next().value); map.set(k,v);};

const detail = {
  codex: ['По вызовам, включая кеш и reasoning','Rollout JSONL','Записанные очистки и уплотнения','Явная связь создания','Сохранённый ввод восстанавливается по журналу. Шифрованный reasoning скрыт.'],
  claude: ['По API-запросам, включая чтение и запись кеша','JSONL Claude Code','Очищение, уплотнение и дополнительный SessionStart','Локальные поджурналы Task','Снимок зависит от наличия записей api-request.'],
  pi: ['Счётчики вызовов','JSONL Pi','Уплотнения','По данным Orca','События /clear без записи границы не видны.'],
  omp: ['Счётчики вызовов','JSONL Oh My Pi','Уплотнения','По данным Orca','Поддерживается формат JSONL Pi.'],
  copilot: ['Счётчики при наличии идентификатора вызова','events.jsonl','Сообщения о завершении уплотнения','По данным Orca','Детализация зависит от версии формата событий.'],
  opencode:['Счётчики сообщений модели','SQLite OpenCode','По данным Orca','Родительская сессия','Декодер покрывает текст, инструменты и известные поля счётчиков.'],
  kilo:['Счётчики сообщений модели','SQLite Kilo','По данным Orca','Родительская сессия','Декодер покрывает текст, инструменты и известные поля счётчиков.'],
  kimi:['Счётчики завершённых шагов','wire.jsonl Kimi Code','Ручное и автоматическое сжатие, очистки по данным Orca','Журналы отдельных агентов','Файл инструмента известен при наличии структурированного пути.'],
};
export function capabilities(provider) {
  const values=detail[providerFamily(provider)];
  const fallback=['Итог сессии, если доступен','Метаданные Orca','По данным Orca','По данным Orca','Отдельный декодер журнала этого агента не реализован.'];
  const [usage,journal,boundaries,parent,gaps]=values || fallback;
  return {discovery:'Orca и локальные источники',identity:'ID сессии или точный рабочий каталог',usage,journal,boundaries,parent,
    hooks:providerFamily(provider)==='claude'?'SessionStart /clear по выбору пользователя':'Только события инструментов Orca при наличии',gaps};
}

export function createProviders({home=homedir(),env=process.env,dataDir=join(home,'.local','share','orca-context-report')}={}) {
  const configured=(key,fallback)=>typeof env[key]==='string' && isAbsolute(env[key])?env[key]:fallback;
  const codexHome=configured('CODEX_HOME',join(home,'.codex'));
  const claudeHome=configured('CLAUDE_CONFIG_DIR',join(home,'.claude'));
  const dataHome=configured('XDG_DATA_HOME',join(home,'.local','share'));
  const integration=hooks(claudeHome,dataDir);
  const readJsonBatch=jsonReader(integration);
  const catalogs=new Map(), identities=new Map(), coldScan=new Map();
  const directories = async path => {
    const info = await stat(path).catch(()=>null);
    if (!info?.isDirectory()) return [];
    let cell=catalogs.get(path);
    if (!cell || cell.mtime!==info.mtimeMs) {
      cell={mtime:info.mtimeMs,files:await entries(path)};maxCache(catalogs,path,cell,2048);
    }
    return cell.files;
  };
  async function header(path,provider) {
    const s=await stat(path).catch(()=>null);
    if (!s?.isFile()) return null;
    let cached=identities.get(path);
    if (!cached || cached.ino!==s.ino || (!cached.id && cached.size!==s.size) || cached.size>s.size) {
      cached={ino:s.ino,size:s.size,id:await peek(path,provider).catch(()=>null)};
      maxCache(identities,path,cached,4096);
    }
    return cached.id;
  }
  const roots=(provider,base,sessions)=>[...new Set([base,...sessions.filter(s=>providerFamily(s.provider)===provider && s.accountHome && isAbsolute(s.accountHome)).map(s=>s.accountHome)])];
  const projectDirs = (workspaces,homePath) => workspaces.map(w=>w.path && join(homePath,'projects',w.path.replace(/[^a-zA-Z0-9-]/g,'-'))).filter(Boolean);
  const piCandidates = (provider,cwd) => {
    if (!cwd) return [];
    const names = ['--'+cwd.split(sep).filter(Boolean).join('-')+'--'];
    if (provider === 'omp') {
      const fromHome = relative(home,cwd);
      if (!fromHome.startsWith('..') && !isAbsolute(fromHome)) names.push('-'+fromHome.split(sep).join('-'));
      names.push(cwd.split(sep).join('-'));
    }
    return names;
  };
  async function* discover({workspaces=[],sessions=[],signal}={}) {
    const cwdIds=new Map(), scopedSessions=new Map(), accepted=new Set();
    for (const w of workspaces) {
      const cwd=await canonical(w.path);
      if (cwd && w.id) { const list=cwdIds.get(cwd) || []; list.push(w.id);cwdIds.set(cwd,list); }
    }
    for (const s of sessions) {
      const id=s.nativeId || s.id;
      if (!validId(id) || !workspaces.some(w=>w.id===s.workspaceId)) continue;
      const key=nativeKey(s.provider,id);
      if (!scopedSessions.has(key)) scopedSessions.set(key,new Map());
      const owners=scopedSessions.get(key);
      owners.set(s.workspaceId,launchIdentity(owners.get(s.workspaceId),s));
    }
    async function bind(provider,path,id,cwd,opts={}) {
      if (!validId(id) || signal?.aborted) return null;
      const canon=await canonical(cwd), owners=canon && cwdIds.get(canon);
      const hints=scopedSessions.get(nativeKey(provider,id));
      const matching=hints && [...hints.keys()].filter(w=>!owners || owners.includes(w));
      if (hints && matching.length!==1 || !hints && owners?.length!==1) return null;
      const workspaceId=matching?.[0] || owners[0];
      const identity=hints?.get(workspaceId);
      const key=provider+'|'+id+'|'+path;
      if (accepted.has(key)) return null;
      accepted.add(key);
      return {key,path,nativeId:id,provider:identity?.provider || provider,workspaceId,cwd:canon || workspaces.find(w=>w.id===workspaceId)?.path,...opts};
    }
    async function* file(path,provider,opts={}) {
      if (signal?.aborted) return;
      const h=await header(path,provider);
      if (!h) return;
      const nativeId=opts.parentNativeId ? basename(path,'.jsonl') : h.nativeId;
      if (opts.parentNativeId && h.nativeId!==opts.parentNativeId) return;
      const s=await bind(provider,path,nativeId,h.cwd,opts);
      if (s) yield s;
    }
    // A launch can disambiguate an archived rollout even when no paths change.
    const codexSessions=sessions.filter(s=>s.provider==='codex');
    const scopeKey=JSON.stringify([
      [...cwdIds].map(([cwd,ids])=>[cwd,ids.slice().sort()]).sort(),
      codexSessions.map(s=>[s.nativeId || s.id,s.workspaceId]).sort(),
    ]);
    for (const root of roots('codex',codexHome,sessions)) {
      if (signal?.aborted) return;
      const sessionRoot=join(root,'sessions'), archive=join(root,'archived_sessions');
      const indexes=(await directories(root)).filter(d=>d.isFile() && /^state_\d+\.sqlite$/.test(d.name)).sort((a,b)=>b.name.localeCompare(a.name,undefined,{numeric:true}));
      const actualPaths=new Set();
      if (indexes.length) {
        for (const r of codexRows(join(root,indexes[0].name),cwdIds.keys(),codexSessions.map(s=>s.nativeId || s.id))) {
          if (signal?.aborted) return;
          if (typeof r.rollout_path!=='string' || (!inside(sessionRoot,r.rollout_path) && !inside(archive,r.rollout_path))) continue;
          const s=await bind('codex',r.rollout_path,r.id,r.cwd);
          actualPaths.add(r.rollout_path);
          if (s) yield s;
        }
      }
      const last=coldScan.get(root);
      const cold=last?.scopeKey!==scopeKey || Date.now()-last.at>300_000;
      const date=new Date(), today=join(sessionRoot,String(date.getFullYear()),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0'));
      const folders=[today];
      if (cold) {
        for (const y of await directories(sessionRoot)) if (y.isDirectory() && /^\d{4}$/.test(y.name)) {
          const year=join(sessionRoot,y.name);
          for (const m of await directories(year)) if (m.isDirectory() && /^\d{2}$/.test(m.name)) {
            const month=join(year,m.name);
            for (const d of await directories(month)) if (d.isDirectory() && /^\d{2}$/.test(d.name)) folders.push(join(month,d.name));
          }
        }
        folders.push(archive);
      }
      for (const folder of new Set(folders)) {
        for (const f of await directories(folder)) {
          if (signal?.aborted) return;
          const path=join(folder,f.name);
          if (f.isFile() && /^rollout-.*\.jsonl$/.test(f.name) && !actualPaths.has(path)) yield* file(path,'codex');
        }
      }
      if (cold) maxCache(coldScan,root,{scopeKey,at:Date.now()},64);
    }
    for (const root of roots('claude',claudeHome,sessions)) {
      for (const folder of projectDirs(workspaces,root)) {
        for (const f of await directories(folder)) {
          if (signal?.aborted) return;
          const path=join(folder,f.name);
          if (f.isFile() && f.name.endsWith('.jsonl')) yield* file(path,'claude');
          if (f.isDirectory()) {
            const children=join(path,'subagents');
            for (const g of await directories(children)) if (g.isFile() && /^agent-.*\.jsonl$/.test(g.name)) yield* file(join(children,g.name),'claude',{parentNativeId:f.name});
          }
        }
      }
    }
    const piRoots=[['pi',configured('PI_CODING_AGENT_DIR',join(home,'.pi','agent'))],['omp',configured('OMP_CONFIG_DIR',join(home,'.omp','agent'))]];
    for (const [provider,defaultRoot] of piRoots) {
      for (const root of roots(provider,defaultRoot,sessions)) {
        const base=join(root,'sessions');
        for (const folder of await directories(base)) {
          if (signal?.aborted) return;
          if (folder.isFile() && folder.name.endsWith('.jsonl')) {yield* file(join(base,folder.name),provider);continue;}
          if (!folder.isDirectory() || !workspaces.some(w=>piCandidates(provider,w.path).includes(folder.name))) continue;
          for (const f of await directories(join(base,folder.name))) if (f.isFile() && f.name.endsWith('.jsonl')) yield* file(join(base,folder.name,f.name),provider);
        }
      }
    }
    const cops=join(configured('COPILOT_HOME',join(home,'.copilot')),'session-state');
    for (const f of await directories(cops)) if (f.isDirectory() && !f.name.startsWith('.')) {
      if (signal?.aborted) return; yield* file(join(cops,f.name,'events.jsonl'),'copilot');
    }
    for (const [provider,path] of [['opencode',join(dataHome,'opencode','opencode.db')],['kilo',join(dataHome,'kilo','kilo.db')]]) {
      if (signal?.aborted) return;
      for (const row of sqlSessions(path,cwdIds.keys())) {
        const s=await bind(provider,path,row.id,row.directory,{format:'sqlite',watchFile:path+'-wal'});
        if (s) yield s;
      }
    }
    yield* discoverKimi({home,env,workspaces,sessions,signal});
  }
  async function watchPaths({workspaces=[],sessions=[]}={}) {
    const date=new Date();
    const paths=[integration.dir,join(dataHome,'opencode'),join(dataHome,'kilo'),join(home,'.copilot','session-state'),join(home,'.pi','agent','sessions'),join(home,'.omp','agent','sessions')];
    for (const r of roots('codex',codexHome,sessions)) {
      const year=join(r,'sessions',String(date.getFullYear())),month=join(year,String(date.getMonth()+1).padStart(2,'0'));
      // The root directory receives abundant unrelated log writes. Scope
      // discovery watches to the actual state store and today's rollout tree.
      const db=(await directories(r)).filter(d=>/^state_\d+\.sqlite$/.test(d.name)).sort((a,b)=>b.name.localeCompare(a.name,undefined,{numeric:true}))[0];
      if (db) paths.push(join(r,db.name+'-wal'));
      paths.push(month,join(month,String(date.getDate()).padStart(2,'0')),join(r,'sessions'));
    }
    for (const r of roots('claude',claudeHome,sessions)) paths.push(...projectDirs(workspaces,r),join(r,'projects'));
    for (const [provider,base] of [['pi',configured('PI_CODING_AGENT_DIR',join(home,'.pi','agent'))],['omp',configured('OMP_CONFIG_DIR',join(home,'.omp','agent'))]]) {
      for (const r of roots(provider,base,sessions)) for (const w of workspaces) {
        for (const folder of piCandidates(provider,w.path)) paths.push(join(r,'sessions',folder));
      }
    }
    for (const r of roots('kimi',configured('KIMI_CODE_HOME',join(home,'.kimi-code')),sessions)) paths.push(join(r,'projects.json'),join(r,'sessions'));
    return [...new Set(paths)];
  }
  return {discover,watchPaths,capabilities,hookState:integration.hookState,setHook:integration.setHook,setActiveWorkspaces:integration.setActiveWorkspaces,
    readBatch(source,checkpoint,options) {
      const provider=providerFamily(source.provider);
      return source.format==='sqlite'?readSqlBatch(source,checkpoint,options):readJsonBatch({...source,provider},checkpoint,options);
    },
    readBody(loc,page) {return loc?.format==='sql'?readSqlBody(loc,page):readJsonBody(loc,page);},
  };
}
