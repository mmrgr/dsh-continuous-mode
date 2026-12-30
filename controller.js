import { passCount, testTotal } from './facts.js'
import { disciplinePause } from './discipline.js'
import { stalled } from './semantics.js'
import { stageGate } from './stages.js'
import { shellMutation, isWrite, patchOperations } from './mutations.js'
import { suiteObserves, advanceVersion, inputEpoch, reportOutput, noteDocumentInput, invocation, extractWrappedTest, stripWrapperExit, suiteOutcome, creditChecks, invalidateTests } from './checks.js'
import { normalizeSlash, workspacePath, samePath, isExternalTempPath } from './paths.js'
import { createHash } from 'node:crypto'
import { newUsage } from './usage.js'
import { resetWindow, blockerKeyFor, writeLockWarning, mustObserve } from './state-primitives.js'
export { blockerKeyFor, writeLockWarning, mustObserve } from './state-primitives.js'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { statSync } from 'node:fs'
import { clip, textFromContent } from './contract.js'

const admin = /^(?:create_goal|update_goal|get_goal|continuous_mode_enable|todo_write|team_task_.*|session_.*)$/
const lookups = /^(?:read|glob|grep|view_image|read_image|read_file)$/
const shells = /^(?:bash|pwsh|bash_persistent|pwsh_persistent)$/

export function argsOf(call) {
  if (typeof call.arguments !== 'string') return call.arguments ?? {}
  try { return JSON.parse(call.arguments) ?? {} } catch { return {} }
}

// In DSH a command exiting 1 can be a successful *tool transport*. Inspect
// the terminal markers of the native shell renderer, never arbitrary file text.
export function observation(call, event) {
  const message = event.data.message
  const text = textFromContent(message.content)
  const image = Array.isArray(message.content) && message.content.some(b => b.type === 'image')
  const shell = shells.test(call.name)
  const args = argsOf(call)
  const marker = shell && /(?:^|\n)\[(?:exit code: (?!0\])|timed out after |stopped: |killed by signal: |still running after |sandbox denied)/i.test(text)
  const command = shell ? String(args.command ?? args.cmd ?? '') : ''
  const mutation = shellMutation(call.name,args)
  let suite = shell && (!mutation || !mutation.unknown) ? (invocation(command) || extractWrappedTest(command)) : null
  if (suite && / (?:run_tests\.py|-m unittest)$/.test(suite.runner) && (args.cwd || args.workdir)) suite=null
  const outcome = suite && suiteOutcome(command,text)
  const wrappedExit = shell && suite?.wrapped ? stripWrapperExit(text).exitCode : null
  const failed = !!(event.data.error || message.isError || marker || outcome === 'failed' || (wrappedExit != null && wrappedExit !== 0))
  const pending = shell && (args.run_in_background === true || /^started background job /i.test(text))
  const valid = !failed && !pending && message.isError === false && !!(image || (text && text !== '(no output)'))
  const kind = admin.test(call.name) ? 'admin' : (!shell && isWrite(call.name,args) || mutation) ? 'write'
    : lookups.test(call.name) ? 'lookup' : shell ? 'shell' : 'other'
  return { text, image, failed, pending, valid, kind, args, mutation, suite, outcome }
}

// The native file renderer appends a footer *outside* the file contents.
// A bounded read without a trustworthy end marker remains a fragment.
export function readRange(name,args,text) {
  if (!/^(read|read_file)$/.test(name)) return
  const offset=Number(args.offset ?? 1)
  const partial=text.match(/\((?:Output capped\. )?Showing lines (\d+)-(\d+)(?: of (\d+))?\. Use offset=\d+ to continue\.\)(?:\r?\n<\/content>)?$/)
  const eof=text.match(/\(End of file - total (\d+) lines\)(?:\r?\n<\/content>)?$/)
  const start=partial ? Number(partial[1]) : offset
  const end=Number(partial?.[2] ?? eof?.[1])
  if (!Number.isSafeInteger(start) || start<1 || start!==offset) return {full:false}
  const total=Number(partial?.[3]??eof?.[1])
  if (Number.isSafeInteger(end) && end>=start-1) return {start,end,total:Number.isSafeInteger(total)?total:undefined,eof:!!eof,full:!!eof && start===1}
  return {start,end:undefined,eof:false,full:start===1 && args.limit==null && !/Output capped|Showing lines|truncated|<type>file<\/type>/i.test(text)}
}

export function newController(cwd) {
  return {
    usage:newUsage(), window:{ start:0, steps:0, strategy:0, best:0 }, milestones:0, invalidations:0,
    versions:new Map(), observedPaths:new Set(), verifiedPaths:new Set(), changedAt:new Map(),
    uncheckedWrites:0, testProofs:{}, testGeneration:-1, completeSuiteEpoch:-1, requireRetest:false, unknownWrite:false, uncertainPaths:new Set(),
    readCoverage:{}, fullReads:{}, blockerStreaks:{}, exhaustedBlocker:null,
    cwd, failedSuites: new Map(), open: [], total: 0, dirty: new Map(), artifacts: new Set(), calls: [], stalls: 0, steps: 0,
    attempts: 0, observations: 0, errors: 0, generation: 0, checks: 0, lastCheck: null,
    lastSuite: -1, repeats: 0, cycle: 0, denied: 0, lastReply: null, step: 0, autoSteps: 0,
  }
}

export function resetLoop(c, keepWindow = false) {
  if (!keepWindow) { resetWindow(c); delete c.semantic; c.blockerStreaks = {}; c.exhaustedBlocker = null; c.countedDenialIds = [] }
  c.calls.length = 0
  c.repeats = c.cycle = c.stalls = c.denied = 0
  c.lastReply = null
}

export function setTodos(c, todos) {
  if (!Array.isArray(todos)) return
  c.total = todos.length
  c.open = todos.filter(t => t.status !== 'completed')
    .map(t => ({ status: t.status, content: clip(t.content, 120) }))
}

function normalizePath(value, cwd) {
  return cwd ? workspacePath(cwd, value) : normalizeSlash(value)
}

