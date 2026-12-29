import test from 'node:test';
import assert from 'node:assert/strict';
import { newUsage, recordUsage, usageSummary, budgetDecision } from '../usage.js';

const usageEvent = (seq, turn, step, tokens, type = 'assistant/message') => ({
  seq, type, data: { turn, step, role: 'assistant', usage: tokens }
});

test('folds provider usage, keeps cache/reasoning buckets distinct and JSON-safe', () => {
  const usage = newUsage();
  recordUsage(usage, usageEvent(1, 1, 1, {
    inputTokens: 10, outputTokens: 4, cacheReadTokens: 5, cacheWriteTokens: 2, reasoningTokens: 3
  }));
  recordUsage(usage, usageEvent(1, 1, 1, { inputTokens: 900, outputTokens: 900 }));
  const summary = usageSummary(JSON.parse(JSON.stringify(usage)));
  assert.equal(summary.total, 21);
  assert.equal(summary.input, 10);
  assert.equal(summary.cacheRead, 5);
  assert.equal(summary.cacheWrite, 2);
  assert.equal(summary.reasoning, 3);
  assert.equal(summary.work.calls, 1);
});

test('replaces an in-flight attempt, then counts retries as separate calls', () => {
  const usage = newUsage();
  recordUsage(usage, usageEvent(1, 2, 4, { inputTokens: 5, outputTokens: 2 }, 'assistant/attempt'));
  recordUsage(usage, usageEvent(2, 2, 4, { inputTokens: 5, outputTokens: 3 }));
  recordUsage(usage, { seq: 3, type: 'llm/retry-started', data: { turn: 2, step: 4 } });
  recordUsage(usage, usageEvent(4, 2, 4, { inputTokens: 7, outputTokens: 1 }));
  assert.equal(usageSummary(usage).total, 16);
  assert.equal(usageSummary(usage).calls, 2);
});

test('missing or malformed usage remains unknown and blocks enabled budgets', () => {
  const usage = newUsage();
  recordUsage(usage, { seq: 1, type: 'assistant/message', data: { turn: 1, step: 1 } });
  recordUsage(usage, usageEvent(2, 1, 2, { inputTokens: -1, outputTokens: 2 }));
  const summary = usageSummary(usage);
  assert.equal(summary.unknown, 2);
  assert.equal(budgetDecision(summary.work, summary.review, { maxTokens: 100 }, 'work').reason, 'unknown-usage');
  assert.equal(budgetDecision(summary.work, summary.review, { maxTokens: 0 }, 'work').reason, 'unlimited');
});

test('protects final-review allocation, preflights one-call reservation, and allows exact boundary', () => {
  const work = { total: 70, unknown: 0 };
  const review = { total: 0, unknown: 0 };
  assert.equal(budgetDecision(work, review, { maxTokens: 100, reviewPercent: 10, reserveTokens: 20 }).allowed, true);
  assert.equal(budgetDecision(work, review, { maxTokens: 100, reviewPercent: 10, reserveTokens: 21 }).reason, 'work-budget-exhausted');
  const atBoundary = budgetDecision({ total: 85, unknown: 0 }, review, { maxTokens: 100, reviewPercent: 10, reserveTokens: 5 });
  assert.equal(atBoundary.allowed, true);
  assert.equal(atBoundary.remaining, 5);
  const reviewCanUseUnspentTotal = budgetDecision(work, { total: 10, unknown: 0 }, { maxTokens: 100, reviewPercent: 10, reserveTokens: 1 }, 'review');
  assert.equal(reviewCanUseUnspentTotal.allowed, true);
  assert.equal(reviewCanUseUnspentTotal.remaining, 20);
  // Percent is an integer percentage; work protects only the still-unspent
  // review allocation rather than subtracting the full allocation twice.
  assert.equal(budgetDecision({ total: 80, unknown: 0 }, { total: 5, unknown: 0 }, { maxTokens: 100, reviewPercent: 10, reserveTokens: 10 }).allowed, true);
  assert.equal(budgetDecision({ total: 85, unknown: 0 }, { total: 0, unknown: 0 }, { maxTokens: 100, reviewPercent: 10, reserveTokens: 6 }).allowed, false);
});

test('tracks purpose and role, and accepts usage embedded in a stream chunk', () => {
  const usage = newUsage();
  recordUsage(usage, { seq: 1, type: 'assistant/attempt', data: {
    turn: 1, step: 1, role: 'assistant', stream: [{ type: 'usage', usage: { inputTokens: 8, outputTokens: 2 } }]
  } }, 'review');
  const summary = usageSummary(usage);
  assert.equal(summary.byRole.assistant.total, 10);
  assert.equal(summary.work.total, 0);
  assert.equal(summary.review.total, 10);
});

test('uses a seq high-water mark and never merges anonymous settlements', () => {
  const usage = newUsage();
  recordUsage(usage, usageEvent(10, 1, 1, { inputTokens: 2, outputTokens: 1 }));
  recordUsage(usage, usageEvent(9, 1, 1, { inputTokens: 200, outputTokens: 100 }));
  assert.equal(usageSummary(usage).total, 3);
  recordUsage(usage, { seq: 11, type: 'assistant/message', data: { usage: { inputTokens: 4, outputTokens: 2 } } });
  recordUsage(usage, { seq: 12, type: 'assistant/message', data: { usage: { inputTokens: 5, outputTokens: 2 } } });
  const summary = usageSummary(JSON.parse(JSON.stringify(usage)));
  assert.equal(summary.total, 16);
  assert.equal(summary.calls, 3);
  assert.equal(Array.isArray(usage.events), false);
  assert.equal(Array.isArray(usage.calls), false);
});

test('assistant attempt finish closes its replacement slot', () => {
  const usage = newUsage();
  recordUsage(usage, { seq: 1, type: 'assistant/attempt', data: {
    turn: 1, step: 1, stream: [
      { type: 'usage', usage: { inputTokens: 4, outputTokens: 1 } },
      { type: 'finish', finish: 'stop' }
    ]
  } });
  recordUsage(usage, usageEvent(2, 1, 1, { inputTokens: 8, outputTokens: 1 }));
  assert.equal(usageSummary(usage).total, 14);
  assert.equal(usageSummary(usage).calls, 2);
});
