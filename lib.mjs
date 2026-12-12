// Shared helpers for the company engine: config, Claude Office events,
// OmniRoute calls, headless Claude (Opus / Sonnet) calls, JSON extraction.

import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { parseRef, provider, keyOf, baseUrl, cachedModels } from './providers.mjs'

export const HERE = dirname(fileURLToPath(import.meta.url))

// .env next to this file (gitignored); real environment variables win.
;(function loadDotEnv() {
  const p = join(HERE, '.env')
  if (!existsSync(p)) return
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
})()

export const OMNI = (process.env.OMNIROUTE_URL || 'http://localhost:20128/v1').replace(/\/$/, '')
export const OFFICE = (process.env.OFFICE_URL || 'http://127.0.0.1:3334').replace(/\/$/, '')
const API_KEY = process.env.OMNIROUTE_API_KEY || ''
export const TIMEOUT_MS = Number(process.env.BRIDGE_TIMEOUT_MS || 180000)
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude'

export const sleep = ms => new Promise(r => setTimeout(r, ms))
export class ModelError extends Error {}

// ---------- Claude Office ----------
let officeToken
let officeWarned = false
export async function office(event) {
  if (officeToken === undefined) {
    try { officeToken = readFileSync(join(homedir(), '.agent-office', 'auth-token'), 'utf8').trim() } catch { officeToken = null }
  }
  if (!officeToken) return
  try {
    const res = await fetch(`${OFFICE}/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${officeToken}` },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok && !officeWarned) { officeWarned = true; console.warn(`[office] ${event.type} -> HTTP ${res.status}`) }
  } catch (err) {
    if (!officeWarned) { officeWarned = true; console.warn(`[office] unreachable (${err.message}); continuing without it`) }
  }
}

// ---------- AI providers (OmniRoute is one of them, and optional) ----------
export function hasApiKey() { return !!API_KEY }

// Models that just answered "too many requests" rest for a minute; the office
// skips them meanwhile so another bot covers.
const cooling = new Map()
export const coolingLeft = ref => Math.max(0, (cooling.get(ref) || 0) - Date.now())
export const isCooling = ref => coolingLeft(ref) > 0

// Free models stop at a small default length unless asked for more, which cut
// workers' files off mid-line. Ask for a long reply; if the model still stops
// because of the length limit, ask it to go on and join the parts.
export const MAX_TOKENS = Number(process.env.CHAT_MAX_TOKENS || 16000)
export const MAX_CONTINUES = Number(process.env.CHAT_MAX_CONTINUES || 3)
const CONTINUE_ASK = 'You were cut off. Continue exactly where you stopped: no repeat, no preamble, no summary. If you were inside a code block, keep writing inside it.'

