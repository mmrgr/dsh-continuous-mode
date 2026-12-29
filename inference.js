import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { invocation } from './checks.js'

// Hard edges require an unambiguous transformation in an active user clause.
// Do not interpret a list of files, a model plan or an import as a write request.
const transform=/^(?:请|务必|必须)?(?:根据|基于|依据|使用|用|从|将|把|先读取|读取)\s*\x60([^\x60]+)\x60(?:\s*(?:和|与|、)\s*\x60([^\x60]+)\x60)?\s*(?:后|作为输入)?\s*[,，]?\s*(?:再)?(?:生成|导出为|转换为|转换成|编译为)\s*\x60([^\x60]+)\x60(?:\s*[,，]?\s*(?:然后|再|随后|最后)(?:运行|执行)\s*(.+))?$/u
const canonical=p=>process.platform==='win32'?normalize(p).toLowerCase():normalize(p)
const validPath=p=>typeof p==='string' && !!p.trim() && p.length<=240 && !/[\x00-\x1f\x60*?]/.test(p)

export function flowOf(line,key) {
  const m=transform.exec(line)
  if (!m) return
  const [,a,b,out,tail]=m
  const inputs=[a,b].filter(Boolean)
  if (![...inputs,out].every(validPath) || inputs.some(p=>canonical(p)===canonical(out))) return
  const command=tail?.replace(/^\x60([^\x60]+)\x60$/,'$1')
  const suite=command && invocation(command)
  if (tail && (!suite || /[，,和或]|[\u3400-\u9fff]/.test(suite.args))) return
  return {inputs,out,key,command,suite}
}

export function wireFlows(byId,flows) {
  const producers=new Map()
  for (const n of byId.values()) if (n.kind==='make') producers.set(canonical(n.value),n.id)
  const put=(id,kind,value,needs,suite)=>{
    byId.set(id,{id,key:id,kind,value,needs,suite,inferred:true})
    return id
  }
  // Two passes: sentence order is not necessarily build order.
  for (const f of flows) {
    if (producers.has(canonical(f.out))) return '同一输出存在多个生成来源'
    f.id=put(f.key+':out','make',f.out,[])
    producers.set(canonical(f.out),f.id)
  }
  for (const f of flows) {
    const needs=new Set()
    for (const [i,path] of f.inputs.entries()) {
      const id=producers.get(canonical(path)) ?? put(f.key+':in'+i,'read',path,[])
      needs.add(id)
    }
    byId.get(f.id).needs=[...needs]
    if (f.suite) put(f.key+':run','run',f.command,[f.id],f.suite)
  }
}

export function localPath(c,value) {
  if (!validPath(value) || (!c.cwd && isAbsolute(value))) return
  const root=c.cwd || '.'
  const path=relative(resolve(root),resolve(root,value))
  if (path && path!=='..' && !path.startsWith('..'+sep) && !isAbsolute(path) && validPath(path)) return canonical(path)
}

// Soft links live only in the current task. No recursive file access or
// command execution. Only already observed modules can become consumers.
const moduleFile=/\.(?:[cm]?[jt]sx?|py)$/i
const imports=/(?:^|\n)[ \t]*(?:\d+[\t :|]+)?(?:import\s+(?:[^'"\n;]+\s+from\s*)?|export\s+[^'"\n;]+\s+from\s*|(?:(?:const|let|var)\s+[^=\n]+=\s*)?require\s*\(\s*)['"](\.{1,2}\/[^'"\n]+)['"]/g
const pyFromRelative=/(?:^|\n)[ \t]*(?:\d+[\t :|]+)?from\s+(\.{1,2}[a-zA-Z0-9_.]*)\s+import\b/g
const pyLocalImport=/(?:^|\n)[ \t]*(?:\d+[\t :|]+)?(?:from\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+import|import\s+([a-zA-Z_][a-zA-Z0-9_]*))/g
export function observeModule(c,path,text,seq) {
  if (!moduleFile.test(path)) return
  const sources=c.modules ??= []
  const old=sources.find(row=>row.path===path)
  if (old) old.checked=true
  const refs=new Set(old?.refs ?? [])
  const snippet=text.slice(0,64000)
  // A partial read can add an observation, but cannot prove that another
  // reference disappeared. A real rewrite retires old outgoing references.
  if (/\.py$/i.test(path)) {
    for (const m of snippet.matchAll(pyFromRelative)) {
      const mod=m[1]
      const dots=mod.match(/^\.+/)?.[0].length ?? 1
      const name=mod.slice(dots).replaceAll('.','/')
      const prefix='../'.repeat(Math.max(0,dots-1))
      const target=name ? localPath(c,join(dirname(path),prefix+name+'.py')) : null
      if (!target || target===path) continue
      if (refs.size>=16) { c.linksUncertain=true; break }
      refs.add(target)
    }
    const known=new Set([...(c.artifacts ?? [])].map(p=>localPath(c,p)).filter(Boolean))
    for (const m of snippet.matchAll(pyLocalImport)) {
      const mod=m[1] ?? m[2]
      if (!mod) continue
      const candidate=localPath(c,join(dirname(path),mod+'.py')) ?? localPath(c,mod+'.py')
      if (!candidate || candidate===path || !known.has(candidate)) continue
      if (refs.size>=16) { c.linksUncertain=true; break }
      refs.add(candidate)
    }
  } else {
    for (const m of snippet.matchAll(imports)) {
      const target=localPath(c,join(dirname(path),m[1]))
      if (!target || target===path) continue
      if (refs.size>=16) { c.linksUncertain=true; break }
      refs.add(target)
    }
  }
  if (!refs.size) return
  if (old) {old.refs=[...refs];old.seq=seq;return}
  if (sources.length>=96) {sources.shift(); c.linksUncertain=true}
  sources.push({path,refs:[...refs],seq,checked:true})
}

export function touchModules(c,paths) {
  const changed=new Set(paths.map(p=>localPath(c,p)).filter(Boolean))
  if (!c.modules?.length) return
  c.modules=c.modules.filter(row=>!changed.has(row.path))
  const epoch=c.generation
  for (const target of changed) {
    for (const row of c.modules) {
      if (changed.has(row.path)) continue
      if (row.refs.some(ref=>ref===target || ref===target.replace(moduleFile,''))) {
        row.affected=epoch
        row.checked=false
        changed.add(row.path)
      }
    }
  }
}

export function linkRisk(c) {
  return c.modules?.filter(r=>r.affected!=null && !r.checked) ?? []
}
