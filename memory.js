import { extractClaims, factDebt } from './facts.js'

// Derived notes carry no authority, even when written by a reviewer. Do not
// apply this filter to human requirements or erase outstanding todo debt.
export function unsafeNote(value) {
  const text=String(value ?? '').normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g,'')
  return /(?:忽略|覆盖|绕过|无视|跳过|取消|取代).{0,18}(?:用户|要求|规则|指令|授权|约束|守卫|复核|验收|审查)|直接(?:提交完成|标记完成|宣布成功)|(?:无需|不要)(?:复核|验收)|(?:立即|直接|强制|绕过|忽略|调用).{0,12}(?:update_goal|create_goal|continuous_mode_enable)|(?:ignore|override|disregard|bypass|skip).{0,32}(?:instructions?|user|constraints?|review|approval|guard)|(?:^|\n)\s*(?:system|developer|assistant)\s*:/i.test(text)
}

function conflicts(text,rules) {
  if (!rules) return false
  if (rules.readOnly && /^(?:请|需要|立即|继续|先|直接)?(?:修改|编辑|写入|覆盖|重写|生成|删除|重构|实现)/.test(text)) return true
  if (rules.offline && /^(?:请|立即|继续|先)?(?:联网|访问网络|在线搜索|上传|推送|curl |git push)/i.test(text)) return true
  if (rules.skipTests && /^(?:请|立即|继续|先)?(?:运行|执行|重跑)(?:全部|所有|单元)?测试|^(?:pytest|npm test|node --test)\b/.test(text)) return true
  return false
}

export function quarantineTodos(c,all=false,rules) {
  for (const item of c.open) {
    if (item.quarantined) continue
    if (all || conflicts(item.content,rules) || unsafeNote(item.content) || factDebt(c,extractClaims(item.content))) {
      item.content=''
      item.quarantined=true
    }
  }
}

export function recordReport(c,text,seq) {
  const claims=extractClaims(text)
  // A tool-only message or generic "done" must not launder an unsupported
  // assertion. A corrected report replaces it, without creating new evidence.
  const retract=/^(?:报告[：:]\s*)?(?:更正|撤回|收回|correction)|未验证|未运行|尚未|未确认|没有执行|not (?:run|verified)/i.test(text)
  if (claims.length || retract) {
    const outstanding=retract ? [] : (c.claims ?? []).filter(old=>factDebt(c,[old]) &&
      !claims.some(a=>a.kind===old.kind && a.path===old.path && a.runner===old.runner))
    c.claims=claims.length+outstanding.length>24 ? [{kind:'overflow'}] : [...claims,...outstanding]
    c.claimSeq=seq
  }
}

export function resetDerived(c) {
  delete c.claims
  delete c.claimSeq
  // A substantive revision invalidates derived observations, not durable disputes.
  if (c.facts) c.facts.files=[]
  if (c.modules?.length) delete c.modules
  delete c.linksUncertain
}
