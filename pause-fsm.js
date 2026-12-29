// Unified pause / auto-resume state machine for continuous-mode records.
// Centralizes suspended transitions so woken sessions never run ungoverned.

import { resetWindow } from './state-primitives.js'
import { resetDiscipline } from './discipline.js'

export const PAUSE_REASONS = Object.freeze([
  'review-unavailable', 'review-error', 'repeated-denial', 'unchanged-reply',
  'failed-cycle', 'no-progress', 'semantic-stall', 'read-loop', 'reasoning-loop',
  'tool-drift', 'blocker-exhausted', 'unresolvable-debt', 'agent-error', 'interrupted',
  'unknown-usage', 'work-budget-exhausted', 'history-gap', 'checkpoint-error',
  'preset-conflict',
])

// Runtime stalls that can safely resume when a new human instruction or
// a background subagent reply wakes the main agent. Hard budget, permission,
// history, checkpoint and review-outage pauses always require explicit action.
export const AUTO_RESUMABLE_REASONS = Object.freeze(new Set([
  'no-progress',
  'semantic-stall',
  'read-loop',
  'reasoning-loop',
  'tool-drift',
  'agent-error',
  'interrupted',
]))

const REASON_LABELS = Object.freeze({
  'no-progress': '连续多轮未检测到可核实进展',
  'semantic-stall': '连续同类停滞',
  'read-loop': '连续多批读取结果未变',
  'reasoning-loop': '连续推理精确循环且无实质输出',
  'tool-drift': '给定文本任务持续检索未交付',
  'repeated-denial': '同一动作连续被门禁拦截',
  'unchanged-reply': '连续回复内容未变化',
  'failed-cycle': '失败操作循环',
  'blocker-exhausted': '同一验收阻塞连续无新证据',
  'unresolvable-debt': '存在当前无法通过读文件消除的验证缺口',
  'agent-error': '宿主运行错误已保留检查点',
  'interrupted': '回合中断已保留检查点',
  'work-budget-exhausted': '工作预算已耗尽',
  'unknown-usage': '用量统计缺失导致预算不可核',
  'review-unavailable': '独立复核服务不可用',
  'review-error': '独立复核多次异常',
  'history-gap': '会话历史存在断层',
  'checkpoint-error': '检查点写入失败',
  'preset-conflict': '与其他会话预设冲突',
})

export function describePauseReason(reason, detail = '') {
  if (!reason) return ''
  const base = REASON_LABELS[reason] ?? String(reason)
  return detail ? `${base}（${detail}）` : base
}

export function setSuspended(rec, reason, lastError = null) {
  if (!rec) return false
  rec.suspended = true
  rec.pauseReason = reason
  if (lastError !== null) rec.lastError = lastError
  return true
}

function isAutoResumable(reason) {
  return typeof reason === 'string' && AUTO_RESUMABLE_REASONS.has(reason)
}

export function shouldAutoResumeOnEvent(rec, event) {
  if (!rec?.suspended || !isAutoResumable(rec.pauseReason)) return false
  if (!event || event.type !== 'user/message') return false
  const src = event.data?.source ?? event.data?.message?.source
  const kind = src?.kind
  // A direct human message OR a subagent/background wake-up resumes runtime stalls.
  return kind === 'user' || kind === 'agent-message' || kind === 'subagent-settled'
}

export function clearSuspended(rec, state = null) {
  if (!rec) return false
  const was = !!rec.suspended
  delete rec.suspended
  delete rec.pauseReason
  delete rec.lastError
  if (state?.control) {
    resetWindow(state.control)
    resetDiscipline(state.control)
  }
  return was
}
