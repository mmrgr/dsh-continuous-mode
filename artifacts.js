import { resetDiscipline } from './discipline.js'
import { forgetPaths, factSummary } from './facts.js'
import { localPath, linkRisk } from './inference.js'
import { taskRules } from './governor.js'
import { invalidatePaths, stageView } from './stages.js'
import { advanceVersion, inputEpoch } from './checks.js'
import { canonicalPath } from './paths.js'
import { statSync, realpathSync, readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep, join } from 'node:path'
import { createHash } from 'node:crypto'

function within(root, path) {
  const local = relative(root,path)
  return !!local && !isAbsolute(local) && local !== '..' && !local.startsWith('..'+sep)
}

// Sync only at tool/step boundaries: no file content is ever exposed to an
// agent here. Reuse unchanged stat identities between verification boundaries.
function version(root, name, previous, verify, metadataOnly=false) {
  const path = resolve(root,name)
  if (!within(root,path)) return null
  try {
    const target = realpathSync(path)
    if (!within(realpathSync(root), target)) return null
    const st = statSync(target,{bigint:true})
    if (!st.isFile()) return null
    const stamp = [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':')
    if (metadataOnly) return {stamp}
    if (!verify && previous?.stamp === stamp) return previous
    const content = st.size <= 8*1024*1024
      ? createHash('sha256').update(readFileSync(target)).digest('hex') : 'metadata:'+stamp
    return { stamp,content }
  } catch (e) {
    return e.code === 'ENOENT' ? { stamp:'missing', content:'missing' } : null
  }
}

export function checkArtifacts(state, verify=false, resample=false) {
  const c = state.control
  if (!c.cwd || !isAbsolute(c.cwd)) return []
  // Read-only observations are not edits. Monitor metadata of files the
  // agent actually read, never follow a path just because an import named it.
  const reads=c.facts?.files.filter(r=>r.read!=null) ?? []
  if (!c.changedAt.size && !reads.length) return []
  // Searches and pure text steps do not warrant stat'ing every artifact.
  // Completion and both sides of review always revalidate all contents.
  const checkAll=verify || resample || c.sampledGeneration!==c.generation || c.sampledTest!==c.testSeq
  if (!checkAll && c.sampledRead===c.lastFactRead) return []
  const changed = []
  if (reads.length) {
    const edited=checkAll ? new Set([...c.changedAt.keys()].map(p=>localPath(c,p) || canonicalPath(c.cwd,p))) : null
    for (const row of reads) {
      if (!verify && !resample && row.stamp!=null) continue
      if (row.write!=null || (edited ? edited.has(row.path) : c.changedAt.has(row.path))) continue
      const stamp=version(c.cwd,row.path,null,false,true)?.stamp ?? 'unknown'
      if (row.stamp!=null && stamp!==row.stamp) {
        changed.push(row.path)
        advanceVersion(c)
        c.invalidations++
        forgetPaths(c,[row.path])
      } else row.stamp=stamp
    }
  }
  c.sampledRead=c.lastFactRead
  if (!checkAll) return changed
  for (const [path,write] of c.changedAt) {
    const prior = c.versions.get(path)
    const current = version(c.cwd,path,prior,verify)
    if (!current || (current === prior && write === prior.write)) continue
    if (current.stamp === 'missing' && prior && prior.stamp && prior.stamp !== 'missing') {
      // A previously real file that no longer exists on disk (e.g. cleaned
      // up helper scripts) must never remain locked in dirty / re-dirtied.
      if (c.dirty.has(path)) {
        c.dirty.delete(path)
        if (!c.dirty.size) c.uncheckedWrites = 0
      }
      c.artifacts.delete(path)
      if (c.uncertainPaths?.has(path)) {
        c.uncertainPaths.delete(path)
        c.unknownWrite = c.uncertainPaths.size > 0
      }
      if (c.fullReads) delete c.fullReads[path]
      if (c.blockerStreaks) {
        for (const [k, v] of Object.entries(c.blockerStreaks)) {
          if ((v.kind === 'dirty' || v.kind === 'unknown-write') && v.target === path) {
            delete c.blockerStreaks[k]
            if (c.exhaustedBlocker?.key === k) c.exhaustedBlocker = null
          }
        }
      }
      c.versions.set(path,{ write, content:'missing', stamp:'missing' })
      continue
    }
    if (prior && prior.write === write && prior.content !== current?.content) {
      changed.push(path)
      c.dirty.set(path,{step:c.step-1,seq:write})
      if (c.fullReads) delete c.fullReads[path]
      c.invalidations++
      advanceVersion(c)
      forgetPaths(c,[path])
      invalidatePaths(c,taskRules(state).graph,[path])
    }
    c.versions.set(path,{ write, content:current?.content, stamp:current?.stamp })
  }
  for (const path of [...c.dirty.keys()]) {
    if (path === '*' || c.changedAt.has(path)) continue
    const prior = c.versions.get(path)
    if (!prior || prior.stamp === 'missing') continue
    const cur = version(c.cwd, path, prior, false, true)
    if (cur?.stamp === 'missing') {
      c.dirty.delete(path)
      c.artifacts.delete(path)
      if (c.uncertainPaths?.has(path)) {
        c.uncertainPaths.delete(path)
        c.unknownWrite = c.uncertainPaths.size > 0
      }
      if (c.fullReads) delete c.fullReads[path]
      if (!c.dirty.size) c.uncheckedWrites = 0
      c.versions.set(path, { ...prior, content: 'missing', stamp: 'missing' })
    }
  }
  if (changed.length) resetDiscipline(c)
  c.sampledGeneration = c.generation
  c.sampledTest = c.testSeq
  return changed
}

