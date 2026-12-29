import { localPath } from './inference.js'
import { basename, relative, resolve } from 'node:path'
import { activeText } from './contract.js'
import { inputEpoch, invocation } from './checks.js'
import { taskRules } from './governor.js'
import { stageView } from './stages.js'

// A transport event can prove execution, never coverage or a semantic claim.
// Require a whole, unqualified message and exact (runner, arguments) credit.
function commandRows(state) {
  const rows=[]
  const c=state.control
  for (const request of state.requests) {
    const m=/^(?:请|必须|务必)?(?:运行|执行)\s*\x60([^\x60]+)\x60[。.]?$/.exec(activeText(request).trim())
    if (!m) continue
    const suite=invocation(m[1])
    const proof=c.testProofs?.['U'+request.seq+':1']
    if (suite?.test && !suite.args && proof?.runner===suite.runner && proof.generation===inputEpoch(c) &&
        c.testGeneration===inputEpoch(c) && proof.seq>request.seq) {
      rows.push({id:'U'+request.seq,tool:suite.runner,seq:proof.seq,origin:'executor'})
    }
  }
  return rows
}

// The key binds both the file incarnation and all declared upstream events.
// Unknown paths, ambiguous aliases and metadata-only identities stay in review.
function identities(state,targets) {
  const c=state.control, graph=taskRules(state).graph
  const done=stageView(c,graph).done
  const files=new Map()
  const local=path=>relative(c.cwd,resolve(c.cwd,path))
  for (const [path,v] of c.versions) {
    const key=local(path)
    files.set(key,files.has(key) ? null : v)
  }
  const keys=new Map()
  for (const path of targets) {
    if (c.linksUncertain) continue
    const module=c.modules?.find(r=>r.path===localPath(c,path))
    if (module?.affected!=null && !module.checked) continue
    const v=files.get(path)
    if (!v?.stamp || !/^[a-f0-9]{64}$/.test(v.content)) continue
    const ancestors=new Set(graph.nodes.filter(n=>n.kind!=='run' && local(n.value)===path))
    for (const n of ancestors) for (const id of n.needs) ancestors.add(graph.byId.get(id))
    if ([...ancestors].some(n=>!done.has(n.id))) continue
    keys.set(path,JSON.stringify([v.content,v.stamp,v.write,module?.affected,...[...ancestors].map(n=>done.get(n.id).seq)]))
  }
  return keys
}

export function selectReview(state,rec,goal,repairs,targets,enabled) {
  const coverage=enabled ? commandRows(state) : []
  const keys=enabled && targets.length>1 ? identities(state,targets) : new Map()
  const cache=rec.reviewAnchors
  const scope={goal,revision:state.requests.length,cwd:state.control.cwd}
  const mentions=path=>repairs?.toLowerCase().includes(basename(path).toLowerCase())
  const scoped=repairs && repairs.split('\n').every(line=>targets.some(path=>line.toLowerCase().includes(basename(path).toLowerCase())))
  if (enabled && cache && !rec.reviewDirty && scoped &&
      Object.keys(scope).every(key=>cache[key]===scope[key])) {
    for (const [i,path] of targets.entries()) {
      const old=cache.rows.get(path)
      if (!mentions(path) && old && keys.get(path)===old.key) {
        coverage.push({...old.source,id:'P'+(i+1),origin:'prior'})
      }
    }
  }
  return {keys,scope,coverage,skip:new Set(coverage.map(row=>row.id))}
}

// Promote passed pages only when a later page explicitly requests rework.
// Never persist content, prior verdicts or citations into a new reviewer prompt.
export function rememberReview(rec,plan) {
  const rows=new Map()
  for (const row of plan.coverage) {
    if (!/^P\d+$/.test(row.id) || !row.reviewer || row.seq==null) continue
    const path=plan.targets[Number(row.id.slice(1))-1]
    const key=plan.selection.keys.get(path)
    if (key) rows.set(path,{key,source:row})
  }
  rec.reviewAnchors={...plan.selection.scope,rows}
}

// A page receipt is useful only when every file still has the same native
// identity and upstream witnesses. No quotes, reviewer prose or PASS flag.
function pageScope(plan,state,goal) {
  if (!plan.targets.length || !state.usedTools || !Number.isSafeInteger(state.reportSeq)) return
  const files=plan.targets.map(path=>[path,plan.selection.keys.get(path) ?? null])
  return {
    id:goal.id, revision:goal.revision, request:state.requests.at(-1)?.seq,
    generation:state.control.generation, report:state.reportSeq, test:state.control.testSeq,
    files,
    // Keep the original page map across a partial restore. The live pages may
    // omit stable P rows, but their source locations must remain addressable
    // if this review is interrupted again.
    pages:plan.checkpointPages ?? plan.pages.map(page=>page.map(row=>row.id)),
  }
}

