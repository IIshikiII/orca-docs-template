import assert from 'node:assert/strict'
import test from 'node:test'
import {execFileSync} from 'node:child_process'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {launch, readReport} from '../plugin/rollout.mjs'

const source = {path: '/harness', head: '12345678'}
const target = {path: "/project with 'quotes' and $symbols", head: 'abc', branch: 'main', status: 'stamp'}
const load = async () => ({source, projects: [target], tool: '/harness/orca-update', root: '/harness'})
const request = {sourcePath: source.path, sourceHead: source.head, targets: [target]}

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
