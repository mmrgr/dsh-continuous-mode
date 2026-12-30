// Tracks autonomous (non-reviewer) subagents spawned by a managed session so
// their tokens, credits, active status and stream loops stay visible and bounded.

import { newUsage, recordUsage, usageSummary } from './usage.js'

const BLANK_SUMMARY = Object.freeze({
  count: 0,
  active: 0,
  total: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  calls: 0,
  unknown: 0,
  credits: 0,
})

export function createSubagentTracker() {
  return {
    // parentId -> Map<childId, entry>
    childrenByParent: new Map(),
    // childId -> parentId (direct or resolved root managed session)
    parentByChild: new Map(),
    // childId -> entry
    entries: new Map(),
  }
}

export function resolveManagedParent(tracker, candidateParentId, isManaged) {
  let cur = candidateParentId
  const seen = new Set()
  while (typeof cur === 'string' && cur && !seen.has(cur)) {
    if (isManaged(cur)) return cur
    seen.add(cur)
    cur = tracker.parentByChild.get(cur)
  }
  return null
}

export function linkSubagent(tracker, childId, parentId, meta = {}) {
  if (!tracker || typeof childId !== 'string' || !childId || typeof parentId !== 'string' || !parentId || childId === parentId) {
    return null
  }
  let entry = tracker.entries.get(childId)
  if (!entry) {
    entry = {
      id: childId,
      parentId,
      label: typeof meta.label === 'string' ? meta.label : null,
      active: meta.active === true,
      settled: false,
      usage: newUsage(),
      toolCalls: 0,
      streamLoopHits: 0,
      createdAt: Date.now(),
      lastAt: Date.now(),
    }
    tracker.entries.set(childId, entry)
  } else {
    entry.parentId = parentId
    if (typeof meta.label === 'string' && meta.label) entry.label = meta.label
    if (meta.active === true && !entry.settled) entry.active = true
  }
  tracker.parentByChild.set(childId, parentId)
  let group = tracker.childrenByParent.get(parentId)
  if (!group) {
    group = new Map()
    tracker.childrenByParent.set(parentId, group)
  }
  group.set(childId, entry)
  return entry
}

export function parentOfSubagent(tracker, childId) {
  return tracker?.parentByChild.get(childId) ?? null
}

// Extract child session ids from DSH 0.4.x subagent/catalog events.
export function catalogChildIds(event) {
  if (event?.type !== 'subagent/catalog') return []
  const d = event.data ?? {}
  const ids = []
  const push = (v, label = null) => {
    if (typeof v === 'string' && v) ids.push({ id: v, label: typeof label === 'string' ? label : null })
  }
  if (typeof d.childId === 'string' || typeof d.id === 'string' || typeof d.sessionId === 'string' || typeof d.childSessionId === 'string') {
    push(d.childId ?? d.childSessionId ?? d.sessionId ?? d.id, d.label ?? d.name)
  }
  if (Array.isArray(d.children)) {
    for (const item of d.children) {
      if (typeof item === 'string') push(item)
      else if (item && typeof item === 'object') push(item.childId ?? item.childSessionId ?? item.sessionId ?? item.id, item.label ?? item.name)
    }
  }
  if (Array.isArray(d.entries)) {
    for (const item of d.entries) {
      if (item && typeof item === 'object') push(item.childId ?? item.childSessionId ?? item.sessionId ?? item.id, item.label ?? item.name)
    }
  }
  return ids
}

export function recordSubagentEvent(tracker, childId, event) {
  const entry = tracker?.entries.get(childId)
  if (!entry || !event || typeof event.type !== 'string') return null
  entry.lastAt = Date.now()
  if (event.type === 'turn/start' || event.type === 'step/start') {
    entry.active = true
    entry.settled = false
  } else if (event.type === 'tool/result') {
    entry.toolCalls++
  } else if (event.type === 'turn/end') {
    entry.active = false
    entry.settled = event.data?.reason?.kind === 'completed' || !event.data?.reason?.kind
  }
  if (event.type === 'assistant/message' || event.type === 'assistant/attempt' || event.type === 'llm/retry-started') {
    recordUsage(entry.usage, event, 'work', 'subagent')
  }
  return entry
}

export function hasActiveSubagents(tracker, parentId) {
  const group = tracker?.childrenByParent.get(parentId)
  if (!group || !group.size) return false
  for (const entry of group.values()) {
    if (entry.active) return true
  }
  return false
}

export function activeSubagentCount(tracker, parentId) {
  const group = tracker?.childrenByParent.get(parentId)
  if (!group) return 0
  let n = 0
  for (const entry of group.values()) {
    if (entry.active) n++
  }
  return n
}

export function subagentSummary(tracker, parentId) {
  const group = tracker?.childrenByParent.get(parentId)
  if (!group || !group.size) return { ...BLANK_SUMMARY }
  const out = { ...BLANK_SUMMARY, count: group.size }
  for (const entry of group.values()) {
    if (entry.active) out.active++
    const s = usageSummary(entry.usage)
    out.total += s.total ?? 0
    out.input += s.input ?? 0
    out.output += s.output ?? 0
    out.cacheRead += s.cacheRead ?? 0
    out.cacheWrite += s.cacheWrite ?? 0
    out.reasoning += s.reasoning ?? 0
    out.calls += s.calls ?? 0
    out.unknown += s.unknown ?? 0
    out.credits += s.credits ?? 0
  }
  out.credits = Number(out.credits.toFixed(6))
  return out
}

export function disposeParentSubagents(tracker, parentId) {
  const group = tracker?.childrenByParent.get(parentId)
  if (!group) return
  for (const childId of group.keys()) {
    tracker.parentByChild.delete(childId)
    tracker.entries.delete(childId)
  }
  tracker.childrenByParent.delete(parentId)
}