async function chatOnce(target, messages, timeoutMs, maxTokens) {
  const { url, key, model, ref } = target
  let res
  try {
    res = await fetch(`${url}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, messages, stream: false, ...(maxTokens ? { max_tokens: maxTokens } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new ModelError(err.name === 'TimeoutError' ? `timeout after ${timeoutMs} ms` : `network: ${err.cause?.code || err.message}`)
  }
  const text = await res.text()
  if (res.status === 429) {
    const wait = Math.min(600, Number(res.headers.get('retry-after')) || 60)
    cooling.set(ref, Date.now() + wait * 1000)
    throw new ModelError(`HTTP 429 (busy, resting ${wait} s): ${text.slice(0, 120)}`)
  }
  if (!res.ok) throw new ModelError(`HTTP ${res.status}: ${text.slice(0, 160)}`)
  let body
  try { body = JSON.parse(text) } catch { throw new ModelError('response was not JSON') }
  if (body.error) throw new ModelError(`error: ${JSON.stringify(body.error).slice(0, 160)}`)
  const choice = body.choices?.[0] || {}
  const content = choice.message?.content
  return { content: typeof content === 'string' ? content : '', finish: choice.finish_reason, tokens: body.usage?.total_tokens || 0 }
}

// ref: "<provider>::<model>" or a bare OmniRoute model name (see providers.mjs).
// Paid models are refused unless opts.allowPaid; the Claude provider runs on
// your Claude plan through the CLI (claudeCli, below).
export async function chat(ref, system, user, timeoutMs = TIMEOUT_MS, opts = {}) {
  const { provider: pid, model } = parseRef(ref)
  const p = provider(pid)
  if (!p) throw new ModelError(`unknown provider "${pid}"`)
  if (!opts.allowPaid) {
    const known = cachedModels(pid)?.list.find(m => m.id === model)
    if (p.free === 'none' || (known && !known.free)) throw new ModelError('refused: paid model, and paid models are off in the settings')
  }
  if (p.kind === 'claude') {
    const r = await claudeCli(model, system, user, Math.max(timeoutMs, 300000))
    return { content: r.content, tokens: 0, parts: 1, truncated: false }
  }
  const key = pid === 'omniroute' ? (keyOf(p) || API_KEY) : keyOf(p)
  if (!p.keyless && !key) throw new ModelError(`${p.name} has no key (add it in Bots & keys)`)
  const target = { url: baseUrl(p), key, model, ref }
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }]
  let r
  try { r = await chatOnce(target, messages, timeoutMs, MAX_TOKENS) } catch (err) {
    // some providers refuse a max_tokens above their own limit: retry with their default
    if (!(err instanceof ModelError) || !/HTTP 4\d\d/.test(err.message) || !/token/i.test(err.message)) throw err
    r = await chatOnce(target, messages, timeoutMs, 0)
  }
  if (!r.content.trim()) throw new ModelError('empty response')
  let content = r.content, tokens = r.tokens, parts = 1
  while (r.finish === 'length' && parts <= MAX_CONTINUES) {
    messages.push({ role: 'assistant', content: r.content }, { role: 'user', content: CONTINUE_ASK })
    try { r = await chatOnce(target, messages, timeoutMs, MAX_TOKENS) } catch { break } // keep what we have
    if (!r.content.trim()) break
    content += r.content; tokens += r.tokens; parts++
  }
  return { content, tokens, parts, truncated: r.finish === 'length' }
}

// ---------- headless Claude Code (Opus / Sonnet) ----------
// Pay-nothing guard: Claude calls run only on the claude.ai subscription
// login (Pro/Max usage limits, no per-call bill). Any variable that would
// switch the CLI to pay-per-use API billing is removed from the child, and
// if the login is not a subscription, Claude calls are refused outright
// (the roles then fall back to free OmniRoute models).
const PAID_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'AWS_BEARER_TOKEN_BEDROCK']
function subscriptionEnv() {
  const env = { ...process.env }
  for (const k of PAID_ENV) delete env[k]
  delete env.ANTHROPIC_BASE_URL // never route through another endpoint
  return env
}
let subscriptionCheck
export function checkSubscription() {
  subscriptionCheck ??= new Promise(resolve => {
    let out = ''
    let child
    try { child = spawn(CLAUDE_BIN, ['auth', 'status'], { env: subscriptionEnv(), windowsHide: true }) } catch (err) { return resolve({ ok: false, why: err.message }) }
    child.stdout.on('data', d => { out += d })
    child.on('error', err => resolve({ ok: false, why: err.message }))
    child.on('close', () => {
      let s
      try { s = JSON.parse(out) } catch { return resolve({ ok: false, why: 'could not read `claude auth status`' }) }
      const ok = s.loggedIn && s.authMethod === 'claude.ai' && (s.apiProvider ?? 'firstParty') === 'firstParty' && !!s.subscriptionType
      resolve({ ok, plan: s.subscriptionType, why: ok ? '' : `claude is logged in by "${s.authMethod}", not a claude.ai subscription` })
    })
  })
  return subscriptionCheck
}

export async function claudeCli(model, system, user, timeoutMs = TIMEOUT_MS) {
  const sub = await checkSubscription()
  if (!sub.ok) throw new ModelError(`refused, could cost money: ${sub.why}`)
  return new Promise((resolve, reject) => {
    const args = ['-p', '--model', model, '--tools', '', '--system-prompt', system,
      '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json']
    let child
    try {
      child = spawn(CLAUDE_BIN, args, { cwd: tmpdir(), env: subscriptionEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) { return reject(new ModelError(`claude CLI: ${err.message}`)) }
    let out = '', errOut = ''
    const timer = setTimeout(() => { child.kill(); reject(new ModelError(`claude CLI timeout after ${timeoutMs} ms`)) }, timeoutMs)
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { errOut += d })
    child.on('error', err => { clearTimeout(timer); reject(new ModelError(`claude CLI: ${err.message}`)) })
    child.on('close', code => {
      clearTimeout(timer)
      let body
      try { body = JSON.parse(out) } catch { return reject(new ModelError(`claude CLI exit ${code}: ${(errOut || out).slice(0, 160)}`)) }
      if (body.is_error || typeof body.result !== 'string' || !body.result.trim()) {
        return reject(new ModelError(`claude CLI: ${String(body.result || body.subtype || 'error').slice(0, 160)}`))
      }
      resolve({ content: body.result, model: Object.keys(body.modelUsage || {})[0] || model })
    })
    child.stdin.end(user)
  })
}

// ---------- Sonnet with your Claude Code toolbox ----------
// Same pay-nothing guard as claudeCli, but this call loads your Claude Code user
// settings, so Sonnet gets your claude.ai connectors, plugins, skills, agents and
// user MCP servers (OmniBrain = your Obsidian vault). Hooks are switched off.
// Built-in tools are limited to reading, web search, skills and subagents (no
// shell, no file writes). Mode "dontAsk": only the tools in `allow` run; any
// other call is refused and comes back in `denials`, so the CEO can approve it.
export const AGENT_BUILTINS = ['Read', 'Glob', 'Grep', 'Skill', 'WebSearch', 'Task', 'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool']

export function claudeAgent({ model, append, user, allow = [], settingsFile, resume, cwd, addDirs = [], onEvent = () => {}, initOnly = false, warmupMs = Number(process.env.OFFICE_MCP_WARMUP_MS || 8000), timeoutMs = 600000 }) {
  return checkSubscription().then(sub => {
    if (!sub.ok) throw new ModelError(`refused, could cost money: ${sub.why}`)
    return new Promise((resolve, reject) => {
      const args = ['-p', '--model', model, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--setting-sources', 'user', '--settings', settingsFile, '--permission-mode', 'dontAsk',
        '--tools', AGENT_BUILTINS.join(',')]
      if (allow.length) args.push('--allowedTools', allow.join(','))
      if (append) args.push('--append-system-prompt', append)
      for (const d of addDirs) args.push('--add-dir', d)
      if (resume) args.push('--resume', resume)
      let child
      try {
        child = spawn(CLAUDE_BIN, args, { cwd: cwd || tmpdir(), env: subscriptionEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      } catch (err) { return reject(new ModelError(`claude CLI: ${err.message}`)) }
      let buf = '', errOut = '', init = null, result = null, done = false
      const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v) }
      const timer = setTimeout(() => { child.kill(); finish(reject, new ModelError(`claude CLI timeout after ${timeoutMs} ms`)) }, timeoutMs)
      child.stdout.on('data', d => {
        buf += d
        let nl
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
          if (!line) continue
          let ev; try { ev = JSON.parse(line) } catch { continue }
          if (ev.type === 'system' && ev.subtype === 'init') {
            init = ev
            if (ev.apiKeySource && ev.apiKeySource !== 'none') { // would bill an API key: stop at once
              child.kill(); return finish(reject, new ModelError(`refused, could cost money: CLI wanted API key from ${ev.apiKeySource}`))
            }
            if (initOnly) { child.kill(); return finish(resolve, { init }) }
          }
          if (ev.type === 'result') result = ev
          try { onEvent(ev) } catch {}
        }
      })
      child.stderr.on('data', d => { errOut += d })
      child.on('error', err => finish(reject, new ModelError(`claude CLI: ${err.message}`)))
      child.on('close', code => {
        if (!result) return finish(reject, new ModelError(`claude CLI exit ${code}: ${errOut.slice(0, 160) || 'no result'}`))
        if (result.is_error && !result.result) return finish(reject, new ModelError(`claude CLI: ${String(result.subtype || 'error').slice(0, 160)}`))
        finish(resolve, {
          content: String(result.result || ''), sessionId: result.session_id, init,
          model: Object.keys(result.modelUsage || {})[0] || model,
          denials: (result.permission_denials || []).map(d => ({ tool: d.tool_name, input: d.tool_input })),
        })
      })
      // The CLI connects MCP servers while it waits for the prompt; the claude.ai
      // connectors need a few seconds, so the prompt goes in after a short wait.
      setTimeout(() => {
        if (!done) child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: user } }) + '\n')
      }, warmupMs)
    })
  })
}

// First JSON object in a model reply (handles ```json fences and chatter).
export function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidates = [fenced?.[1], text]
  for (const c of candidates) {
    if (!c) continue
    const start = c.indexOf('{')
    const end = c.lastIndexOf('}')
    if (start === -1 || end <= start) continue
    try { return JSON.parse(c.slice(start, end + 1)) } catch {}
  }
  return null
}
