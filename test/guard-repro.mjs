// Only pass strings to the controller; no commands or edits are executed.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const root = process.argv[2] ?? resolve(import.meta.dirname, '..')
const { newController, observation, recordAction, completionDebt, denyTool } = await import(pathToFileURL(resolve(root, 'controller.js')).href)
const data = readFileSync(new URL('./fixtures/bench40-guard-repro.jsonl', import.meta.url), 'utf8').trim().split('\n').map(x => JSON.parse(x))
const main = data.filter(x => x.role === 'main')
const at = n => main.find(r => r.seq === n)
const args = n => JSON.parse(at(n).args)
const base = args(52).file_path
const initial = args(37).command
const output = at(41).output

function probe(command, file) {
  const c = newController(resolve(import.meta.dirname, './fixtures/v2'))
  let step = 0
  function observe(seq, name, arguments_, text) {
    const call = { name, arguments: arguments_, batch: ++step, id: 't' + seq }
    const event = { seq, data: { message: { isError: false, toolCallId: call.id, content: [{ type: 'text', text }] } } }
    const o = observation(call, event)
    recordAction(c, call, event, o, [], true, {})
    return { kind: o.kind, checked: o.checked, unknown: o.mutation?.unknown }
  }
  const detect = observe(41, 'pwsh', { command }, output)
  observe(54, 'write', { file_path: file, content: 'a' }, 'Created file')
  observe(59, 'apply_patch', { input: '*** Begin Patch\n*** Update File: ' + file + '\n@@\n-a\n+b\n*** End Patch' }, 'Success. Updated the following files:\nM ' + file)
  const gate = denyTool(c, { name: 'write', arguments: { file_path: file, content: 'c' } }) ?? null
  const changedAt = Object.fromEntries(c.changedAt), artifacts = [...c.artifacts]
  observe(96, 'read', { file_path: file }, '1: b\n(End of file - total 1 lines)')
  const suite = observe(97, 'pwsh', { command: 'python -m unittest discover' }, 'Ran 2 tests in 0.03s\n\nOK')
  return { detect, gate, changedAt, artifacts, suite, remaining: [...c.dirty.keys()], unknown: c.unknownWrite, debt: completionDebt(c) }
}

const clean = initial.replaceAll(' 2>$null', '')
console.log(JSON.stringify({
  captured: probe(initial, base),
  noRedirection: probe(clean, base),
  slashOnly: probe(initial, base.replaceAll('\\', '/')),
  both: probe(clean, base.replaceAll('\\', '/')),
  actualTestShell: observation({ name: 'pwsh', arguments: args(325) }, { data: { message: { isError: false, content: at(329).output } } }).suite || null,
}, null, 2))