// Lightweight stat-only snapshot of root + 1st-level subdirectories (<=200 files)
// to resolve unknown shell script outputs (e.g. python generating report.docx).
const IGNORED_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.pytest_cache'])
export function captureWorkspaceSnapshot(cwd, maxEntries = 200) {
  const snap = new Map()
  if (!cwd || !isAbsolute(cwd)) return snap
  const scan = (dir, depth) => {
    if (snap.size >= maxEntries) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (snap.size >= maxEntries) break
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (depth === 0 && !IGNORED_DIRS.has(ent.name)) scan(full, 1)
      } else if (ent.isFile()) {
        try {
          const st = statSync(full)
          const rel = relative(cwd, full).replaceAll('\\', '/')
          snap.set(rel, `${st.size}:${Math.floor(st.mtimeMs)}`)
        } catch {}
      }
    }
  }
  scan(cwd, 0)
  return snap
}

export function diffWorkspaceSnapshot(cwd, before, maxEntries = 200) {
  if (!before || !(before instanceof Map)) return []
  const after = captureWorkspaceSnapshot(cwd, maxEntries)
  const changed = []
  for (const [rel, stamp] of after.entries()) {
    if (before.get(rel) !== stamp) changed.push(rel)
  }
  return changed
}

export function evidencePacket(state) {
  const c = state.control
  const graph=taskRules(state).graph
  const outcomes=factSummary(c)
  const risk=linkRisk(c)
  return {
    ...(outcomes.length ? {outcomes} : {}),
    ...(risk.length ? {inspectDependents:risk.slice(0,6).map(r=>r.path)} : {}),
    ...(graph.nodes.length ? {stages:[...stageView(c,graph).done].map(([id,p])=>({id,event:p.seq,write:p.write}))} : {}),
    revision:state.requests.length, generation:c.generation, invalidations:c.invalidations,
    fullSuite: c.completeSuiteEpoch===inputEpoch(c) && c.facts?.suites.some(r=>r.seq===c.testSeq && r.passed && r.count>0),
    inputGeneration:inputEpoch(c), successfulTestEvent:c.testGeneration === inputEpoch(c) ? c.testSeq : null,
    requiredChecks:Object.entries(c.testProofs ?? {}).filter(([,p])=>p.generation===inputEpoch(c))
      .map(([id,p])=>({id,runner:p.runner,event:p.seq})),
    failedChecks:[...c.failedSuites.values()].map(x=>'F'+x.seq),
    unobserved:c.dirty.size,
    scope:'Only HOST outcomes support test claims and counts, not coverage. No outcomes: omit pass claims.',
  }
}

