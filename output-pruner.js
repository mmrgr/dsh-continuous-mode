// Lossless, idempotent post-execute output folding for high-noise tool results.
// Never mutates the durable session log or hides failure stacks.

const ALREADY_PRUNED = /middle pruned|output capped|\[\.\.\. omitted \d+ /i
const FAIL_LINE = /\b(?:FAIL(?:ED)?|ERROR|Traceback|AssertionError|Exception)\b/i

export function pruneToolOutput(call, obs, rawText, {
  enabled = true,
  testLineThreshold = 80,
  searchLineThreshold = 120,
  searchCharThreshold = 12288,
  webCharThreshold = 10240,
  webLineThreshold = 140,
  shellLineThreshold = 160,
  shellCharThreshold = 12288,
  readCharThreshold = 24576,
} = {}) {
  if (!enabled || typeof rawText !== 'string' || !rawText) return null
  if (ALREADY_PRUNED.test(rawText)) return null
  // Never prune failed outputs: small models need exact error context.
  if (obs?.failed || FAIL_LINE.test(rawText) && !obs?.suite) return null

  const lines = rawText.split(/\r?\n/)

  // 1) Fold verbose *passing* test output while preserving header & summary.
  if (obs?.suite?.test && !obs.failed && obs.outcome === 'result' && lines.length > testLineThreshold) {
    const headCount = 5
    // Find the start of the summary trailer (Ran N tests... / Test Suites / # tests).
    let tailStart = Math.max(headCount, lines.length - 12)
    for (let i = lines.length - 1; i >= headCount; i--) {
      if (/^(?:---+|\s*Ran \d+ tests? in |\s*Test Suites:|\s*# tests\b)/i.test(lines[i])) {
        tailStart = Math.min(tailStart, i)
        if (/^---+$/.test(lines[i])) break
      }
    }
    if (tailStart > headCount + 10) {
      const omitted = tailStart - headCount
      // Safety check: refuse to fold if any omitted line looks like a failure.
      const middle = lines.slice(headCount, tailStart)
      if (!middle.some(l => /^(?:FAIL(?:ED)?|ERROR)(?::|\s|$)|Traceback/i.test(l))) {
        return [
          ...lines.slice(0, headCount),
          `[... omitted ${omitted} passing lines; full output in session log ...]`,
          ...lines.slice(tailStart),
        ].join('\n')
      }
    }
  }

  // 2) Fold oversized grep/glob/listing outputs while keeping group counts & sample paths.
  const isSearchOrList = /^(?:grep|glob)$/i.test(call?.name ?? '') ||
    (obs?.kind === 'shell' && /^\s*(?:rg|grep|git grep|select-string|get-childitem|ls|dir)\b/i.test(String(obs?.args?.command ?? '')))
  if (isSearchOrList && (lines.length > searchLineThreshold || rawText.length > searchCharThreshold)) {
    const headCount = 40
    const tailCount = 15
    if (lines.length > headCount + tailCount + 5) {
      const omitted = lines.length - headCount - tailCount
      return [
        ...lines.slice(0, headCount),
        `[... omitted ${omitted} output lines (${rawText.length} chars total); narrow your path or pattern to inspect more ...]`,
        ...lines.slice(lines.length - tailCount),
      ].join('\n')
    }
    if (rawText.length > searchCharThreshold) {
      const head = rawText.slice(0, 6000)
      const tail = rawText.slice(-2000)
      const omittedChars = rawText.length - head.length - tail.length
      return `${head}\n[... omitted ${omittedChars} chars; narrow your path or pattern to inspect more ...]\n${tail}`
    }
  }

  // 3) Fold oversized web_fetch / web_search outputs while preserving head, URL/title clues and tail.
  const isWeb = /^(?:web_fetch|web_search|search|fetch_url)$/i.test(call?.name ?? '')
  if (isWeb && (rawText.length > webCharThreshold || lines.length > webLineThreshold)) {
    const head = rawText.slice(0, 5000)
    const tail = rawText.slice(-1500)
    const middle = rawText.slice(5000, Math.max(5000, rawText.length - 1500))
    const omittedChars = middle.length
    if (omittedChars > 1024) {
      const clues = []
      const seenClue = new Set()
      for (const m of middle.matchAll(/https?:\/\/[^\s"'<>)\]]{8,140}/g)) {
        const u = m[0]
        if (!seenClue.has(u)) {
          seenClue.add(u)
          clues.push(u)
          if (clues.length >= 8) break
        }
      }
      const clueBlock = clues.length ? `\n[links found in omitted section: ${clues.join(' | ')}]` : ''
      return `${head}\n[... omitted ${omittedChars} chars from ${call?.name ?? 'web_fetch'}; full output in session log ...]${clueBlock}\n${tail}`
    }
  }

  // 4) Fold oversized non-test, non-failing shell stdout (e.g. Python dumps / HTML extraction).
  if (obs?.kind === 'shell' && !obs?.suite?.test && (lines.length > shellLineThreshold || rawText.length > shellCharThreshold)) {
    const headCount = 40
    const tailCount = 20
    if (lines.length > headCount + tailCount + 10) {
      const omitted = lines.length - headCount - tailCount
      return [
        ...lines.slice(0, headCount),
        `[... omitted ${omitted} shell output lines (${rawText.length} chars total); full output in session log ...]`,
        ...lines.slice(lines.length - tailCount),
      ].join('\n')
    }
    if (rawText.length > shellCharThreshold) {
      const head = rawText.slice(0, 6000)
      const tail = rawText.slice(-2000)
      const omittedChars = rawText.length - head.length - tail.length
      if (omittedChars > 1024) {
        return `${head}\n[... omitted ${omittedChars} chars of shell output; full output in session log ...]\n${tail}`
      }
    }
  }

  // 5) Fold oversized full-file read dumps (>24 KB without explicit offset) to protect context window.
  const isRead = /^(?:read|read_file)$/i.test(call?.name ?? '')
  const hasOffset = Number(obs?.args?.offset) > 1 || Number(obs?.args?.StartLine) > 1
  if (isRead && !hasOffset && rawText.length > readCharThreshold && lines.length > 100) {
    const headCount = 60
    const tailCount = 25
    const omitted = lines.length - headCount - tailCount
    if (omitted > 10) {
      return [
        ...lines.slice(0, headCount),
        `[... omitted ${omitted} lines (${rawText.length} chars total); use offset/limit to inspect specific ranges ...]`,
        ...lines.slice(lines.length - tailCount),
      ].join('\n')
    }
  }

  return null
}

// Deterministic Windows PowerShell 5.1 syntax pre-flight.
// Rejects only 100%-guaranteed parse errors (top-level unquoted && or ||).
function consumeHereString(cmd, start) {
  const mark = cmd[start + 1]
  if (cmd[start] !== '@' || (mark !== "'" && mark !== '"')) return -1
  const nl = cmd.indexOf('\n', start + 2)
  if (nl < 0) return -1
  if (!/^[ \t\r]*$/.test(cmd.slice(start + 2, nl))) return -1
  const close = mark + '@'
  let pos = nl + 1
  while (pos <= cmd.length) {
    if (cmd.startsWith(close, pos)) return pos + close.length
    const nextNl = cmd.indexOf('\n', pos)
    if (nextNl < 0) break
    pos = nextNl + 1
  }
  return cmd.length
}

export function ps51SyntaxError(name, args, platform = process.platform) {
  if (platform !== 'win32' || !/^pwsh(?:_persistent)?$/i.test(name ?? '')) return null
  const cmd = String(args?.command ?? args?.cmd ?? '')
  if (!cmd || (!cmd.includes('&&') && !cmd.includes('||'))) return null
  let quote = ''
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '@' && (cmd[i + 1] === "'" || cmd[i + 1] === '"')) {
      const end = consumeHereString(cmd, i)
      if (end > i) {
        i = end - 1
        continue
      }
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
      return '[continuous:shell-syntax] Windows PowerShell 5.1 不支持 && / ||，请改用分号 ; 分隔命令（并按需检查 $? 或 $LASTEXITCODE）。'
    }
  }
  return null
}
