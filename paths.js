import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'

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
