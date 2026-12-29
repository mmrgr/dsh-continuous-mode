import { split, expand, removeParts } from './segments.js'
import { presentationOnly } from './planner.js'
import { mkdir, readFile, rename, writeFile, appendFile, unlink, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { inputEpoch } from './checks.js'
import { validateProjection } from './facts.js'
import { recordReport, quarantineTodos } from './memory.js'
import { stageView } from './stages.js'
import { runtimeStatus, taskRules } from './governor.js'

// The host is the append-only raw tool log. Keep an independent, bounded
// recovery projection at safe boundaries. Do not serialize tool inputs/results.
const maps = ['dirty','versions','changedAt','failedSuites']
const sets = ['artifacts','verifiedPaths','observedPaths','uncertainPaths']

function checkpoint(state) {
  const { session, brief, rules, ...body } = state
  const control = { ...state.control, calls: [], repeats:0, cycle:0, lastReply:null }
  // A tool-backed task resumes from typed claims, not a free-form model
  // summary. Keep the actual text when it is itself the deliverable.
  if (state.usedTools) body.report=''
  body.projectionVersion=2
  body.requests=state.requests.map(item=>{
    if (!item.clauses.some(x=>x.supersededBy!=null)) return item
    let text=''
    const clauses=item.clauses.map(row=>{
      const start=text.length
      if (row.supersededBy==null) text+=item.text.slice(row.start,row.end)
      const next={...row,start,end:text.length}
      text+='；'
      return next
    })
    return {...item,text,clauses}
  })
  for (const key of [...maps,...sets]) control[key] = [...control[key]]
  return { ...body, control, turn:{ ...state.turn, calls:[] } }
}

function restore(data) {
  const c = data.control
  if (c && c.uncertainPaths===undefined) c.uncertainPaths=c.unknownWrite?['*']:[]
  const seq = value => Number.isSafeInteger(value) && value>=0 && value<data.cursor
  if (!Number.isSafeInteger(data.cursor) || data.cursor < 0 || !Array.isArray(data.requests) ||
      !c?.window || !c.usage?.total || !Number.isSafeInteger(c.generation) ||
      ![...maps,...sets].every(key=>Array.isArray(c[key])) ||
      !data.requests.every(r=>seq(r.seq) && typeof r.text==='string' && Array.isArray(r.clauses))) {
    throw Error('invalid checkpoint')
  }
  // 3.0 can prove a prior invocation, but does not say which user-named
  // requirements it met. Keep the old usage and debt; do not invent credits.
  if (!Number.isSafeInteger(inputEpoch(c)) || inputEpoch(c)<0 || inputEpoch(c)>c.generation)
    throw Error('invalid checkpoint: input epoch')
  if(c.completeSuiteEpoch!=null && c.completeSuiteEpoch!==-1 &&
      (c.completeSuiteEpoch!==inputEpoch(c) || c.testGeneration!==inputEpoch(c) ||
       !c.facts?.suites?.some(r=>r.seq===c.testSeq && r.passed && r.count>0))) c.completeSuiteEpoch=-1
  if (c.testProofs === undefined) c.testProofs={}
  if (!c.testProofs || typeof c.testProofs !== 'object' || Array.isArray(c.testProofs) ||
      !Object.entries(c.testProofs).every(([id,p])=>/^U\d+:\d+$/.test(id) &&
        seq(p?.seq) && p.generation===inputEpoch(c) && typeof p.runner==='string')) {
    throw Error('invalid checkpoint: test proofs')
  }
  if (c.stageProofs !== undefined) {
    const graph=taskRules(data).graph
    const step=n=>Number.isSafeInteger(n) && n>=0 && n<c.step
    const valid=(n,p)=>seq(p?.seq) && step(p.step) &&
      (n.kind==='make' ? (p.pending===true || (seq(p.write) && p.write<p.seq && step(p.start) && p.start<p.step))
        : !p.pending && p.start==null && p.write==null)
    if (!c.stageProofs || typeof c.stageProofs!=='object' || Array.isArray(c.stageProofs) ||
        !Object.entries(c.stageProofs).every(([k,p])=>{
          const n=graph.nodes.find(node=>node.key===k)
          return n && valid(n,p)
        })) throw Error('invalid checkpoint: stage proofs')
    const {done}=stageView(c,graph)
    for (const n of graph.nodes) {
      const p=c.stageProofs[n.key]
      if (p && (!p.pending && !done.has(n.id) || !n.needs.every(id=>done.get(id)?.step < (p.start ?? p.step)))) {
        throw Error('invalid checkpoint: stage order')
      }
    }
  }
  if (c.semantic && (!['empty','permission','unavailable','planning','churn','failing'].includes(c.semantic.kind) ||
      !Number.isSafeInteger(c.semantic.count) || c.semantic.count<1)) throw Error('invalid checkpoint: stall')
  validateProjection(c,data.cursor,data.requests.length,data.requests.findLast(r=>!presentationOnly(r.text))?.seq ?? -1)
  // Mark suspicious legacy percentage-only obligations (v4.0 parser bug:
  // RSS/data % extracted as suite pass rate) for re-verification instead of
  // locking tasks permanently. Never clear genuine contradictions.
  if (Array.isArray(c.obligations)) {
    for (const o of c.obligations) {
      if ((o.parserVersion ?? 0) < 2 && o.claim?.kind==='suite' &&
          o.claim.percent!=null && o.claim.runner==null && o.claim.count==null && o.claim.total==null) {
        o.needsReverify=true
      }
    }
  }
  if (!data.projectionVersion) {
    quarantineTodos(c,true)
    if (data.usedTools && data.report) {
      recordReport(c,data.report,data.cursor-1)
      data.report=''
    }
    c.lastReply=null
  } else quarantineTodos(c)
  if (data.projectionVersion!==2) c.window.start=c.usage.total.input+c.usage.total.output
  c.uncheckedWrites ??= 0
  for (const key of maps) c[key] = new Map(c[key])
  for (const key of sets) c[key] = new Set(c[key])
  data.turn.calls = new Map()
  return data
}

function base(dir,id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('invalid checkpoint ID')
  return join(dir,'v3',id)
}

export async function loadCheckpoint(dir, rec, saved, sessionId) {
  if (!saved.runtimeId) return
  rec.runtimeId = saved.runtimeId
  const data = JSON.parse(await readFile(base(dir,rec.runtimeId)+'.json','utf8'))
  await expand(base(dir,rec.runtimeId),data,rec)
  if (data.version !== 3 || data.sessionId !== sessionId || data.start !== rec.startedAt ||
      data.work.cursor < saved.checkpointSeq) throw Error('checkpoint does not match session')
  rec.checkpoint = restore(data.work)
  rec.checkpointSeq = data.work.cursor
  rec.reviewUsage = data.reviewUsage
  if (data.pageReceipt) rec.pageReceipt=data.pageReceipt
  if (data.reviewStats) {
    const {failures,consecutive,spent,done,pages}=data.reviewStats
    if (![failures,consecutive,spent,done,pages].every(n=>Number.isSafeInteger(n) && n>=0) ||
        consecutive>failures || spent>failures || done>pages) throw Error('invalid review counters')
    rec.reviewStats=data.reviewStats
  }
  if (data.reworkDigest && data.reworkDigest === rec.reworkDigest) rec.reworkDraft = data.reworkDraft
  if (data.pendingReview) rec.uncertainReview = true
}

// Called only from the service's serial writer; the pointer in state.json is
// published after the checkpoint. A crash between renames leaves a newer tail.
export async function saveCheckpoint(dir, rec, saved, sessionId) {
  const state = rec.work
  if (state && !state.inStep && !state.turn.calls.size && !state.gap && !rec.storageError) {
    rec.runtimeId ??= randomUUID()
    const file = base(dir,rec.runtimeId)
    const stamp = [state.cursor,rec.reviewUsage?.total.calls,rec.reviewUsage?.total.total,rec.reworkDigest,
      rec.pendingReview,rec.resumedAtSeq,state.control.invalidations,rec.pauseReason,rec.reviewing,JSON.stringify(rec.reviewStats),rec.pageReceipt?.index].join(':')
    if (stamp !== rec.savedStamp) {
      const snapshot = { version:3, sessionId, start:rec.startedAt, work:checkpoint(state),
        reviewUsage:rec.reviewUsage, reviewStats:rec.reviewStats, pageReceipt:rec.pageReceipt,
        pendingReview:rec.pendingReview || rec.uncertainReview,
        reworkDraft:rec.reworkDraft, reworkDigest:rec.reworkDigest }
      const entry = { cursor:state.cursor, ...runtimeStatus(state), work:state.control.usage.total.total,
        review:rec.reviewUsage?.total.total ?? 0, reason:rec.pauseReason, phase:rec.phase }
      const stable=structuredClone(snapshot)
      await mkdir(join(dir,'v3'),{recursive:true,mode:0o700})
      const commit=await split(file,stable,rec)
      const payload=JSON.stringify(stable)
      const tmp = file+'.'+randomUUID()+'.tmp'
      await writeFile(tmp,payload,{mode:0o600,flush:true})
      await rename(tmp,file+'.json')
      await commit()
      await appendFile(file+'.jsonl',JSON.stringify(entry)+'\n',{mode:0o600})
      // Cap decision-log growth at ~2 MB by keeping the latest 1 MB tail.
      try {
        const st = await stat(file+'.jsonl')
        if (st.size > 2 * 1024 * 1024) {
          const text = await readFile(file+'.jsonl', 'utf8')
          const cut = text.indexOf('\n', text.length - 1024 * 1024)
          if (cut > 0) await writeFile(file+'.jsonl', text.slice(cut + 1), { mode: 0o600 })
        }
      } catch {}
      rec.savedStamp = stamp
      rec.checkpointSeq = entry.cursor
    }
  }
  if (rec.runtimeId && rec.checkpointSeq != null) {
    saved.runtimeId = rec.runtimeId
    saved.checkpointSeq = rec.checkpointSeq
  }
}

export async function retireCheckpoint(dir,id) {
  // Only the non-text decision log survives a normal stop.
  await removeParts(base(dir,id))
  await unlink(base(dir,id)+'.json').catch(e=>{ if (e.code !== 'ENOENT') throw e })
}

