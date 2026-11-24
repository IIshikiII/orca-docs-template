import {assert, mockHost, mount, test} from 'orca/testing'
import * as panel from './updates'

test('rolls out just the checked project at the displayed revisions', async () => {
  const source = {path: '/harness', branch: 'main', head: '1234567890'}
  const first = {path: '/A', name: 'Alpha', branch: 'main', head: 'abc', status: 'update', files: ['AGENTS.md'], reason: ''}
  const second = {...first, path: '/B', name: 'Beta', status: 'stamp', files: []}
  let started
  const view = await mount(panel, {host: mockHost({requests: {
    'rollout.list': () => ({source, sources: [source], projects: [first, second]}),
    'rollout.start': input => { started = input; return {message: 'Открыт терминал'} }
  }})})
  assert.equal(view.find({text: 'Обновить выбранные'})?.disabled, true)
  await view.toggle({label: 'Alpha'})
  await view.toggle({label: 'Beta'})
  assert.ok(view.find({text: 'Обновить выбранные (2)'}))
  await view.toggle({label: 'Alpha'})
  await view.press({text: 'Обновить выбранные (1)'})
  assert.deepEqual(started, {sourcePath: '/harness', sourceHead: source.head,
    targets: [{path: '/B', branch: 'main', head: 'abc'}]})
  assert.ok(view.find({text: 'Открыт терминал'}))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
