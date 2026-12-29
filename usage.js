/**
 * Streaming, JSON-safe fold of DSH's durable assistant usage events.
 * Counts provider-reported tokens only; it does not estimate usage or claim
 * to enforce provider-side hard limits.
 */
const validCount = value => Number.isFinite(value) && value >= 0;
const blank = () => ({ total: 0, unknown: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0, credits: 0 });
const CATEGORIES = ['startup', 'work', 'gateWaste', 'lookup', 'recovery', 'review', 'delivery', 'subagent'];

export function newUsage() {
  return {
    version: 1,
    seqHighWater: null,
    total: blank(),
    work: blank(),
    review: blank(),
    byRole: {},
    byCategory: {},
    openSlot: null
  };
}

function usageSample(event) {
  const data = event?.data ?? {};
  if (event.type === 'assistant/message' && data.usage !== undefined) return data.usage;
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined;
  if (!Array.isArray(data.stream)) return undefined;
  for (let i = data.stream.length - 1; i >= 0; i--) {
    const chunk = data.stream[i];
    if (chunk?.type === 'usage' && chunk.usage !== undefined) return chunk.usage;
    if (chunk?.usage !== undefined) return chunk.usage;
  }
  return undefined;
}

function hasFinish(event) {
  return Array.isArray(event?.data?.stream) && event.data.stream.some(chunk => chunk?.type === 'finish' || chunk?.finish !== undefined);
}

function tokenBuckets(sample) {
  if (!sample || typeof sample !== 'object' || !validCount(sample.inputTokens) || !validCount(sample.outputTokens)) return null;
  const result = {};
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    if (sample[key] !== undefined) {
      if (!validCount(sample[key])) return null;
      result[key] = sample[key];
    }
  }
  // Track provider-reported credits additively without fabricating pricing formulas.
  for (const ckey of ['workbuddyCredits', 'credits', 'cost']) {
    if (sample[ckey] !== undefined && validCount(sample[ckey])) {
      result.credits = sample[ckey];
      break;
    }
  }
  return result;
}

function alter(bucket, slot, sign) {
  bucket.calls += sign;
  if (!slot.tokens) { bucket.unknown += sign; return; }
  const t = slot.tokens;
  const input = t.inputTokens ?? 0;
  const output = t.outputTokens ?? 0;
  const read = t.cacheReadTokens ?? 0;
  const write = t.cacheWriteTokens ?? 0;
  bucket.input += sign * input;
  bucket.output += sign * output;
  bucket.cacheRead += sign * read;
  bucket.cacheWrite += sign * write;
  bucket.reasoning += sign * (t.reasoningTokens ?? 0);
  if (t.credits !== undefined) bucket.credits = (bucket.credits ?? 0) + sign * t.credits;
  // DSH's provider usage reports cache traffic as separate token buckets.
  bucket.total += sign * (input + output + read + write);
}

function alterSlot(usage, slot, sign) {
  alter(usage.total, slot, sign);
  alter(usage[slot.purpose], slot, sign);
  if (!Object.hasOwn(usage.byRole,slot.role)) {
    Object.defineProperty(usage.byRole,slot.role,{value:blank(),enumerable:true})
  }
  alter(usage.byRole[slot.role], slot, sign);
  if (slot.category && usage.byCategory) {
    if (!Object.hasOwn(usage.byCategory, slot.category)) {
      Object.defineProperty(usage.byCategory, slot.category, { value: blank(), enumerable: true });
    }
    alter(usage.byCategory[slot.category], slot, sign);
  }
}

function slotFor(event, purpose, tokens, category) {
  const data = event.data ?? {};
  // Without both identifiers we cannot know whether a later event is a retry
  // or settlement of this call, so each event is an independent closed call.
  const replaceable = data.turn !== undefined && data.step !== undefined;
  return {
    key: replaceable ? `${data.turn}:${data.step}` : null,
    purpose: purpose === 'review' ? 'review' : 'work',
    role: typeof data.role === 'string' && data.role ? data.role : 'assistant',
    category: CATEGORIES.includes(category) ? category : null,
    tokens
  };
}

