import { relative, resolve, normalize } from 'node:path'
import { flowOf, wireFlows } from './inference.js'
import { invocation } from './checks.js'

// Parse only explicit contracts; never derive permissions from the assistant's plan.
const explicit = /^阶段\s*([\p{L}\d_-]{1,32}?)(?:\s*依赖\s*([\p{L}\d_,，、 -]+))?\s*[:：]\s*(生成|读回|运行)\s*\x60([^\x60]+)\x60$/u
const verbs = {生成:'make',读回:'read',运行:'run'}
const sameSuite = (a,b) => a && b && a.runner===b.runner && a.args===b.args
const sameFile = (c,a,b) => a===b || (!!c.cwd && relative(resolve(c.cwd,a),resolve(c.cwd,b))==='')
const failure = error => ({nodes:[],error:'阶段约束'+error+'，请用户更正阶段定义后继续。'})

export function compileStages(requests) {
  const byId = new Map(), flows=[]
  for (const r of requests) for (const clause of r.clauses) {
    if (clause.supersededBy != null) continue
    const line = r.text.slice(clause.start,clause.end).replace(/^(?:替换|更正|replace)\s*U\d+(?:\.\d+)?\s*[:：]\s*/i,'')
    const flow=flowOf(line,clause.id)
    if (flow) {flows.push(flow);continue}
    const m = explicit.exec(line)
    if (m) {
      const [,id,deps,verb,value] = m
      const suite = verb==='运行' && invocation(value)
      if (byId.has(id)) return failure('重名：'+id)
      if (!value.trim() || (verb==='运行' && !suite)) return failure('不支持该操作：'+id)
      byId.set(id,{id,key:clause.id,kind:verbs[verb],value,suite,needs:deps?.split(/\s*[,，、]\s*/).map(x=>x.trim()) ?? []})
    } else if (/^阶段\s*[\p{L}\d_-]+\s*依赖.*[:：]/u.test(line) || /^阶段\s*[\p{L}\d_-]+\s*[:：]\s*(?:生成|读回|运行)\s*\x60/u.test(line)) {
      return failure('格式错误')
    } else if (/^(?:请|必须|务必)?先(?:运行|执行)/.test(line)) {
      const parts=line.replace(/^(?:请|必须|务必)?先(?:运行|执行)\s*/,'')
        .split(/\s*[,，]?\s*(?:然后|随后|最后|再)(?:运行|执行)?\s*/)
      const suites=parts.map(x=>invocation(x.trim().replace(/^\x60([^\x60]+)\x60$/,'$1')))
      if (parts.length<2 || parts.some(x=>/[和或，,]|(?:\s(?:and|or)\s)/i.test(x)) ||
          suites.some(s=>!s || /[\u3400-\u9fff]/.test(s.args))) continue
      const prefix=clause.id+':'
      suites.forEach((suite,i)=>{
        const id=prefix+(i+1)
        byId.set(id,{id,key:id,kind:'run',suite,value:parts[i],needs:i ? [prefix+i] : [],natural:true})
      })
    }
    if (byId.size>128) return failure('超过 128 项')
  }
  const problem=wireFlows(byId,flows)
  if (problem) return failure(problem)
  if (byId.size>128) return failure('超过 128 项')
  const nodes=[]
  const pending=new Set(byId.values())
  for (const node of pending) {
    node.after=[]
    if (node.needs.some(id=>!byId.has(id))) return failure('缺前置：'+node.id)
  }
  while (pending.size) {
    const before=pending.size
    for (const n of pending) {
      if (n.needs.some(id=>pending.has(byId.get(id)))) continue
      for (const id of n.needs) byId.get(id).after.push(n)
      nodes.push(n)
      pending.delete(n)
    }
    if (before===pending.size) return failure('存在循环')
  }
  // In-place transitions need a historical snapshot of the previous input.
  // Do not issue an impossible action that would invalidate its own precondition.
  for (const n of nodes) if (n.kind==='make' && n.needs.length) {
    const upstream=new Set(n.needs)
    for (const id of upstream) {
      const p=byId.get(id)
      if (p.kind!=='run' && normalize(p.value)===normalize(n.value)) return failure('不能覆盖自身前置文件：'+n.id)
      for (const parent of p.needs) upstream.add(parent)
    }
  }
  return {nodes,byId}
}

function revoke(c,n) {
  const pending=new Set([n])
  for (const node of pending) {
    if (c.stageProofs) delete c.stageProofs[node.key]
    for (const child of node.after) pending.add(child)
  }
}