export function pageReceipt(plan,state,goal) {
  const scope=pageScope(plan,state,goal)
  const index=scope && (plan.pageOrigins?.[plan.index] ?? plan.index)
  if (!scope || !index || index>=scope.pages.length) return
  const allKnown=scope.files.every(([,key])=>key!=null)
  const passed=new Set(scope.pages.slice(0,index).flat())
  const rows=plan.coverage.filter(r=>passed.has(r.id) && (allKnown || /^P\d+$/.test(r.id)))
  const valid=rows.filter(r=>{
    if (!r.reviewer || !Number.isSafeInteger(r.seq)) return false
    if (!/^P\d+$/.test(r.id)) return allKnown
    const path=plan.targets[Number(r.id.slice(1))-1]
    return !!path && plan.selection.keys.has(path)
  })
  if (!valid.length) return
  return {scope,index,rows:valid.map(row=>({...row,page:scope.pages.findIndex(page=>page.includes(row.id))}))}
}

export function restorePages(plan,state,goal,rec) {
  const old=rec.pageReceipt
  if (!old || rec.reviewDirty || !Number.isInteger(old.index) ||
      old.index<=0 || old.index>=plan.pages.length || !Array.isArray(old.rows)) return
  const scope=pageScope(plan,state,goal)
  if (!scope || !old.scope || old.scope.id!==scope.id || old.scope.revision!==scope.revision ||
      old.scope.request!==scope.request || old.scope.generation!==scope.generation ||
      old.scope.report!==scope.report || old.scope.test!==scope.test ||
      JSON.stringify(old.scope.pages)!==JSON.stringify(scope.pages)) return
  if (!Array.isArray(old.scope.files) || old.scope.files.length!==scope.files.length ||
      old.scope.files.some((pair,i)=>!Array.isArray(pair) || pair.length!==2 || pair[0]!==scope.files[i][0])) return
  const current=new Map(scope.files)
  const stable=(old.scope.files ?? []).filter(([,key])=>key!=null)
  if (stable.some(([path,key])=>current.get(path)!==key)) return
  const allKnown=stable.length===scope.files.length
  const expected=allKnown ? scope.pages.slice(0,old.index).flat() : null
  if (allKnown && (old.rows.length!==expected.length || old.rows.some((r,i)=>r?.id!==expected[i]))) return
  if (!allKnown && old.rows.some(r=>!/^P\d+$/.test(r?.id ?? '') || !Number.isInteger(r.page) || r.page<0 || r.page>=old.index || !scope.pages[r.page].includes(r.id))) return
  if (old.rows.some(r=>typeof r.reviewer!=='string' || !r.reviewer || !Number.isSafeInteger(r.seq) || r.seq<0 ||
      !/^(?:read|read_file|read_image|view_image|grep|glob|pwsh|bash|web_fetch|web_search|lsp)$/.test(r.tool))) return
  const rows=allKnown ? old.rows : old.rows.filter(r=>{
    const path=plan.targets[Number(r.id.slice(1))-1]
    return path && current.get(path)!=null && current.get(path)===old.scope.files[Number(r.id.slice(1))-1]?.[1]
  })
  if (!rows.length) return
  const seen=new Set(plan.coverage.map(r=>r.id))
  for (const {id,seq,reviewer,tool,lines,anchor} of rows) {
    if (seen.has(id)) continue
    plan.coverage.push({id,seq,reviewer,tool,origin:'checkpoint',
      ...(anchor==='empty'?{anchor}:{}),
      ...(Array.isArray(lines) && lines.length===2 && lines.every(Number.isSafeInteger)?{lines}:{})})
    seen.add(id)
  }
  if (allKnown) {
    plan.checkpointPages=scope.pages
    plan.pageOrigins=scope.pages.map((_,i)=>i)
    plan.index=old.index
    return
  }
  plan.checkpointPages=scope.pages
  plan.pageOrigins=scope.pages.map((_,i)=>i)
  const restored=new Set(rows.map(r=>r.id))
  for(let i=0;i<Math.min(old.index,plan.pages.length);i++) {
    plan.pages[i]=plan.pages[i].filter(row=>!restored.has(row.id))
  }
  const keep=plan.pages.map((page,i)=>({page,origin:plan.pageOrigins[i]})).filter(row=>row.page.length)
  plan.pages=keep.map(row=>row.page)
  plan.pageOrigins=keep.map(row=>row.origin)
  plan.index=0
}