/** Fold one event into usage. Mutates and returns state, for ordinary streaming use. */
export function recordUsage(usage, event, purpose = 'work', category = null) {
  if (!usage || !usage.total || !usage.work || !usage.review || !usage.byRole) throw new TypeError('usage must come from newUsage()');
  if (!event || typeof event.type !== 'string') return usage;

  // DSH's durable session sequence is monotonic. A high-water mark gives
  // bounded-memory replay de-duplication (rather than retaining every seq).
  if (Number.isSafeInteger(event.seq) && event.seq >= 0) {
    if (usage.seqHighWater !== null && event.seq <= usage.seqHighWater) return usage;
    usage.seqHighWater = event.seq;
  }

  const data = event.data ?? {};
  const incomingKey = data.turn !== undefined && data.step !== undefined ? `${data.turn}:${data.step}` : null;
  if (event.type === 'llm/retry-started') {
    if (usage.openSlot && (incomingKey === null || usage.openSlot.key === incomingKey)) usage.openSlot = null;
    return usage;
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return usage;

  if (usage.openSlot && (incomingKey === null || usage.openSlot.key !== incomingKey)) usage.openSlot = null;
  const slot = slotFor(event, purpose, tokenBuckets(usageSample(event)), category);
  if (slot.key !== null) {
    if (usage.openSlot) alterSlot(usage, usage.openSlot, -1);
    alterSlot(usage, slot, 1);
    usage.openSlot = slot;
    if (event.type === 'assistant/attempt' && hasFinish(event)) usage.openSlot = null;
  } else {
    alterSlot(usage, slot, 1);
  }
  return usage;
}

/** Snapshot the running counters; input state remains JSON-serializable. */
export function usageSummary(usage) {
  const state = usage ?? newUsage();
  const byCategory = Object.fromEntries(Object.entries(state.byCategory ?? {}).map(([cat, value]) => [cat, { ...value }]));
  const totalTokens = state.total.total || 0;
  const gateWasteTokens = byCategory.gateWaste?.total ?? 0;
  const totalCredits = state.total.credits ?? 0;
  const gateWasteCredits = byCategory.gateWaste?.credits ?? 0;
  return {
    ...state.total,
    credits: state.total.credits ?? 0,
    work: { ...state.work },
    review: { ...state.review },
    byRole: Object.fromEntries(Object.entries(state.byRole ?? {}).map(([role, value]) => [role, { ...value }])),
    byCategory,
    gateWasteRatio: totalCredits > 0 ? gateWasteCredits / totalCredits : (totalTokens > 0 ? gateWasteTokens / totalTokens : 0),
  };
}

/** Reclassify a settled step's tokens into gateWaste without double counting. */
export function markGateWaste(usage, tokens) {
  if (!usage || !tokens) return;
  const input = Number(tokens.inputTokens) || 0;
  const output = Number(tokens.outputTokens) || 0;
  const read = Number(tokens.cacheReadTokens) || 0;
  const write = Number(tokens.cacheWriteTokens) || 0;
  const credits = Number(tokens.workbuddyCredits ?? tokens.credits ?? tokens.cost) || 0;
  usage.byCategory ??= {};
  if (!Object.hasOwn(usage.byCategory, 'gateWaste')) {
    Object.defineProperty(usage.byCategory, 'gateWaste', { value: blank(), enumerable: true });
  }
  const b = usage.byCategory.gateWaste;
  b.calls += 1;
  b.input += input;
  b.output += output;
  b.cacheRead += read;
  b.cacheWrite += write;
  b.credits = (b.credits ?? 0) + credits;
  b.total += input + output + read + write;
}

/** Preflight one call. Review can consume all unspent total; work protects only
 * the still-unspent review allocation, avoiding a second deduction of review
 * tokens already paid. This is a decision aid, not an upstream hard stop. */
export function budgetDecision(workSummary, reviewSummary, {
  maxTokens = 0,
  reserveTokens = 0,
  reviewPercent = 0
} = {}, purpose = 'work', subagentSummary = null) {
  const enabled = Number.isFinite(maxTokens) && maxTokens > 0;
  const spentSub = Number(subagentSummary?.total) || 0;
  const spentWork = (Number(workSummary?.total) || 0) + spentSub;
  const spentReview = Number(reviewSummary?.total) || 0;
  const unknown = (Number(workSummary?.unknown) || 0) + (Number(reviewSummary?.unknown) || 0) + (Number(subagentSummary?.unknown) || 0);
  const reserve = Math.max(0, Number(reserveTokens) || 0);
  const percent = Number(reviewPercent);
  const fraction = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) / 100 : 0;
  const reviewAllowance = enabled ? maxTokens * fraction : 0;
  const totalRemaining = enabled ? maxTokens - spentWork - spentReview : Infinity;
  const reviewRemaining = enabled ? Math.max(0, reviewAllowance - spentReview) : Infinity;
  const protectedReview = purpose === 'review' ? 0 : reviewRemaining;
  const remaining = enabled ? Math.max(0, purpose === 'review' ? totalRemaining : totalRemaining - protectedReview) : Infinity;
  const result = (allowed, reason) => ({
    allowed, reason,
    remaining: enabled ? remaining : null,
    totalRemaining: enabled ? Math.max(0, totalRemaining) : null,
    reviewRemaining: enabled ? reviewRemaining : null
  });

  if (maxTokens === 0) return result(true, 'unlimited');
  if (!enabled) return result(false, 'invalid-budget');
  if (unknown > 0) return result(false, 'unknown-usage');
  if (reserve > remaining) return result(false, purpose === 'review' ? 'budget-exhausted' : 'work-budget-exhausted');
  return result(true, 'within-budget');
}
