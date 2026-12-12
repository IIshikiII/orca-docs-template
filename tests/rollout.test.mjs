import assert from 'node:assert/strict'
import test from 'node:test'
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {launch, readReport} from '../plugin/rollout.mjs'

const source = {path: '/harness', head: '12345678'}
const target = {path: "/project with 'quotes' and $symbols", head: 'abc', branch: 'main', status: 'stamp'}
const load = async () => ({source, projects: [target], tool: '/harness/orca-update', root: '/harness'})
const request = {sourcePath: source.path, sourceHead: source.head, targets: [target]}

test('rollout.list resolves the installed launcher and inspects a registered project', t => {
  const fixture = mkdtempSync(join(tmpdir(), 'orca-catalog-'))
  t.after(() => rmSync(fixture, {recursive: true, force: true}))
  const root = dirname(fileURLToPath(new URL('../orca-new', import.meta.url)))
  const bin = join(fixture, '.local/bin')
  mkdirSync(bin, {recursive: true})
  symlinkSync(join(root, 'orca-new'), join(bin, 'orca-new'))
  writeFileSync(join(bin, 'orca-ide'), '#!/bin/sh\ntest -z "${ELECTRON_RUN_AS_NODE+x}" || exit 1\ncat "$0.json"\n', {mode: 0o755})

  const project = join(fixture, 'project')
  execFileSync('git', ['init', '-qb', 'main', project])
  writeFileSync(join(project, '.orca-harness-version'), execFileSync('git', ['-C', root, 'rev-parse', 'HEAD:template']))
  execFileSync('git', ['-C', project, 'add', '.orca-harness-version'])
  execFileSync('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'Fixture'])
  writeFileSync(join(bin, 'orca-ide.json'), JSON.stringify({ok: true, result: {
    repos: [{kind: 'git', path: project, displayName: 'Fixture'}]
  }}))

  const handler = `
    const {registerRollout} = await import(process.argv[1])
    const handlers = new Map()
    registerRollout({panels: {handle: (name, fn) => handlers.set(name, fn)}})
    console.log(JSON.stringify(await handlers.get('rollout.list')({sourcePath: ''})))
  `
  const url = new URL('../plugin/rollout.mjs', import.meta.url)
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', handler, url.href],
    {env: {...process.env, HOME: fixture, ELECTRON_RUN_AS_NODE: "1"}}))
  assert.equal(result.source.path, root)
  assert.equal(result.projects.length, 1)
  assert.deepEqual(result.projects[0], {path: project, name: 'Fixture', branch: 'main', status: 'current',
    head: execFileSync('git', ['-C', project, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(), files: [], reason: ''})
})

test('terminal receives literal paths and the selected source and target revisions', async () => {
  let command
  await launch(request, load, async args => { command = args[args.indexOf('--command') + 1] })
  const words = execFileSync('sh', ['-c', 'set -- ' + command + '; printf "%s\\0" "$@"']).toString().split('\0').slice(0, -1)
  assert.deepEqual(words.slice(0, 5), ['/harness/orca-update', '--source-ref', source.head, '--expect',
    JSON.stringify({[target.path]: ['main', 'abc']})])
  assert.equal(words[5], '--report')
  assert.match(words[6], /\.cache\/orca-docs\/updates\/[0-9a-f-]{36}\.json$/)
  assert.deepEqual(words.slice(7), ['--', target.path])
})
test('refuses stale revisions or unlisted targets before opening a terminal', async () => {
  for (const input of [{...request, sourceHead: 'old'}, {...request, targets: [{...target, head: 'old'}]},
    {...request, targets: [{...target, path: '/outside'}]}]) {
    await assert.rejects(launch(input, load, () => assert.fail('unexpected launch')), /Обнови список/)
  }
})
test('reads only its own progress reports', async () => {
  for (const path of ['/etc/passwd', 'report.json', undefined]) {
    await assert.rejects(readReport(path), /Неизвестный отчёт/)
  }
  const missing = join(homedir(), '.cache', 'orca-docs', 'updates', 'absent.json')
  assert.deepEqual(await readReport(missing), {state: 'starting', message: '', projects: []})
})
