import { createHash } from 'node:crypto'

// Leaf module for shared state primitives (breaks controller <-> governor cycle).
// Strict DAG: paths -> mutations/checks -> facts -> state-primitives -> controller -> governor -> work-context -> index.

export function effortTokens(c) {
  const { input, output } = c.usage.total
  return input + output
}

export function resetWindow(c) {
  c.window = { steps: 0, start: effortTokens(c), strategy: 0, best: c.milestones ?? 0 }
}

export function blockerKeyFor(revision, kind, target, epoch, reasonCode) {
  return createHash('sha256')
    .update(JSON.stringify([revision ?? 0, kind ?? 'verify', target ?? '', epoch ?? 0, reasonCode ?? 'generic']))
    .digest('hex')
    .slice(0, 16)
}

function dirtyBatchSummary(c) {
  const editSteps = new Set()
  const allSteps = new Set()
  let hasEdit = false
  for (const write of c.dirty.values()) {
    if (write.automatic) {
      allSteps.add(write.step)
      if (write.writeKind !== 'create') {
        hasEdit = true
        editSteps.add(write.step)
      }
    }
  }
  return { hasEdit, editBatches: editSteps.size, totalBatches: allSteps.size }
}

// Tiered write-lock threshold:
// - Edits/patches/shell mutations keep the strict 3-batch lock.
// - Pure fresh-file scaffolding (zero edits/failures in dirty) allows up to 6 batches.
export function writeLockLimit(c) {
  if (!c?.dirty?.size) return 3
  if (c.failedSuites?.size) return 3
  const { hasEdit } = dirtyBatchSummary(c)
  return hasEdit ? 3 : 6
}

export function writeLockWarning(c) {
  if (!c?.dirty?.size || mustObserve(c)) return false
  const limit = writeLockLimit(c)
  return (c.uncheckedWrites ?? 0) === limit - 1
}

// Count unchecked automatic *batches*, not files within one atomic patch.
export function mustObserve(c) {
  if (!c?.dirty?.size) return false
  const limit = writeLockLimit(c)
  if ((c.uncheckedWrites ?? 0) >= limit) return true
  if (c.dirty.size < limit) return false
  const { totalBatches } = dirtyBatchSummary(c)
  return totalBatches >= limit
}
