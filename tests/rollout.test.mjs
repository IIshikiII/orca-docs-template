import assert from 'node:assert/strict'
import test from 'node:test'
import {execFileSync} from 'node:child_process'
import {launch} from '../plugin/rollout.mjs'

const source = {path: '/harness', head: '12345678'}
const target = {path: "/project with 'quotes' and $symbols", head: 'abc', branch: 'main', status: 'stamp'}
const load = async () => ({source, projects: [target], tool: '/harness/orca-update', root: '/harness'})
const request = {sourcePath: source.path, sourceHead: source.head, targets: [target]}

test('terminal receives literal paths and the selected source and target revisions', async () => {
  let command
  await launch(request, load, async args => { command = args[args.indexOf('--command') + 1] })
  const words = execFileSync('sh', ['-c', 'set -- ' + command + '; printf "%s\\0" "$@"']).toString().split('\0').slice(0, -1)
  assert.deepEqual(words, ['/harness/orca-update', '--source-ref', source.head, '--expect',
    JSON.stringify({[target.path]: ['main', 'abc']}), '--', target.path])
})
test('refuses stale revisions or unlisted targets before opening a terminal', async () => {
  for (const input of [{...request, sourceHead: 'old'}, {...request, targets: [{...target, head: 'old'}]},
    {...request, targets: [{...target, path: '/outside'}]}]) {
    await assert.rejects(launch(input, load, () => assert.fail('unexpected launch')), /Обнови список/)
  }
})
