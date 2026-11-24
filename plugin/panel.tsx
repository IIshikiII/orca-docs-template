import {atom, Button, Input, plugin, read, set, Stack, Text} from 'orca'

const name = atom('')
const busy = atom(false)
const message = atom('')

async function create() {
  if (read(busy) || !read(name).trim()) return
  set(busy, true)
  set(message, '')
  try {
    const reply = await plugin.request('project.create', {name: read(name).trim()}, {timeoutMs: 70000})
    set(message, reply.message)
    if (reply.ok) set(name, '')
  } catch (error) {
    set(message, String(error))
  } finally {
    set(busy, false)
  }
}

export default function Panel() {
  return <Stack gap="md">
    <Input label="Имя проекта в ~/Work" value={read(name)} disabled={read(busy)}
      onChange={(value) => set(name, value)} onSubmit={create} />
    <Button disabled={read(busy) || !read(name).trim()} onPress={create}>
      {read(busy) ? 'Создаю…' : 'Создать с харнесом документации'}
    </Button>
    {read(message) ? <Text>{read(message)}</Text> : null}
  </Stack>
}
