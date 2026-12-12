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

test('shows the failed project and why the other project was skipped', async () => {
  const source = {path: '/harness', branch: 'main', head: 'abc'}
  const projects = ['Alpha', 'Beta'].map(name => ({...source, name, path: '/' + name, status: 'update',
    files: ['AGENTS.md'], reason: ''}))
  let polled: () => void
  const reportRead = new Promise<void>(resolve => { polled = resolve })
  let startedStage: () => void
  const stageRead = new Promise<void>(resolve => { startedStage = resolve })
  let firstPoll = true
  const view = await mount(panel, {host: mockHost({requests: {
    'rollout.list': () => ({source, sources: [source], projects}),
    'rollout.start': () => ({message: 'Открыт терминал', report: '/report'}),
    'rollout.report': () => {
      if (firstPoll) {
        firstPoll = false
        startedStage()
        return {state: 'running', message: '', projects: projects.map((p, i) => ({
          ...p, model: 'gpt-6.10-astra', status: 'pending', stage: i === 0 ? 'Astra подбирает изменения' : '',
          stepsDone: i === 0 ? 1 : 0, stepsTotal: 4, commit: ''
        }))}
      }
      polled()
      return {state: 'failed', message: '', projects: [
        {...projects[0], status: 'failed', reason: 'Пропущены изменения шаблона: AGENTS.md', commit: ''},
        {...projects[1], status: 'skipped', reason: 'Раскатка остановилась до подготовки проекта.', commit: ''}
      ]}
    }
  }})})
  await view.toggle({label: 'Alpha'})
  await view.toggle({label: 'Beta'})
  await view.press({text: 'Обновить выбранные (2)'})
  await stageRead
  await view.settled()
  assert.ok(view.find({role: 'progressbar', label: 'Завершено этапов: 1 из 8'}))
  assert.ok(view.find({text: 'Astra подбирает изменения'}))
  assert.ok(view.find({text: 'gpt-6.10-astra · high'}))
  await reportRead
  await view.settled()
  for (const text of ['Ошибка', 'Пропущены изменения шаблона: AGENTS.md', 'Пропущен',
    'Раскатка остановилась до подготовки проекта.']) {
    assert.ok(view.find({text}), text)
  }
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