function keyForRead(c, path) {
  return normalizePath(path, c.cwd)
}

function targets(args, cwd) {
  const names = [args.path, args.file_path, args.filePath, args.filename, args.target, args.destination]
  const patch = args.patch ?? args.input
  if (typeof patch === 'string') for(const op of patchOperations(patch)) names.push(op.path,...(op.destination?[op.destination]:[]))
  return [...new Set(names.map(n=>normalizePath(n,cwd)).filter(Boolean))]
}

// Parse DSH's rendered apply_patch result into per-operation certainty. The
// native tool commits operations in order and does not roll earlier writes
// back after a later failure. Never treat a stopped summary as all-success.
export function patchOutcome(input, text) {
  if (typeof input !== 'string') return {known:false, operations:[]}
  const operations=patchOperations(input).map(op=>({...op,status:'unknown'}))
  if (!operations.length) return {known:false, operations}
  const output=String(text??'').replaceAll('\r\n','\n')
  const stop=output.match(/^Patch stopped after (\d+) of (\d+) operations\./)
  if (stop) {
    if (Number(stop[2])!==operations.length) return {known:false,operations}
    const completed=Number(stop[1])
    if (!Number.isSafeInteger(completed) || completed>=operations.length) return {known:false,operations}
    const lines=output.split('\n')
    let section=''
    const done=[], failed=new Map(), skipped=new Set(), unknown=new Set()
    for (const line of lines.slice(1)) {
      if (['Completed:','Failed:','Outcome unknown:','Not executed:'].includes(line)) {section=line;continue}
      if (section==='Completed:' && /^[AMD] /.test(line)) done.push(line)
      const m=line.match(/^- operation (\d+) \((add|update|delete) (.+?)(?: -> (.+?))?(?:, patch line \d+)?\)(?::|$)/)
      if(m) {
        const idx=Number(m[1])-1, op=operations[idx]
        if(!op || op.kind!==m[2] || op.path!==m[3] || (op.destination??undefined)!==m[4]) continue
        if(section==='Failed:') failed.set(idx,true)
        if(section==='Not executed:') skipped.add(idx)
        if(section==='Outcome unknown:') unknown.add(idx)
      }
    }
    let pos=0
    for(const [i,op] of operations.entries()) {
      const label=(op.kind==='add'?'A':op.kind==='delete'?'D':'M')+' '+normalizeSlash(op.destination??op.path)
      if(i<completed && done[pos] && normalizeSlash(done[pos])===label) {op.status='completed';pos++}
      else if(failed.has(i)) {
        op.status='failed'
        if(op.destination && output.includes('destination '+op.destination+' was written; source '+op.path+' remains')) op.sourceRemains=true
      } else if(skipped.has(i)) op.status='skipped'
      else if(unknown.has(i)) op.status='unknown'
    }
    return {known:pos===completed && operations.every(op=>op.status!=='unknown'),stopped:true,operations}
  }
  const success=output.match(/^(?:Success\. Updated the following files:|Updated the following files:)\n([\s\S]*)$/)
  if (!success) return {known:false,operations}
  const rows=new Set([...success[1].matchAll(/^([AMD]) (.+)$/gm)].map(m=>m[1]+' '+normalizeSlash(m[2].trim())))
  for (const item of operations) {
    const label=(item.kind==='add'?'A':item.kind==='delete'?'D':'M')+' '+normalizeSlash(item.destination??item.path)
    item.status=rows.has(label)?'completed':'unknown'
  }
  return {known:operations.every(x=>x.status==='completed'),stopped:false,operations}
}

function applyPatchPaths(c,input,text) {
  const result=patchOutcome(input,text)
  if (!result.known) {
    c.unknownWrite=true
    return {paths:targets({input},c.cwd),removed:[],unknown:true,partial:true}
  }
  const paths=[],removed=[],successful=[],changed=[]
  const norm=p=>normalizePath(p,c.cwd)
  for (const op of result.operations) {
    if(op.status==='skipped' || op.status==='failed' && !op.sourceRemains) continue
    const src=norm(op.path)
    const dst=op.destination ? norm(op.destination) : undefined
    if(op.sourceRemains) {
      paths.push(src,dst)
      c.artifacts.add(dst)
      successful.push(dst);changed.push(dst)
    } else if(op.status==='completed') {
      paths.push(src);changed.push(src)
      if(op.kind==='delete') {removed.push(src);c.artifacts.delete(src)}
      else if(dst) {paths.push(dst);changed.push(dst);c.artifacts.delete(src);c.artifacts.add(dst);successful.push(dst)}
      else {c.artifacts.add(src);successful.push(src)}
    }
  }
  return {paths,removed,successful,changed,unknown:false,partial:result.stopped}
}

