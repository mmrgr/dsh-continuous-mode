import {readFile,writeFile,unlink} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'

// The small root is the atomic commit point. A replaced segment is not
// retired until the root referencing its successor has been published.
const cache=new WeakMap()
const fields=['requests','versions','changedAt','artifacts','verifiedPaths','observedPaths','obligations']
const owner=(work,k)=>k==='requests'?work:work.control
const segment=(file,id)=>{
  if(!/^[0-9a-f-]{36}$/.test(id)) throw Error('invalid segment id')
  return file+'.'+id+'.part'
}
export async function expand(file,data,rec) {
  if(!data.segments) return
  const parts=new Map()
  if(data.version!==4 || !Array.isArray(data.segments)) throw Error('invalid segmented checkpoint')
  for(const {id,key,offset,size} of data.segments) {
    if(!fields.includes(key)) throw Error('invalid segment field')
    const list=owner(data.work,key)[key]
    if(!Array.isArray(list) || list.length!==offset) throw Error('noncontiguous checkpoint')
    const raw=await readFile(segment(file,id),'utf8')
    const rows=JSON.parse(raw)
    if(!Array.isArray(rows)||!rows.length||rows.length>128||rows.length!==size) throw Error('invalid segment size')
    list.push(...rows)
    parts.set(key+':'+offset,{raw,id})
  }
  cache.set(rec,parts)
  data.version=3
}

export async function split(file,data,rec) {
  const previous=cache.get(rec) ?? new Map(), next=new Map()
  const segments=[]
  for(const key of fields) {
    const parent=owner(data.work,key), list=parent[key]
    if(!Array.isArray(list) || list.length<128) continue
    parent[key]=[]
    for(let offset=0;offset<list.length;offset+=128) {
      const chunk=list.slice(offset,offset+128)
      const raw=JSON.stringify(chunk), slot=key+':'+offset
      let part=previous.get(slot)
      if(part?.raw!==raw) {
        part={id:randomUUID(),raw}
        await writeFile(segment(file,part.id),raw,{flag:'wx',mode:0o600,flush:true})
      }
      next.set(slot,part)
      segments.push({key,offset,size:chunk.length,id:part.id})
    }
  }
  if(segments.length) { data.segments=segments;data.version=4 }
  return async()=>{
    cache.set(rec,next)
    for(const [slot,part] of previous) if(next.get(slot)!==part) {
      await unlink(segment(file,part.id)).catch(e=>{if(e.code!=='ENOENT')throw e})
    }
  }
}

export async function removeParts(file) {
  let raw
  try { raw=await readFile(file+'.json','utf8') } catch(e) { if(e.code==='ENOENT') return; throw e }
  let root
  try { root=JSON.parse(raw) } catch { return }
  for(const {id} of root.segments ?? []) await unlink(segment(file,id)).catch(e=>{if(e.code!=='ENOENT') throw e})
}
