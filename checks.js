// A named acceptance command is a requirement, not a hint. We only match a
// small grammar. Never interpolate, execute, or persist a tool's command here.
import { relative, resolve } from 'node:path'
import { activeText } from './contract.js'

const names = String.raw`(?:python(?:3)?(?: -(?:B|u))* -m (?:pytest|unittest)|python(?:3)? run_tests\.py|pytest|vitest|jest|ctest|go test|cargo test|dotnet test|node --test|(?:npm|pnpm|yarn|bun)(?: run)? (?:test|check|build))`
const invoked = new RegExp('^('+names+')(?=\\s|$)','i')
const mentioned = new RegExp('\\b('+names+')(?![\\w:-])','gi')
const explicit = /(?:运行|执行|跑通|通过|重跑|验收|请跑|必须跑|务必跑|(?:^|\s)(?:run|execute|rerun|pass)\b)/i
const negative = /(?:不必|不用|无需|不要|禁止|不得|不能|不允许|暂不|do not|don't|never|skip)\s*(?:再|重新)?(?:执行|运行|跑|run)?\s*(?:\x60|["'])?$/i
const cleanName = value => value.toLowerCase().replace(/\s+/g,' ').replace(/^(python3?)(?: -[bu])+ -m /,'$1 -m ').replace(/^(npm|pnpm|yarn|bun) run test$/, '$1 test')

export function mentionedRunners(text) {
  return [...text.matchAll(mentioned)].map(m=>cleanName(m[1]))
}