function completeSuite(suite,text,command) {
  if (!suite?.test) return false
  const effectiveCmd = suite.wrapped ? `${suite.runner}${suite.args ? ' ' + suite.args : ''}` : String(command ?? '').trim()
  const normUnittest = /^python3?(?:\s+-[Bu])*\s+(?:-m unittest(?: discover(?: -s (?:\.|\.\/))?)?(?: -v)?|run_tests\.py)$/i.test(effectiveCmd.trim())
  if ((suite.args && !/^python3?(?:\s+-[Bu])*\s+-m unittest (?:discover(?: -s (?:\.|\.\/))?(?: -v)?|-v)$/i.test(effectiveCmd.trim())) || suiteOutcome(command,text)!=='result') return false
  const value = suite.wrapped ? stripWrapperExit(text).body : String(text??'')
  const withoutZero=value.replace(/^\s*#\s*(?:skipped|todo|pending|deselected|xfailed)\s+0\s*$/gim,'')
  if (/\b(?:skipped|pending|todo|deselected|xfailed)\b/i.test(withoutZero)) return false
  if (/\bcollected\s+\d+\s+items?\b/i.test(value) && !/\b\d+\s+passed\b/i.test(value)) return false
  const count=passCount(value),total=testTotal(value,count)
  if (total!=null && count!==total) return false
  return count>0 || (normUnittest && /\bRan [1-9]\d* tests? in [\d.]+s\s+OK\s*$/.test(value))
}

// Record normalized line ranges keyed by path, write incarnation and task
// epoch. Consumers may use ranges/gaps/nextOffset/repeats without retaining
// file contents in the durable controller projection.
export function observeReadCoverage(c,path,range) {
  if (!path || !range || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.end<0) return
  const key=normalizePath(path)
  const write=c.changedAt.get(key)??0
  const id=JSON.stringify([key,write,c.generation])
  c.readCoverage ??={}
  let row=c.readCoverage[id]
  if(!row) {
    row=c.readCoverage[id]={path:key,write,generation:c.generation,total:range.total??null,ranges:[],repeats:0,nextOffset:1}
    const keys=Object.keys(c.readCoverage)
    if(keys.length>128) delete c.readCoverage[keys[0]]
  }
  if(Number.isSafeInteger(range.total)) row.total=range.total
  const duplicate=row.ranges.some(([a,b])=>a<=range.start && b>=range.end)
  if(duplicate) row.repeats++
  else {
    row.ranges.push([range.start,range.end]); row.ranges.sort((a,b)=>a[0]-b[0])
    const merged=[]
    for(const [a,b] of row.ranges) {
      const last=merged.at(-1)
      if(last && a<=last[1]+1)last[1]=Math.max(last[1],b)
      else merged.push([a,b])
    }
    row.ranges=merged
  }
  let next=1
  for(const [a,b] of row.ranges) {if(a>next)break;if(b>=next)next=b+1}
  row.nextOffset=next
  row.complete=(range.eof || row.total!=null) && next>=(row.total??range.end)+1
  return row
}

function sameTarget(a, b, cwd) {
  return samePath(cwd, a, b)
}

// Only use in-workspace artifacts as reviewer anchors. A relative path from
// the reviewer's scratch workspace is not a read of the original file.
export function reviewTargets(c, cwd, { includeHeavy = false } = {}) {
  if (!cwd || !isAbsolute(cwd)) return []
  const result = new Set()
  for (const path of c.artifacts) {
    const local = relative(cwd, resolve(cwd, path))
    if (local && local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local) &&
        local.length <= 240 && !/[\x00-\x1f]/.test(local)) {
      if (!includeHeavy) {
        const norm = normalizeSlash(local)
        // Skip generated logs and oversized data fixtures (>256KB) from per-file P pages.
        if (/(?:^|\/)evidence\/.*\.log$/i.test(norm) || /\.log$/i.test(norm)) continue
        if (/\.(?:jsonl|csv|ndjson|sqlite3?)$/i.test(norm)) {
          try {
            if (statSync(resolve(cwd, local)).size > 256 * 1024) continue
          } catch {}
        }
      }
      result.add(local)
    }
  }
  return [...result]
}

export function readsArtifact(obs, plan) {
  if (!plan.targets?.length || !obs.path || !isAbsolute(obs.path)) return false
  const path = relative(plan.cwd, obs.path)
  return plan.targets.includes(path)
}

function signature(name, args) {
  const sorted = Object.keys(args).filter(key => key !== 'description').sort().map(k => [k, args[k]])
  const json = JSON.stringify(sorted)
  return json.length <= 2048 ? name + ':' + json : null
}

function trackCycle(c, call, obs) {
  const signatureText = signature(call.name, obs.args)
  // Do not equate changing outputs, long truncated blobs, pending jobs or
  // writes. The retry guard and the configurable pause have separate thresholds.
  if (!signatureText || obs.pending || obs.image || obs.text.length > 4096 || obs.kind === 'write') {
    c.calls.length = c.cycle = c.repeats = 0
    return
  }
  const token = JSON.stringify([signatureText, obs.failed, obs.text])
  c.calls.push({ token, signature: signatureText, failed: obs.failed })
  if (c.calls.length > 4 * 16) c.calls.shift()
  c.cycle = c.repeats = 0
  for (let width = 1; width <= Math.min(4, c.calls.length / 2); width++) {
    let hits = 1
    while ((hits + 1) * width <= c.calls.length &&
      c.calls.slice(-width).every((v, i) => v.token === c.calls.at(-(hits + 1) * width + i).token)) hits++
    if (hits > 1) {
      c.cycle = width
      c.repeats = hits
      break
    }
  }
}

// An unfiltered test is still only a behavioral observation for its
// language. Config, docs, fixtures and unrelated programs need a read-back.

