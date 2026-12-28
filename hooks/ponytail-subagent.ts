// ponytail — Claude Code SubagentStart hook
//
// SessionStart context is parent-thread only and never reaches subagents, so
// without this every Task-spawned agent runs ponytail-unaware.
// When ponytail mode is active, each subagent gets a short 2-3 line form of the rules (the full block stays in the parent session).
//
// Scoping (opt-in): set PONYTAIL_SUBAGENT_MATCHER to a regex and
// the ruleset is injected only into subagents whose agent_type matches. The
// regex is unanchored and case-insensitive — "explore|general" matches either,
// "^general$" is exact. Unset means inject into every subagent, as before.

import fs from 'node:fs'
import vm from 'node:vm'
import { getPonytailSubagentMatcher } from './env.ts'
import { readMode, STDIN_FALLBACK_MS, writeHookOutput } from './ponytail-runtime.ts'

const BOM_RE = /^\uFEFF/
const JSONL_RE = /\.jsonl$/

type SubagentPayload = {
  agent_type?: unknown
  agent_id?: unknown
  transcript_path?: unknown
}

const mode = readMode()

// Absent flag or off → ponytail isn't active; inject nothing.
if (!mode || mode === 'off') {
  process.exit(0)
}
const level: string = mode

const subagentText = (lvl: string) =>
  [
    `PONYTAIL MODE ACTIVE — level: ${lvl}. Make the smallest complete change your brief asks for: finish the callers, tests and fixtures it touches, and add nothing nobody asked for.`,
    'End with what you skipped or did not check, and any risk.',
    ...(lvl === 'ultra' ? ['Question the parts the need does not justify.'] : []),
  ].join('\n')

// A resumed subagent fires SubagentStart again; its own transcript shows whether it already has the text.
function alreadyTold({ agent_id, transcript_path }: SubagentPayload): boolean {
  if (!(typeof agent_id === 'string' && typeof transcript_path === 'string')) {
    return false
  }
  const file = `${transcript_path.replace(JSONL_RE, '')}/subagents/agent-${agent_id}.jsonl`
  const content = JSON.stringify(subagentText(level))
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .some((l) => l.includes('"hook_additional_context"') && l.includes(content))
  } catch {
    return false
  }
}

function inject(): void {
  try {
    writeHookOutput('SubagentStart', level, subagentText(level))
  } catch {
    // Silent fail — a stdout error at hook exit must not surface as a hook failure.
  }
}

// A bad regex must never crash the hook; treat it as "no matcher" and inject.
let matcherRe: RegExp | null = null
try {
  const matcher = getPonytailSubagentMatcher()
  if (matcher) {
    matcherRe = new RegExp(matcher, 'i')
  }
} catch {
  matcherRe = null
}

// Read the payload from stdin and skip only on a repeat or a definite mismatch.
// Missing/unparseable agent_type, a stdin error, or the timeout all
// fail open (inject), so scoping never silently drops the persona.
let input = ''
let done = false

function finish() {
  if (done) {
    return
  }
  done = true

  let agentType = ''
  let payload: SubagentPayload = {}
  try {
    // Strip UTF-8 BOM some shells prepend when piping (breaks JSON.parse)
    payload = JSON.parse(input.replace(BOM_RE, '')) ?? {}
    agentType = String(payload.agent_type || '').trim()
  } catch {
    // Unparseable payload — fall through and inject to be safe.
  }
  // .test() is synchronous, so a backtracking-heavy matcher like (a+)+$ would
  // block the event loop and the fallback timer below could never fire.
  // Run it under a vm timeout; a timeout fails open like every other doubt.
  let matches = true
  try {
    if (matcherRe && agentType) {
      matches = vm.runInNewContext('re.test(s)', { re: matcherRe, s: agentType }, { timeout: 100 })
    }
  } catch {
    matches = true
  }
  if (!matches || alreadyTold(payload)) {
    process.exit(0)
  }
  inject()
}

process.stdin.on('data', (chunk) => {
  input += chunk
})
// Exit on 'end' (not just finish()) so the ref'd fallback timer below can't
// add its full 1000ms to the normal fast path.
process.stdin.on('end', () => {
  finish()
  process.exit(0)
})
// Never block the session: recover on stdin error or a short fallback.
// The fallback stays ref'd: on Windows a stuck ref'd stdin keeps the loop
// alive and an unref'd timer is never scheduled, so the hook hung to the
// external watchdog instead of exiting at 1s.
process.stdin.on('error', () => {
  finish()
  process.exit(0)
})
setTimeout(() => {
  finish()
  process.exit(0)
}, STDIN_FALLBACK_MS)