export function invocation(command) {
  const text = command.trim()
  if (/[;&|\x60\r\n<>]|\$\(/.test(text)) return null
  const match = invoked.exec(text)
  if (!match) return null
  const runner = cleanName(match[1])
  const args=text.slice(match[0].length).trim()
  // A project's filtered wrapper is not proof of the entire suite.
  if (runner.endsWith(' run_tests.py') && args) return null
  return { runner, args, test:!/\b(?:build|check)$/.test(runner) }
}

// Recognize limited, inspectable PowerShell test wrappers that capture output
// to a variable/log file and echo EXIT=$LASTEXITCODE. Never recognize log reads
// or echo/Write-Output spoof lines.
export function extractWrappedTest(command) {
  const text = String(command ?? '').trim()
  if (!text) return null
  const direct = invocation(text)
  if (direct) return direct
  // Strip safe leading directory creation or harmless $env:VAR='...' assignment.
  let body = text.replace(/^\s*(?:\$env:[a-z_][a-z0-9_]*\s*=\s*(['"])[^'"\r\n]*\1\s*;\s*)+/i, '')
  body = body.replace(/^\s*new-item\s+[^;\r\n]+\|\s*out-null\s*;\s*/i, '')
  // Also allow a plain env-prefixed direct invocation: $env:PYTHONPATH='.'; python -m unittest ...
  const directAfterEnv = invocation(body)
  if (directAfterEnv?.test) return { ...directAfterEnv, wrapped: true }
  const match = body.match(/^(?:\$[a-z_][a-z0-9_]*\s*=\s*&\s*)?((?:python3?(?: -(?:B|u))* -m (?:pytest|unittest)|python3? run_tests\.py|pytest|node --test|npm test|go test|cargo test|dotnet test)[^;\r\n|&<>]*?)(?:\s+2>&1)?\s*\|\s*(?:out-string(?:\s+-width\s+\d+)?|tee-object\s+[^;\r\n|]+)(?:\s*;[\s\S]*)?$/i)
  if (!match) return null
  const inner = match[1].trim()
  const suite = invocation(inner)
  if (!suite?.test) return null
  // Reject commands that spoof output via Write-Output/Write-Host/echo/printf "Ran ... OK"
  const tail = body.slice(match[1].length)
  if (/(?:write-output|write-host|echo|printf)\s+["'][^"']*\b(?:ran\s+\d+\s+tests?|passed|ok)\b/i.test(tail)) return null
  return { ...suite, wrapped: true }
}

// Strip trailing EXIT=0 printed by a recognized PowerShell wrapper only.
export function stripWrapperExit(text) {
  const value = String(text ?? '')
  const m = value.match(/([\s\S]*?)(?:\r?\n)+\s*EXIT=(\d+)\s*$/i)
  if (!m) return { body: value, exitCode: null }
  return { body: m[1], exitCode: Number(m[2]) }
}

export function unittestCount(text, allowExitTrailer = false) {
  const source = allowExitTrailer ? stripWrapperExit(text).body : String(text ?? '')
  const matches=[...source.matchAll(/^Ran (\d+) tests? in [\d.]+s[ \t]*\r?$/gm)]
  if (matches.length!==1 || !/\nOK\s*$/.test(source) ||
      !/^Ran \d+ tests? in [\d.]+s\s+OK\s*$/.test(source.slice(matches[0].index)) ||
      /^(?:FAIL(?:ED)?|ERROR)(?::|\s|$)|\.\.\. skipped\b/im.test(source)) return
  const n=Number(matches[0][1])
  if (Number.isSafeInteger(n) && n>0) return n
}

export function suiteOutcome(command,text) {
  const trimmed = String(command ?? '').trim()
  const wrapped = extractWrappedTest(trimmed)
  const isUnittest = /^python3?(?:\s+-[Bu])*\s+(?:run_tests\.py|-m\s+unittest)(?:\s|$)/i.test(trimmed) ||
    (wrapped && / (?:run_tests\.py|-m unittest)$/.test(wrapped.runner))
  if (wrapped?.wrapped) {
    const { exitCode } = stripWrapperExit(text)
    if (exitCode != null && exitCode !== 0) return 'failed'
  }
  const source = wrapped?.wrapped ? stripWrapperExit(text).body : String(text ?? '')
  if (isUnittest) {
    if (/^(?:FAIL(?:ED)?|ERROR)(?::|\s|$)/im.test(source)) return 'failed'
    if (/^Ran 0 tests? in /m.test(source)) return 'empty'
    const count=unittestCount(text, !!wrapped?.wrapped)
    if (count==null) return 'probe'
    // The local wrapper is not a trusted test runner. A lone summary or
    // a filtered command cannot discharge a workspace-wide observation.
    if (/run_tests\.py/i.test(wrapped?.runner ?? trimmed)) {
      const cases=source.match(/^.+ \.\.\. ok[ \t]*\r?$/gm)
      if (cases?.length!==count) return 'probe'
    }
    // Scoped runs (e.g. discover -s tests -v) return 'result' so facts.suites
    // records them with full=false; completeSuite() still gates full coverage.
    if (!wrapped?.wrapped && !/^python3?(?:\s+-[Bu])*\s+(?:run_tests\.py|-m unittest(?: discover(?: -s\s+\S+)?(?: -p\s+\S+)?)?(?: -v)?)$/i.test(trimmed)) return 'probe'
    return 'result'
  }
  if (/--(?:help|version|listTests|collect-only|dry-run|list|showConfig)\b/.test(trimmed)) return 'probe'
  if (/(?:\b[1-9]\d*\s+(?:failed|failures?|errors?)\b|\b(?:failed|failures|errors)\s*:\s*[1-9]\d*\b|^(?:#\s*fail\s+[1-9]\d*|not ok\s+\d+|FAIL(?:\s|$)|FAILED\s+\S+))/im.test(source)) return 'failed'
  if (/\b(?:0 (?:tests?(?!\s+(?:failures?|errors?))|passed)|tests?[: ]+0|no tests (?:ran|found|collected)|collected 0 items)\b/i.test(source)) return 'empty'
  return 'result'
}

// Each row is an AND obligation. Only alternatives joined directly with
// "or" share a row. Backticks specify an exact argument string.
export function namedChecks(requests) {
  const groups = [], forbidden = new Set()
  for (const request of requests) {
    let n = 0
    for (const line of activeText(request).split(/[。；;！？\n]/)) {
      if (/^\s*(?:(?:替换|更正|replace)\s*U\d+(?:\.\d+)?\s*[:：]\s*)?阶段\s*[\p{L}\d_-]+(?:\s*依赖[^:：]+)?\s*[:：]\s*运行\s*\x60[^\x60]+\x60\s*$/iu.test(line)) continue
      let priorEnd, group
      for (const match of line.matchAll(mentioned)) {
        if (priorEnd != null && match.index < priorEnd) continue
        const prefix = line.slice(0,match.index)
        const tail = line.slice(match.index+match[0].length)
        if (negative.test(prefix)) {
          forbidden.add(cleanName(match[1]))
          continue
        }
        const standalone = /^[\s\x60]*$/.test(prefix) && /^(?:[\s\x60.]*$|\s+(?:和|或|and\b|or\b|[-./*]))/i.test(tail)
        if (priorEnd == null && !explicit.test(prefix) && !/^\s*\x60?\s*(?:必须|应|须|must)\s*(?:通过|pass)/i.test(tail) &&
            !standalone) continue
        const runner = cleanName(match[1])
        if (/\b(?:build|check)$/.test(runner)) continue
        const quoted = prefix.endsWith('\x60') && tail.includes('\x60')
        // Avoid interpreting trailing English prose as a test selector.
        // Unquoted parameters must start with a flag, pattern or path.
        const args = quoted ? tail.slice(0,tail.indexOf('\x60')).trim()
          : !/^\s+(?:[-./*]|[\w-]+[./\\])/.test(tail) ? ''
          : (tail.match(/^(?:[ \t]+(?!(?:and|or|then|before|after)\b)[-./\w:*\\=@]+)+/i)?.[0] ?? '').trim().replace(/(?<!\.)\.$/,'')
        const joiner = priorEnd == null ? '' : line.slice(priorEnd,match.index)
        if (!group || !/^[\s\x60,，]*(?:或者?|or)[\s\x60]*$/i.test(joiner)) {
          group = { id:'U'+request.seq+':'+(++n), options:[] }
          groups.push(group)
        }
        group.options.push({runner,args})
        priorEnd = match.index+match[0].length+(quoted ? tail.indexOf('\x60')+1 : tail.indexOf(args)+args.length)
      }
    }
  }
  return {groups, forbidden:[...forbidden]}
}

export function prohibitedTest(command,rules) {
  if (!rules.skipTests && !rules.forbidden.length) return false
  if (/^\s*(?:rg|grep|git grep|select-string|echo|write-output)\s/i.test(command) && !/[;&|\r\n\x60$()]/.test(command)) return false
  for (const m of command.matchAll(mentioned)) {
    const runner=cleanName(m[1])
    if (rules.forbidden.includes(runner) || (rules.skipTests && !/\b(?:check|build)$/.test(runner))) return true
  }
  return false
}

export function invalidateTests(c) {
  c.completeSuiteEpoch=-1
  if (c.testGeneration >= 0 && !c.scopedTest) c.requireRetest = true
  c.scopedTest=false
  if (c.facts) c.facts.suites=[]
  c.lastSuite = c.testGeneration = -1
  c.testProofs = {}
}

export function creditChecks(c,groups,suite,seq) {
  c.testProofs ??= {}
  for (const {id,options} of groups) {
    if (options.some(x=>x.runner === suite.runner && x.args === suite.args)) {
      c.testProofs[id] = {seq,runner:suite.runner,generation:inputEpoch(c)}
    }
  }
}

export function missingChecks(c,groups) {
  return groups.filter(g=>c.testProofs?.[g.id]?.generation !== inputEpoch(c))
}

// The artifact epoch advances on *every* write. Only output-only report
// revisions can keep an older behavioral input epoch. Old ledgers default
// to a single epoch, never to a synthetic successful check.
export const inputEpoch = c => c.inputGeneration ?? c.generation

export function reportOutput(c, paths, rules, call, obs) {
  if (!rules || rules.documentInput || c.documentInput || c.linksUncertain ||
      c.unknownWrite || obs.failed || obs.pending || !paths.length ||
      !/^(write|edit|apply_patch)$/.test(call.name) ||
      /\*\*\* (?:Delete File|Move to):/.test(obs.args.patch ?? obs.args.input ?? '')) return false
  return paths.every(p=>{
    const path=(c.cwd ? relative(c.cwd,resolve(c.cwd,p)) : p).replaceAll('\\','/')
    return /^(?:README|DELIVERY|REPORT|TEST-RESULTS|CHANGELOG|SUMMARY|交付说明)\.md$/i.test(path)
  })
}

export function advanceVersion(c, report=false) {
  const input=inputEpoch(c)
  c.generation++
  // Unknown wrappers, builds and filtered invocations may consume docs.
  const independent=report && c.testGeneration===input && c.facts?.suites.length &&
    c.facts.suites.some(r=>r.seq===c.testSeq) &&
    c.facts.suites.every(r=>r.passed && r.full && /^(python3? (?:run_tests\.py|-m (?:unittest|pytest))|pytest|node --test|go test)$/.test(r.runner))
  c.inputGeneration=independent ? input : c.generation
  if (!independent) invalidateTests(c)
}

export function noteDocumentInput(c, text) {
  if (!c.documentInput && /(?:\b(?:readme|report|delivery|test-results)\.md\b|\*\.md\b|\bdoctest\b|--doctest|\.md['"]\s*\))/i.test(text)) {
    c.documentInput=true
    if (inputEpoch(c)!==c.generation) {
      c.inputGeneration=c.generation
      invalidateTests(c)
      c.invalidations++
    }
  }
}

export function suiteObserves(runner,path) {
  if (path==='*') return true
  if (/^(?:python3? |pytest)/.test(runner)) return /\.pyw?$/i.test(path)
  if (/^(?:node |npm |pnpm |yarn |bun |jest|vitest)/.test(runner)) return /\.[cm]?[jt]sx?$/i.test(path)
  if (runner==='go test') return /\.go$/i.test(path)
  if (runner==='cargo test') return /\.rs$/i.test(path)
  if (runner==='dotnet test') return /\.(cs|fs|vb)$/i.test(path)
  return runner==='ctest' && /\.[ch](?:pp|xx)?$/i.test(path)
}