// Verification debt is versioned by step. A sibling read launched in the
// same parallel batch as a write cannot certify the write, regardless of order.
export function recordAction(c, call, event, obs, checks = [], automatic = false, rules) {
  if (obs.kind === 'admin') {
    if (obs.failed && obs.text.includes('[continuous:')) c.denied++
    return
  }
  c.attempts++
  if (obs.failed) { c.errors++; c.lastFailure = event.seq }
  if (obs.valid) c.observations++
  if (obs.text.includes('[continuous:') && obs.failed) {
    c.denied++
    return
  }
  trackCycle(c, call, obs)
  const command = String(obs.args.command ?? obs.args.cmd ?? '')
  const {suite,outcome}=obs
  const dir=obs.args.cwd ?? obs.args.workdir
  const here=!dir || (typeof dir==='string' && c.cwd && sameTarget(dir,'.',c.cwd))
  const checked = suite && here && obs.valid && outcome === 'result' && [...c.dirty.values()].every(write => write.step < call.batch)
  obs.checked=!!checked
  if (suite) {
    // A read-back or a different, narrower test cannot erase a known failure.
    // Opaque equality key: persist failed invocations without their arguments.
    const key = createHash('sha256').update(call.name+'\n'+JSON.stringify(Object.entries(obs.args)
      .filter(([k])=>k!=='description').sort(([a],[b])=>a.localeCompare(b)))).digest('hex')
    if (obs.failed) {
      if (!c.firstFailure) { c.firstFailure = true; c.milestones++ }
      c.testGeneration = -1
      if (suite.test) c.completeSuiteEpoch=-1
    }
    if (suite.test && (outcome !== 'result' || obs.pending || (!obs.failed && !obs.valid) || !completeSuite(suite,obs.text,command))) {
      c.completeSuiteEpoch=-1
      if(outcome==='empty' || obs.pending || (!obs.failed && !obs.valid)) invalidateTests(c)
    }
    if (obs.failed) c.failedSuites.set(key, { seq: event.seq, step: call.batch, runner: suite.runner })
    else if (checked && c.failedSuites.get(key)?.step < call.batch) c.failedSuites.delete(key)
  }
  if (obs.failed && /^(?:read|read_file)$/.test(call.name) &&
      /(?:not found|enoent|no such file|does not exist|不存在)/i.test(obs.text)) {
    const missingTargets = targets(obs.args, c.cwd)
    for (const p of missingTargets) {
      for (const dirtyPath of [...c.dirty.keys()]) {
        if (dirtyPath !== '*' && sameTarget(dirtyPath, p, c.cwd)) clearRemovedPath(c, dirtyPath)
      }
    }
  }
  if ((obs.failed || obs.pending) && !obs.mutation && call.name!=='apply_patch') {
    if (obs.kind === 'shell') c.lastSuite = -1
    return
  }
  // Track lightweight polling & repeated read-only shell probes (soft throttle hint).
  const nowMs = Date.now()
  if (/^(?:list_agents|wait_agent)$/.test(call.name)) {
    c.pollLog ??= []
    c.pollLog.push({ name: call.name, t: nowMs, sig: signature(call.name, obs.args) })
    c.pollLog = c.pollLog.filter(x => nowMs - x.t <= 60_000).slice(-20)
  } else if (obs.kind === 'shell' && !obs.mutation) {
    c.shellProbeLog ??= []
    const sig = signature(call.name, obs.args)
    c.shellProbeLog.push({ t: nowMs, sig, cmd: command.slice(0, 80) })
    c.shellProbeLog = c.shellProbeLog.filter(x => nowMs - x.t <= 60_000).slice(-20)
  }
  // Non-code milestone 1: unique successful web_fetch / web_search sources (capped).
  if (/^(?:web_fetch|web_search|search|fetch_url)$/i.test(call.name) && obs.valid && !obs.failed) {
    c.observedSources ??= new Set()
    const rawTarget = String(obs.args.url ?? obs.args.query ?? obs.args.q ?? '').trim()
    let sourceKey = rawTarget.slice(0, 120)
    try { if (/^https?:\/\//i.test(rawTarget)) sourceKey = new URL(rawTarget).hostname + new URL(rawTarget).pathname.slice(0, 48) } catch {}
    if (sourceKey && !c.observedSources.has(sourceKey)) {
      c.observedSources.add(sourceKey)
      const cap = 6
      const credit = Math.floor(c.observedSources.size / 3)
      if (credit > (c.webMilestoneCredits ?? 0) && (c.webMilestoneCredits ?? 0) < cap) {
        c.webMilestoneCredits = credit
        c.milestones++
      }
    }
  }
  // Non-code milestone 2: binary deliverable validation commands (officecli / libreoffice / python docx/pdf checks).
  const isDocValidation = obs.kind === 'shell' && !obs.failed && obs.valid && !obs.mutation &&
    /(?:\bofficecli\s+validate\b|\b(?:soffice|libreoffice)\b.*--convert-to\s+pdf\b|python\b.*(?:docx|fitz|pypdf|pdfplumber|openpyxl).*)/i.test(command) &&
    /(?:\.(?:docx|pdf|xlsx|pptx)\b|schema errors|pages?)/i.test(command + ' ' + obs.text)
  if (isDocValidation) {
    for (const [path] of [...c.dirty.entries()]) {
      if (/\.(?:docx|pdf|xlsx|pptx)$/i.test(path) && (command.toLowerCase().includes(path.split('/').pop().toLowerCase()) || c.dirty.size === 1)) {
        c.dirty.delete(path)
        c.uncertainPaths?.delete(path)
        if (!c.observedPaths.has(path)) { c.observedPaths.add(path); c.milestones++ }
      }
    }
    if (c.uncertainPaths && !c.uncertainPaths.size) c.unknownWrite = false
    if (!c.docValidationSeq || event.seq > c.docValidationSeq + 1) {
      c.docValidationSeq = event.seq
      c.milestones++
    }
  }
  c.denied = 0
  const step = call.batch
  let paths = obs.mutation ? obs.mutation.paths.map(p=>normalizePath(p,c.cwd)) : targets(obs.args,c.cwd)
  obs.paths=paths
  if (obs.kind === 'write') {
    if (call.name === 'delete_file' && !obs.mutation?.unknown && paths.length > 0) {
      for (const p of paths) {
        const norm = normalizePath(p, c.cwd)
        for (const dp of [...c.dirty.keys()]) {
          if (dp !== '*' && sameTarget(dp, norm, c.cwd)) clearRemovedPath(c, dp)
        }
        clearRemovedPath(c, norm)
      }
      return
    }
    if (obs.mutation?.removed?.length) {
      for (const rem of obs.mutation.removed) {
        const norm = normalizePath(rem, c.cwd)
        for (const dp of [...c.dirty.keys()]) {
          if (dp !== '*' && sameTarget(dp, norm, c.cwd)) clearRemovedPath(c, dp)
        }
        clearRemovedPath(c, norm)
      }
      const removedSet = new Set(obs.mutation.removed.map(r => normalizePath(r, c.cwd)))
      const remaining = paths.filter(p => !removedSet.has(p))
      if (!remaining.length && !obs.mutation.unknown) return
      paths = remaining
      obs.paths = remaining
    }
    if (paths.length > 0 && !obs.mutation?.unknown) {
      const workspaceOnly = paths.filter(p => !isExternalTempPath(p, c.cwd))
      if (!workspaceOnly.length) return
      if (workspaceOnly.length !== paths.length) {
        paths = workspaceOnly
        obs.paths = workspaceOnly
      }
    }
    c.lastWriteEvent=event.seq
    if(call.name==='apply_patch') {
      const effect=applyPatchPaths(c,obs.args.input??obs.args.patch,obs.text)
      paths=effect.paths.map(p=>normalizePath(p,c.cwd))
      obs.paths=paths
      obs.mutation=effect
      if(effect.unknown) {
        c.unknownWrite=true;c.uncertainPaths ??=new Set()
        for(const path of paths.length?paths:['*']) c.uncertainPaths.add(path)
      }
      if(effect.partial && !obs.failed) { c.errors++; c.lastFailure=event.seq }
      if(!effect.unknown && !paths.length) return
    }
    if (paths.some(p=>/\.(?:[cm]?[jt]sx?|py|go|toml|ini|cfg|ya?ml|json)$/i.test(p)))
      noteDocumentInput(c,String(obs.args.content ?? obs.args.new_string ?? obs.args.input ?? obs.args.patch ?? ''))
    obs.report=reportOutput(c,paths,rules,call,obs)
    // A wrapped shell test (e.g. writing evidence/test_run.log) must keep its
    // own test credit instead of wiping the test result it just produced.
    const wrappedTestRun = !!(suite?.wrapped && checked && suite.test && obs.valid && !obs.mutation?.unknown &&
      paths.length && paths.every(p=>/(?:^|\/)(?:evidence|logs?)\/|\.(?:log|txt)$/i.test(p)))
    if (!wrappedTestRun) advanceVersion(c,obs.report)
    else {
      const priorInput=inputEpoch(c)
      c.generation++
      c.inputGeneration=priorInput
    }
    if (automatic && c.lastWriteStep !== step && !wrappedTestRun) c.uncheckedWrites = (c.uncheckedWrites ?? 0)+1
    c.lastWriteStep = step
    if (!paths.length || obs.mutation?.unknown) {
      c.unknownWrite=true;c.uncertainPaths ??=new Set()
      if(call.name!=='apply_patch' || !paths.length) c.uncertainPaths.add('*')
    }
    if (paths.length===1) obs.previousWrite=c.changedAt.get(paths[0])
    const isFreshCreate = call.name==='write' && paths.length===1 && !c.changedAt.has(paths[0]) && !c.fullReads?.[paths[0]]
    // Detect expensive full-file overwrite of an existing large file via write().
    if (call.name==='write' && paths.length===1 && !isFreshCreate) {
      const content = String(obs.args.content ?? '')
      const lines = content ? content.split(/\r?\n/).length : 0
      if (lines > 120) {
        c.fullRewriteCount = (c.fullRewriteCount ?? 0) + 1
        c.lastFullRewrite = { path: paths[0], lines, seq: event.seq }
      }
    }
    const writeKind = isFreshCreate ? 'create' : 'edit'
    for (const path of paths) {
      if (isExternalTempPath(path, c.cwd)) continue
      invalidateFullRead(c,path)
      if(call.name!=='apply_patch' || obs.mutation?.changed?.includes(path)) c.changedAt.set(path,event.seq)
      if(call.name!=='apply_patch') {
        c.artifacts.delete(path)
        if (call.name !== 'delete_file') c.artifacts.add(path)
      }
    }
    if(call.name!=='apply_patch') for (const path of obs.mutation?.removed ?? []) c.artifacts.delete(normalizePath(path,c.cwd))
    const trackedPaths = paths.filter(p => !isExternalTempPath(p, c.cwd))
    if (paths.length && !trackedPaths.length && !obs.mutation?.unknown) return
    for (const path of trackedPaths.length ? trackedPaths : ['*']) c.dirty.set(path, { step, seq: event.seq, automatic, report:obs.report, writeKind,
      ...(call.name==='apply_patch'?{patchStatus:obs.mutation?.unknown?'unknown':obs.mutation?.partial?'partial':'complete'}:{}) })
    if (wrappedTestRun) {
      c.lastSuite = inputEpoch(c)
      creditChecks(c,checks,suite,event.seq)
      const broad=suite.test && (!suite.args || /^(?:-q|-v|discover(?: -v)?|\.\/\.\.\.)$/.test(suite.args))
      if (broad || (!c.requireRetest && !c.unknownWrite)) {
        c.testGeneration = inputEpoch(c)
        c.testSeq = event.seq
        c.completeSuiteEpoch=completeSuite(suite,obs.text,command)?inputEpoch(c):-1
        c.requireRetest = false
      }
    }
    return
  }
  if (!obs.valid) return
  // Scratch helper scripts (_dump_docx.py, _extract.txt) clear on any clean read or shell execution.
  if (obs.kind === 'lookup' && /^(?:read|read_file)$/.test(call.name) && !obs.failed && obs.valid) {
    for (const [dirtyPath, lastWrite] of [...c.dirty.entries()]) {
      if (step <= lastWrite.step || !isWorkspaceScratchPath(dirtyPath)) continue
      if (paths.some(p => sameTarget(dirtyPath, p, c.cwd))) {
        clearRemovedPath(c, dirtyPath)
        if (!c.observedPaths.has(dirtyPath)) { c.observedPaths.add(dirtyPath); c.milestones++ }
        c.checks++
        c.lastCheck = event.seq
      }
    }
  }
  if (obs.kind === 'shell' && !obs.failed && !obs.mutation && command) {
    for (const [dirtyPath, lastWrite] of [...c.dirty.entries()]) {
      if (step <= lastWrite.step || !isWorkspaceScratchPath(dirtyPath)) continue
      const base = dirtyPath.split('/').pop()
      if (base && command.toLowerCase().includes(base.toLowerCase())) {
        clearRemovedPath(c, dirtyPath)
        c.checks++
        c.lastCheck = event.seq
      }
    }
  }
  if (suite && !checked) return
  const broad=checked && suite.test && (!suite.args || /^(?:-q|-v|discover(?: -v)?|\.\/\.\.\.)$/.test(suite.args))
  if (checked) {
    c.lastSuite = inputEpoch(c)
    if (suite.test) {
      c.scopedTest=false
      creditChecks(c,checks,suite,event.seq)
      if (!broad && (c.requireRetest || c.unknownWrite || c.dirty.size)) return
      c.testGeneration = inputEpoch(c)
      c.testSeq = event.seq
      c.completeSuiteEpoch=completeSuite(suite,obs.text,command)?inputEpoch(c):-1
      // Unknown mutations cannot be cleared by an unrelated test suite.
      c.requireRetest = false
      const paths = c.changedAt.size ? c.changedAt.keys() : ['*']
      for (const path of paths) {
        if (broad && suiteObserves(suite.runner,path) && !c.verifiedPaths.has(path)) { c.milestones++; c.verifiedPaths.add(path) }
      }
    }
  }
  if (suite && !broad) return
  const range=readRange(call.name,obs.args,obs.text)
  obs.wholeRead=range?.full
  const read = !!range || obs.image && /^(?:read_image|view_image)$/.test(call.name)
  if (range?.full && paths.length===1) {
    recordFullRead(c, paths[0], event.seq)
  }
  if(range && paths.length===1) {
    obs.readCoverage=observeReadCoverage(c,keyForRead(c,paths[0]),range)
    if(obs.readCoverage?.repeats>=2) obs.repeatedRead=true
  }
  if (read && paths.some(p=>/\.(?:[cm]?[jt]sx?|py|go|toml|ini|cfg|ya?ml|json)$/i.test(p))) noteDocumentInput(c,obs.text)
  const shellRead = obs.kind === 'shell' && !/[;&|\r\n]/.test(command) && /^\s*(?:cat|type|get-content)\s/i.test(command) && !/\s-(?:totalcount|first|last|tail|head|skip)\b|truncated|output capped/i.test(command+' '+obs.text)
  const operands = shellRead ? [...command.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g)]
    .slice(1).map(m => normalizePath(m[1] ?? m[2] ?? m[3], c.cwd)) : []
  for (const [path, lastWrite] of c.dirty) {
    if (step <= lastWrite.step || obs.parallelWrite) continue
    if (!suite && !(read && (path === '*' || paths.some(p => sameTarget(path, p, c.cwd))))
      && !(shellRead && (path === '*' || operands.some(p => sameTarget(path, p, c.cwd))))) continue
    if (path === '*' && c.unknownWrite) continue
    if (suite && lastWrite.patchStatus==='unknown') continue
    if (suite && !suiteObserves(suite.runner,path)) continue
    if (lastWrite.report && !range) continue
    if (range && !range.full) {
      if (isWorkspaceScratchPath(path) && paths.some(p => sameTarget(path, p, c.cwd))) {
        // Scratch helper scripts (_dump_docx.py, _extract.txt) do not need EOF re-reads.
        clearRemovedPath(c, path)
        if (!c.observedPaths.has(path)) { c.observedPaths.add(path); c.milestones++ }
        c.checks++
        c.lastCheck = event.seq
        continue
      }
      if (obs.parallelWrite || !range.start || range.start>(lastWrite.through ?? 0)+1) continue
      if (lastWrite.report) obs.reportFragment={start:range.start,end:range.end,write:lastWrite.seq}
      lastWrite.through=Math.max(lastWrite.through ?? 0,range.end)
      if (!range.eof) continue
      obs.wholeRead=true
      if (paths.length===1) recordFullRead(c, paths[0], event.seq)
    }
    c.dirty.delete(path)
    if (c.blockerStreaks) {
      for (const [k,v] of Object.entries(c.blockerStreaks)) {
        if ((v.kind==='dirty' || v.kind==='unknown-write') && (v.target===path || v.target==='*' && !c.unknownWrite)) {
          clearResolvedBlocker(c, k)
        }
      }
    }
    if (!suite && read && c.uncertainPaths?.has(path)) {
      c.uncertainPaths.delete(path);c.unknownWrite=c.uncertainPaths.size>0
    }
    c.uncheckedWrites = 0
    if (!c.observedPaths.has(path)) { c.observedPaths.add(path); c.milestones++ }
    c.checks++
    c.lastCheck = event.seq
  }
}

export function finishAutomatic(c, text, actions) {
  const brief = text.trim()
  if (!actions && brief.length <= 512) {
    c.stalls = c.lastReply === brief ? c.stalls + 1 : 1
    c.lastReply = brief
  } else {
    c.lastReply = null
    c.stalls = 0
  }
}

// Track obligation-level denial streaks independently of unrelated reads or
// tool successes. Only evidence changes or resolution clear a blocker key.
export function recordBlockerDenial(c, blocker, seq = 0, limit = 2, callId = null) {
  if (!c || !blocker?.key) return { count: 0, exhausted: false }
  if (callId) {
    c.countedDenialIds ??= []
    if (c.countedDenialIds.includes(callId)) {
      const existingCount = c.blockerStreaks?.[blocker.key]?.count ?? 0
      return { count: existingCount, exhausted: existingCount >= limit, duplicate: true }
    }
    c.countedDenialIds.push(callId)
    if (c.countedDenialIds.length > 64) c.countedDenialIds.shift()
  }
  c.blockerStreaks ??= {}
  const existing = c.blockerStreaks[blocker.key]
  const count = existing ? existing.count + 1 : 1
  c.blockerStreaks[blocker.key] = {
    count,
    firstSeq: existing?.firstSeq ?? seq,
    lastSeq: seq,
    lastEpoch: inputEpoch(c),
    kind: blocker.kind,
    target: String(blocker.target ?? '').slice(0, 120),
    reasonCode: String(blocker.reasonCode ?? '').slice(0, 64),
    resolvable: blocker.resolvable !== false,
  }
  const keys = Object.keys(c.blockerStreaks)
  if (keys.length > 32) delete c.blockerStreaks[keys[0]]
  const exhausted = count >= limit
  if (exhausted) {
    c.exhaustedBlocker = {
      key: blocker.key,
      kind: blocker.kind,
      reasonCode: blocker.reasonCode,
      resolvable: blocker.resolvable !== false,
      count,
      message: String(blocker.message ?? '').slice(0, 240),
    }
  }
  return { count, exhausted }
}

export function isWorkspaceScratchPath(path) {
  if (typeof path !== 'string' || !path || path === '*') return false
  const norm = normalizeSlash(path)
  return /(?:^|\/)_(?:[^/]+\.(?:py|ps1|mjs|js|sh|txt|json|csv|log|tmp)|work\/)/i.test(norm)
}

function clearRemovedPath(c, path) {
  c.dirty.delete(path)
  c.artifacts.delete(path)
  if (c.fullReads) delete c.fullReads[path]
  if (c.uncertainPaths?.has(path)) {
    c.uncertainPaths.delete(path)
    c.unknownWrite = c.uncertainPaths.size > 0
  }
  if (c.blockerStreaks) {
    for (const [k, v] of Object.entries(c.blockerStreaks)) {
      if ((v.kind === 'dirty' || v.kind === 'unknown-write') && (v.target === path || (v.target === '*' && !c.unknownWrite))) {
        clearResolvedBlocker(c, k)
      }
    }
  }
  if (!c.dirty.size) c.uncheckedWrites = 0
}

export function clearBlockerForPath(c, path) {
  if (!c?.blockerStreaks) return
  for (const [k, v] of Object.entries(c.blockerStreaks)) {
    if ((v.kind === 'dirty' || v.kind === 'unknown-write') && (v.target === path || (v.target === '*' && !c.unknownWrite))) {
      clearResolvedBlocker(c, k)
    }
  }
}

export function clearResolvedBlocker(c, key) {
  if (!c?.blockerStreaks) return
  delete c.blockerStreaks[key]
  if (c.exhaustedBlocker?.key === key) c.exhaustedBlocker = null
}

// Clear cached full-read marker when a file is written or invalidated.
function invalidateFullRead(c, path) {
  if (!c?.fullReads) return
  const key = normalizePath(path, c.cwd)
  delete c.fullReads[key]
}

export function recordFullRead(c, path, seq) {
  if (!c || !path) return
  const key = normalizePath(path, c.cwd)
  c.fullReads ??= {}
  c.fullReads[key] = { seq, step: c.step, generation: c.generation, inputEpoch: inputEpoch(c), softWarned: 0 }
  const keys = Object.keys(c.fullReads)
  if (keys.length > 128) delete c.fullReads[keys[0]]
}

export function isCachedFullRead(c, call, args, { ttlSteps = 12, consume = false } = {}) {
  if (!c?.fullReads || !/^(?:read|read_file)$/.test(call.name)) return null
  if (args.offset != null && Number(args.offset) !== 1) return null
  if (args.limit != null) return null
  const rawPath = args.file_path ?? args.path ?? args.filePath
  if (typeof rawPath !== 'string' || !rawPath) return null
  const key = normalizePath(rawPath, c.cwd)
  if ([...c.dirty.keys()].some(p => p === '*' || sameTarget(p, key, c.cwd))) return null
  const entry = c.fullReads[key]
  if (!entry) return null
  // TTL expiry prevents stale blocking across long sessions.
  if (entry.step != null && c.step - entry.step > ttlSteps) {
    delete c.fullReads[key]
    return null
  }
  // Soft escape hatch: after 1 cached-read warning, allow a second explicit
  // insistence so a genuinely forgetful model is never forced into pwsh workarounds.
  if ((entry.softWarned ?? 0) >= 1) {
    if (consume) { entry.softWarned = 0; entry.step = c.step }
    return null
  }
  // Only valid if the file has not changed since the full read.
  const writeSeq = [...c.changedAt.entries()].find(([p]) => sameTarget(p, key, c.cwd))?.[1]
  if (writeSeq != null && writeSeq >= entry.seq) return null
  if (consume) entry.softWarned = (entry.softWarned ?? 0) + 1
  return { path: key, seq: entry.seq }
}

export function pauseReason(c, limit, activeBlockerKey = undefined) {
  const stop=disciplinePause(c)
  if (stop) return stop
  if (activeBlockerKey !== undefined) {
    if (activeBlockerKey && c.blockerStreaks?.[activeBlockerKey]?.count >= 2) {
      const entry = c.blockerStreaks[activeBlockerKey]
      return entry.resolvable === false ? 'unresolvable-debt' : 'blocker-exhausted'
    }
    if (c.exhaustedBlocker && c.exhaustedBlocker.key !== activeBlockerKey) c.exhaustedBlocker = null
  } else if (c.exhaustedBlocker && c.blockerStreaks?.[c.exhaustedBlocker.key]?.count >= 2) {
    return c.exhaustedBlocker.resolvable === false ? 'unresolvable-debt' : 'blocker-exhausted'
  }
  if (c.window.strategy >= 3) return 'no-progress'
  if (stalled(c)) return 'semantic-stall'
  if (c.denied >= limit) return 'repeated-denial'
  if (c.stalls >= limit) return 'unchanged-reply'
  if (c.repeats >= limit && c.calls.slice(-c.cycle).some(item => item.failed)) return 'failed-cycle'
  return null
}

export function completionDebt(c) {
  const tasks=c.open.length ? '尚有 ' + c.open.length + ' 个未结事项。对照实际交付校正 todo_write，先完成缺项。' : ''
  if (c.dirty.size) {
    const seqs = [...new Set([...c.dirty.values()].map(v => v.seq))].slice(0, 4)
    const pending=[...c.dirty.keys()].filter(path=>path!=='*' && path.length<=140).slice(0,3)
    const focus=pending.length ? '待核路径（数据）：'+JSON.stringify(pending)+'。' : ''
    const report=[...c.dirty.values()].some(w=>w.report) ? '报告须用原生 read 完整核对，测试不替代报告读回。' : ''
    return tasks+report+'修改后还缺 ' + c.dirty.size + ' 项独立观察（写入结果事件 ' + seqs.join(',') + '）。下一步单独读回受影响文件或运行相关测试，不能同批提交完成。'+focus+
      (c.dirty.size>6 ? '优先用获准的项目全套测试一次验证，不宜一次读取全部；无可用测试时按缺口分批核验。' : '')
  }
  return tasks
}

// One step before the write lock engages; re-exported from state-primitives.js.
// Delete duplicate definitions previously living in controller.js.

export function denyTool(c, exec, graph, rules) {
  if (graph?.nodes.length || graph?.error) {
    const args=argsOf(exec)
    const suite=shells.test(exec.name) && (invocation(String(args.command ?? args.cmd ?? '')) || extractWrappedTest(String(args.command ?? args.cmd ?? '')))
    const paths=isWrite(exec.name,args) ? (shellMutation(exec.name,args)?.paths.map(p=>normalizePath(p,c.cwd)) ?? targets(args,c.cwd)) : []
    const reason=stageGate(c,graph,suite,paths)
    if (reason) return reason
  }
  if (rules && !rules.refresh && /^(?:read|read_file)$/.test(exec.name)) {
    const cached = isCachedFullRead(c, exec, argsOf(exec), { consume: true })
    if (cached) {
      return '[continuous:cached-read] ' + cached.path + ' 自 E' + cached.seq + ' 完整读回后未修改，无需重读；直接基于已有内容推进下一步。'
    }
  }
  if (mustObserve(c) && isWrite(exec.name,exec.arguments)) {
    const first = c.dirty.entries().next().value
    const seq = first[1].seq
    const pending = [...c.dirty.keys()].filter(p => p !== '*' && p.length <= 140).slice(0, 3)
    const targetHint = pending.length ? '待核路径：' + JSON.stringify(pending) + '；' : ''
    const through = first[1].through
    const readHint = through > 0
      ? `此前仅读到第 ${through} 行，请不带 limit 或从 offset=${through + 1} 读至文件末尾 EOF`
      : '请用 read 完整读至文件末尾 EOF（勿设过小 limit）或运行获准检查'
    return '[continuous:observe] 已连续积压修改（W' + seq + '），' + targetHint + readHint + '；若临时文件已删除可直接忽略/读回确认。'
  }
  if (exec.name === 'update_goal' && exec.arguments?.action === 'complete') {
    const reason = completionDebt(c)
    if (reason) return '[continuous:verify] ' + reason
  }
  if (c.cycle && c.repeats >= 2 && !admin.test(exec.name)) {
    const next = c.calls.at(-c.cycle)
    if (next.failed && next.signature === signature(exec.name, exec.arguments ?? {})) {
      return '[continuous:retry] 相同输入已重复失败。先查依赖或改输入；必要时报告具体阻塞。'
    }
  }
}

function phaseOf(c) {
  if (c.semantic?.count>=3 || c.denied || c.stalls >= 2 || c.repeats >= 2) return 'recover'
  if (c.dirty.size || c.failedSuites.size) return 'verify'
  if (c.open.length) return 'execute'
  if (c.observations) return 'challenge'
  return 'inspect'
}

export function managedSteps(c) {
  return c.autoSteps-(c.directGoalSteps ?? 0)+(c.continuationSteps ?? 0)
}

export function recordSubagentMilestone(c, childId) {
  if (!c || !childId) return false
  c.subagentMilestones ??= new Set()
  if (c.subagentMilestones.has(childId)) return false
  c.subagentMilestones.add(childId)
  c.milestones++
  return true
}

export function resolveUnknownWritePaths(c, changedPaths, eventSeq) {
  if (!c || !Array.isArray(changedPaths) || !changedPaths.length) return false
  let resolved = false
  if (c.dirty.has('*')) {
    const meta = c.dirty.get('*')
    c.dirty.delete('*')
    for (const rel of changedPaths) {
      const p = normalizePath(rel, c.cwd)
      if (!p) continue
      c.changedAt.set(p, eventSeq)
      c.artifacts.add(p)
      c.dirty.set(p, { ...meta, writeKind: 'edit' })
      resolved = true
    }
  }
  if (resolved && c.uncertainPaths?.has('*')) {
    c.uncertainPaths.delete('*')
    for (const rel of changedPaths) {
      const p = normalizePath(rel, c.cwd)
      if (p) c.uncertainPaths.add(p)
    }
    c.unknownWrite = c.uncertainPaths.size > 0
  }
  return resolved
}

export function pollThrottleHint(c) {
  const nowMs = Date.now()
  if (Array.isArray(c.pollLog)) {
    const recent = c.pollLog.filter(x => nowMs - x.t <= 60_000)
    if (recent.length >= 3) {
      return `提示：60秒内已重复调用 ${recent.length} 次 list_agents/wait_agent，建议拉长等待超时或汇总已有结果，减少无效上下文重读。`
    }
  }
  if (Array.isArray(c.shellProbeLog)) {
    const recent = c.shellProbeLog.filter(x => nowMs - x.t <= 60_000)
    const counts = new Map()
    for (const item of recent) counts.set(item.sig, (counts.get(item.sig) ?? 0) + 1)
    for (const n of counts.values()) {
      if (n >= 2) {
        return `提示：60秒内已重复执行 ${n} 次相同只读 shell 探针，优先复用已有输出或一次性导出到文件分析。`
      }
    }
  }
  return ''
}

export function progressOf(c) {
  return {
    phase: phaseOf(c), steps: c.steps, automaticSteps: c.autoSteps, managedSteps: managedSteps(c), continuationSteps:c.continuationSteps ?? 0, actions: c.attempts,
    errors: c.errors, observations: c.observations, edits: c.generation, pendingChecks: c.dirty.size, dirtyCount: c.dirty.size,
    failedChecks: c.failedSuites.size, suiteObserved: c.lastSuite === inputEpoch(c), checks: c.checks, lastCheckSeq: c.lastCheck, todoTotal: c.total, todoOpen: c.open.length,
    repeatedCalls: c.repeats, cycleWidth: c.cycle, identicalReplies: c.stalls, denials: c.denied,
  }
}
