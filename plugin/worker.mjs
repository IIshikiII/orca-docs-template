import {registerRollout} from './rollout.mjs'
import {execFile} from 'node:child_process'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'

const run = promisify(execFile)

export default function activate(orca) {
  registerRollout(orca)
  orca.panels.handle('project.create', async ({name}) => {
    try {
      const {stdout} = await run(join(homedir(), '.local/bin/orca-new'), ['--', name], {timeout: 60000})
      return {ok: true, message: stdout.trim()}
    } catch (error) {
      return {ok: false, message: error.stderr?.trim() || error.message}
    }
  })
}
