import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'

// Normalize path separators to POSIX forward slashes and strip leading "./".
// Preserves case for display purposes.
export function normalizeSlash(value) {
  if (typeof value !== 'string') return ''
  const clean = value.replaceAll('\\', '/').replace(/^\.\//, '')
  return clean === '.' ? '' : clean
}

// Compute a display-friendly path normalized relative to cwd when inside cwd,
// otherwise a forward-slash normalized form. Never merges distinct directories
// or inside-workspace vs outside-workspace paths.
export function workspacePath(cwd, value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || trimmed === '*') return trimmed
  const slashed = normalizeSlash(trimmed)
  if (!cwd || !isAbsolute(cwd)) return slashed
  // Do not turn relative paths into absolute ones when unnecessary; only
  // collapse absolute or dot-segment paths inside cwd to their relative form.
  if (!isAbsolute(trimmed) && !/(?:^|\/)\.\.?(?:\/|$)/.test(slashed) && !/^[a-zA-Z]:/.test(trimmed)) {
    return slashed
  }
  const absRoot = resolve(cwd)
  const absTarget = resolve(absRoot, trimmed)
  const rel = relative(absRoot, absTarget)
  if (rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) {
    return normalizeSlash(rel)
  }
  if (rel === '') return ''
  return slashed
}

// Canonical identity key for comparing physical targets consistently across
// backslash/forward-slash and relative/absolute spellings within cwd.
export function canonicalPath(cwd, value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || trimmed === '*') return trimmed
  let norm
  if (cwd && isAbsolute(cwd)) {
    const absRoot = resolve(cwd)
    const absTarget = resolve(absRoot, trimmed)
    const rel = relative(absRoot, absTarget)
    if (rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) {
      norm = normalizeSlash(rel)
    } else if (rel === '') {
      norm = ''
    } else {
      norm = normalizeSlash(normalize(absTarget))
    }
  } else {
    norm = normalizeSlash(normalize(trimmed))
  }
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

export function samePath(cwd, a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a === b) return true
  const ca = canonicalPath(cwd, a)
  const cb = canonicalPath(cwd, b)
  return !!ca && ca === cb
}

function tempRoots() {
  const roots = [tmpdir(), '/tmp', '/var/tmp']
  if (process.env.TEMP) roots.push(process.env.TEMP)
  if (process.env.TMP) roots.push(process.env.TMP)
  if (process.env.LOCALAPPDATA) roots.push(resolve(process.env.LOCALAPPDATA, 'Temp'))
  const seen = new Set()
  const out = []
  for (const r of roots) {
    if (typeof r !== 'string' || !r) continue
    const norm = normalizeSlash(resolve(r))
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm
    if (!seen.has(key)) {
      seen.add(key)
      out.push(key)
    }
  }
  return out
}

function isInsideRoot(targetKey, rootKey) {
  return targetKey === rootKey || targetKey.startsWith(rootKey.endsWith('/') ? rootKey : rootKey + '/')
}

// True when cwd is a real (non-temp) workspace and filePath points outside cwd
// into an OS temporary directory (e.g. %TEMP%/jikeqiao_work/edit_report.py).
// When cwd itself lives inside an OS temp dir (such as unit-test sandboxes),
// returns false so normal tracking remains unchanged.
export function isExternalTempPath(filePath, cwd) {
  if (typeof filePath !== 'string' || !filePath || filePath === '*' || typeof cwd !== 'string' || !isAbsolute(cwd)) {
    return false
  }
  const roots = tempRoots()
  const absCwd = resolve(cwd)
  const cwdNorm = normalizeSlash(absCwd)
  const cwdKey = process.platform === 'win32' ? cwdNorm.toLowerCase() : cwdNorm
  if (roots.some(r => isInsideRoot(cwdKey, r))) return false
  const absTarget = resolve(absCwd, filePath)
  const rel = relative(absCwd, absTarget)
  if (!rel || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))) return false
  const targetNorm = normalizeSlash(absTarget)
  const targetKey = process.platform === 'win32' ? targetNorm.toLowerCase() : targetNorm
  return roots.some(r => isInsideRoot(targetKey, r))
}
