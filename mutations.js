// Recognize a small set of visible file mutations; this is not a shell
// interpreter. Never run commands or expand a variable to learn its value.
const native = /^(?:write|edit|apply_patch|delete_file|move_file)$/
const shell = /^(?:bash|pwsh)(?:_persistent)?$/
const cmdlet = /^(?:set-content|add-content|out-file|clear-content|remove-item|tee-object)$/i
const fileWriteCall = /\[(?:system\.)?io\.file\]::(?:writealltext|writeallbytes|writealllines|appendalltext|appendalllines)\s*\(/i

// Structural subset of DSH apply_patch headers; this is an inventory parser,
// not a patch executor. Keep path provenance so a move has two endpoints.
export function patchOperations(input) {
  if(typeof input!=='string' || !input.includes('*** Begin Patch') || !input.includes('*** End Patch')) return []
  const lines=input.split(/\r?\n/), rows=[]
  for(let i=0;i<lines.length;i++) {
    const match=lines[i].match(/^\*\*\* (Add File|Update File|Delete File): (.+)$/)
    if(!match)continue
    const kind=match[1]==='Add File'?'add':match[1]==='Delete File'?'delete':'update'
    let destination
    const move=lines[i+1]?.match(/^\*\*\* Move to: (.+)$/)
    if(kind==='update' && move){destination=move[1].trim();i++}
    rows.push({kind,path:match[2].trim(),...(destination?{destination}:{})})
  }
  return rows
}

function consumeHereString(command, start) {
  const mark = command[start + 1]
  if (command[start] !== '@' || (mark !== "'" && mark !== '"')) return -1
  const nl = command.indexOf('\n', start + 2)
  if (nl < 0) return -1
  if (!/^[ \t\r]*$/.test(command.slice(start + 2, nl))) return -1
  const close = mark + '@'
  let pos = nl + 1
  while (pos <= command.length) {
    if (command.startsWith(close, pos)) {
      return pos + close.length
    }
    const nextNl = command.indexOf('\n', pos)
    if (nextNl < 0) break
    pos = nextNl + 1
  }
  return command.length
}

function tokens(command) {
  const result=[]
  let value='', quoted=false, quote=''
  function flush() {
    if (value || quoted) result.push({value,quoted})
    value=''
    quoted=false
  }
  for (let i=0;i<command.length;i++) {
    const ch=command[i]
    if (quote) {
      if (ch===quote) quote=''
      else value+=ch
    } else if (ch==='@' && (command[i+1]==="'" || command[i+1]==='"')) {
      const end = consumeHereString(command, i)
      if (end > i) {
        flush()
        result.push({ value: command.slice(i, end), quoted: true })
        i = end - 1
      } else {
        value+=ch
      }
    } else if (ch==='"' || ch==="'") {
      quote=ch
      quoted=true
    } else if (/[>|;&\n]/.test(ch)) {
      flush()
      result.push({op:ch})
    } else if (/\s/.test(ch)) flush()
    else value+=ch
  }
  flush()
  return result
}

function isNullDevice(name, word) {
  if (!word?.value) return false
  if (!word.quoted && /^(?:nul|\/dev\/null)$/i.test(word.value)) return true
  if (word.quoted && /^\/dev\/null$/i.test(word.value)) return true
  // PowerShell unquoted $null is the null device, not a dynamic filename.
  if (!word.quoted && name.startsWith('pwsh') && /^\$null$/i.test(word.value)) return true
  return false
}

// Extract literal target paths from PowerShell [IO.File]::WriteAllText(...)
// including Join-Path (Get-Location) 'relative/file.log'.
function extractFileWriteTargets(command) {
  const paths=[]
  let unknown=false
  const callRe=/\[(?:system\.)?io\.file\]::(?:writealltext|writeallbytes|writealllines|appendalltext|appendalllines)\s*\(/gi
  for (const m of command.matchAll(callRe)) {
    const rest=command.slice(m.index+m[0].length)
    const joinMatch=rest.match(/^\s*\(\s*join-path\s+(?:\(\s*get-location\s*\)|\$pwd|\.)\s+(['"])([^'"\r\n]+)\1\s*\)\s*,/i)
    const litMatch=rest.match(/^\s*(['"])([^'"\r\n]+)\1\s*,/i)
    const target=joinMatch?.[2] ?? litMatch?.[2]
    if (!target || /[$\x60*?\r\n]/.test(target)) unknown=true
    else paths.push(target.replaceAll('\\','/').replace(/^\.\//,''))
  }
  return {paths,unknown}
}

export function shellMutation(name,args) {
  if (!shell.test(name)) return null
  if (typeof args==='string') {
    try { args=JSON.parse(args) } catch { return null }
  }
  const command = String(args?.command ?? args?.cmd ?? '')
  const hasFileCall = name.startsWith('pwsh') && fileWriteCall.test(command)
  if (!hasFileCall && !/>|(?:set-content|add-content|out-file|clear-content|remove-item|tee-object)\b/i.test(command)) return null
  const parts=tokens(command)
  const paths=[], removed=[]
  let unknown=false
  const add=(word,remove=false)=>{
    if (isNullDevice(name, word)) return
    const path=word?.value
    if (!path || /[$\x60*?\r\n]/.test(path) || path.startsWith('-') || args.cwd || args.workdir) { unknown=true; return }
    paths.push(path)
    if (remove) removed.push(path)
  }
  for (let i=0;i<parts.length;i++) {
    const {value,op,quoted}=parts[i]
    if (op==='>') {
      if (parts[i+1]?.op==='>') i++
      // Joining stderr to stdout (e.g. 2>&1, *>&1) is not writing a file.
      if (parts[i+1]?.op!=='&') add(parts[i+1])
    } else if (!quoted && name.startsWith('pwsh') && (!i || parts[i-1].op) && cmdlet.test(value)) {
      const params=[]
      for (let j=i+1;j<parts.length && !parts[j].op;j++) params.push(parts[j])
      const pathFlag=params.findIndex(p=>!p.quoted && /^-(?:literalpath|path|filepath)$/i.test(p.value))
      if (/^tee-object$/i.test(value)) {
        const varFlag=params.findIndex(p=>!p.quoted && /^-variable$/i.test(p.value))
        if (varFlag<0) add(params[pathFlag>=0 ? pathFlag+1 : 0])
      } else {
        add(params[pathFlag+1],/^remove-item$/i.test(value))
      }
    }
  }
  if (hasFileCall) {
    const direct=extractFileWriteTargets(command)
    for (const p of direct.paths) {
      if (args.cwd || args.workdir) unknown=true
      else paths.push(p)
    }
    if (direct.unknown) unknown=true
  }
  return unknown || paths.length ? {paths:[...new Set(paths)],removed:[...new Set(removed)],unknown} : null
}

export function isWrite(name,args) {
  return native.test(name) || !!shellMutation(name,args)
}