// A proof is only valid while the actual prerequisite proof precedes its first event.
export function stageView(c,g) {
  const done=new Map(), ready=[]
  for (const n of g.nodes) {
    if (!n.needs.every(id=>done.has(id))) continue
    const p=c.stageProofs?.[n.key]
    if (p && !p.pending && n.needs.every(id=>done.get(id).step < (p.start ?? p.step))) done.set(n.id,p)
    else ready.push(n)
  }
  const next=ready.sort((a,b)=>b.after.length-a.after.length)[0]
  if (!next) return {done,action:g.error ?? ''}
  const pending=c.stageProofs?.[next.key]?.pending
  const verb=next.kind==='run'?'单独运行':next.kind==='read'||pending?'单独读回':'生成后另步读回'
  const unlock=next.after.slice(0,3).map(n=>n.id).join('、')
  return {done,next,action:'阶段 '+next.id+'：'+verb+' '+next.value.slice(0,120)+(unlock?' → '+unlock:'')+'。'}
}

export function refreshStages(c,g) {
  const {done}=stageView(c,g)
  const keep={}
  for (const n of g.nodes) {
    const p=c.stageProofs[n.key]
    if (n.kind!=='run' && (done.has(n.id) || (p?.pending && n.needs.every(id=>done.get(id)?.step<p.step)))) keep[n.key]=p
  }
  c.stageProofs=keep
  for (const n of g.nodes) if (n.kind==='run') revoke(c,n)
}

export function invalidatePaths(c,g,paths,unknown=false) {
  if (unknown || !paths.length) {
    c.stageProofs={}
    return
  }
  for (const path of paths) {
    const affected=g.nodes.filter(n=>n.kind!=='run' && sameFile(c,n.value,path))
    for (const n of affected) revoke(c,n)
    if (!affected.length) unknown=true
  }
  for (const n of g.nodes) if (n.natural || (unknown && n.kind==='run')) revoke(c,n)
}

function readyBefore(c,g,n,step) {
  return n.needs.every(id=>{
    const p=c.stageProofs?.[g.byId.get(id).key]
    return p && !p.pending && p.step<step
  })
}

export function recordStage(c,g,call,event,obs) {
  if (!g.nodes.length || obs.kind==='admin') return
  c.stageProofs ??= {}
  const paths=obs.paths ?? []
  const step=call.batch, seq=event.seq
  if (obs.kind==='write' && obs.paths) invalidatePaths(c,g,paths,obs.mutation?.unknown)
  const matches=g.nodes.filter(n=>n.kind==='run' && sameSuite(n.suite,obs.suite))
  // One execution cannot fill two positions of a repeated command in a chain.
  const command=matches.find(n=>!c.stageProofs[n.key] && readyBefore(c,g,n,step)) ?? matches[0]
  if (obs.suite && !obs.suite.test && !command) {
    // A new build with different flags cannot certify the old build output.
    for (const n of g.nodes) if (n.suite?.runner===obs.suite.runner) revoke(c,n)
  }
  if (command) {
    revoke(c,command)
    const dir=obs.args.cwd ?? obs.args.workdir
    const here=!dir || (c.cwd && typeof dir==='string' && sameFile(c,'.',dir))
    if (obs.checked && here && readyBefore(c,g,command,step)) {
      c.stageProofs[command.key]={step,seq}
      if (obs.suite.test) c.scopedTest=!command.natural
    }
  }
  for (const n of g.nodes) {
    if (n.kind==='run' || !paths.some(path=>sameFile(c,n.value,path)) || !readyBefore(c,g,n,step)) continue
    const p=c.stageProofs[n.key]
    if (obs.kind==='write' && n.kind==='make' && (obs.mutation?.partial || (event.data.message.isError===false && !obs.failed)) && !obs.mutation?.unknown && !obs.pending && call.name!=='delete_file' &&
        (obs.mutation?.successful ?? paths).some(path=>c.artifacts.has(path) && sameFile(c,n.value,path))) {
      c.stageProofs[n.key]={step,seq,pending:true}
    }
    if (obs.valid && obs.wholeRead && /^(?:read|read_file)$/.test(call.name) && !obs.parallelWrite &&
        (n.kind==='read' ? !p : p?.pending && p.step<step)) {
      c.stageProofs[n.key]={step,seq,...(p ? {start:p.step,write:p.seq} : {})}
      if (![...c.changedAt.keys()].some(path=>sameFile(c,n.value,path))) {
        c.changedAt.set(n.value,seq)
        delete c.sampledGeneration
      }
    }
  }
  const count=stageView(c,g).done.size
  if (count>(c.stageBest ?? 0)) { c.stageBest=count; c.milestones++ }
}

export function stageGate(c,g,suite,writes) {
  if (g.error && (suite || writes.length)) return '[continuous:stage] '+g.error
  if (!g.nodes.length) return
  const commands=g.nodes.filter(n=>sameSuite(n.suite,suite))
  if ((commands.length && !commands.some(n=>readyBefore(c,g,n,c.step))) ||
      g.nodes.some(n=>n.kind==='make' && writes.some(p=>sameFile(c,p,n.value)) && !readyBefore(c,g,n,c.step))) {
    return '[continuous:stage] 前置尚未在更早步骤完成。'+stageView(c,g).action
  }
}
