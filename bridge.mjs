#!/usr/bin/env node
// AI Office Bridge
// Runs Manager -> Planner -> Builder -> Reviewer over free models served by
// OmniRoute (OpenAI-style API) and shows each step in Claude Office.
//
// Usage:
//   node bridge.mjs "your goal"          run the pipeline
//   node bridge.mjs --list-models        list models OmniRoute serves, and which count as free
//
// Config (environment, or a .env file next to this script; .env is gitignored):
//   OMNIROUTE_API_KEY     required. Never commit it.
//   OMNIROUTE_URL         default http://localhost:20128/v1
//   OFFICE_URL            default http://127.0.0.1:3334
//   BRIDGE_FREE_REGEX     which model ids count as free, default "free"
//   BRIDGE_TIMEOUT_MS     per model call, default 120000
//   BRIDGE_STEP_DELAY_MS  pause between office steps so the walk is visible, default 2500
// Optional models.json: { "Manager": ["id", ...], "Planner": [...], ... } pins
// each role's preferred models, tried in order before the shared fallbacks.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))

// ---------- config ----------
function loadDotEnv() {
  const p = join(HERE, '.env')
  if (!existsSync(p)) return
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}
loadDotEnv()

const OMNI = (process.env.OMNIROUTE_URL || 'http://localhost:20128/v1').replace(/\/$/, '')
const OFFICE = (process.env.OFFICE_URL || 'http://127.0.0.1:3334').replace(/\/$/, '')
const API_KEY = process.env.OMNIROUTE_API_KEY || ''
const FREE_RE = new RegExp(process.env.BRIDGE_FREE_REGEX || 'free', 'i')
// Free ids that are not chat models (image, video, audio, embeddings) or batch-only.
const EXCLUDE_RE = new RegExp(process.env.BRIDGE_EXCLUDE_REGEX || 'veo|seedance|lyria|sdxl|flux|image|hidream|controlnet|bge-|embedding|moondream|glimpse|:batch', 'i')
const TIMEOUT_MS = Number(process.env.BRIDGE_TIMEOUT_MS || 120000)
const STEP_DELAY_MS = Number(process.env.BRIDGE_STEP_DELAY_MS || 2500)

function officeToken() {
  try { return readFileSync(join(homedir(), '.agent-office', 'auth-token'), 'utf8').trim() } catch { return null }
}
const OFFICE_TOKEN = officeToken()

const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---------- roles ----------
// `sprite` picks one of the office's existing character sprites; the visible
// name is "Role - model".
const ROLES = [
  {
    name: 'Manager', sprite: 'general-purpose',
    task: 'Turn the goal into a clear brief',
    system: 'You are the Manager of a small AI team. Rewrite the goal as a short, concrete brief: objective, scope, constraints, and 3-5 acceptance criteria. Be concise. Markdown.',
    input: ctx => `Goal:\n${ctx.goal}`,
  },
  {
    name: 'Planner', sprite: 'test-engineer',
    task: 'Break the brief into steps',
    system: 'You are the Planner. Given a brief, produce a numbered, minimal step-by-step plan the Builder can follow. Name any files or sections to produce. Markdown.',
    input: ctx => `Goal:\n${ctx.goal}\n\nManager brief:\n${ctx.outputs.Manager}`,
  },
  {
    name: 'Builder', sprite: 'fullstack-developer',
    task: 'Build the deliverable from the plan',
    system: 'You are the Builder. Follow the plan and produce the complete deliverable (code in fenced blocks with file names, or finished text). No placeholders. Markdown.',
    input: ctx => `Goal:\n${ctx.goal}\n\nBrief:\n${ctx.outputs.Manager}\n\nPlan:\n${ctx.outputs.Planner}`,
  },
  {
    name: 'Reviewer', sprite: 'code-reviewer',
    task: 'Review the deliverable against the brief',
    system: 'You are the Reviewer. Check the deliverable against the brief\'s acceptance criteria. Start with "VERDICT: PASS" or "VERDICT: REVISE", then list concrete issues and fixes. Markdown.',
    input: ctx => `Brief:\n${ctx.outputs.Manager}\n\nDeliverable:\n${ctx.outputs.Builder}`,
  },
]

// ---------- office ----------
let officeWarned = false
async function office(event) {
  if (!OFFICE_TOKEN) {
    if (!officeWarned) console.warn('[office] no ~/.agent-office/auth-token; events not sent')
    officeWarned = true
    return
  }
  try {
    const res = await fetch(`${OFFICE}/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OFFICE_TOKEN}` },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) console.warn(`[office] ${event.type} -> HTTP ${res.status} ${await res.text().catch(() => '')}`)
  } catch (err) {
    if (!officeWarned) console.warn(`[office] unreachable (${err.message}); continuing without the office`)
    officeWarned = true
  }
}

// ---------- OmniRoute ----------
function authHeaders() {
  return API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}
}

async function listModels() {
  const res = await fetch(`${OMNI}/models`, { headers: authHeaders(), signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`GET /models -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const body = await res.json()
  return (body.data || body.models || []).map(m => (typeof m === 'string' ? m : m.id)).filter(Boolean)
}

class ModelError extends Error {}

async function chat(model, system, user) {
  let res
  try {
    res = await fetch(`${OMNI}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], stream: false }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw new ModelError(err.name === 'TimeoutError' ? `timeout after ${TIMEOUT_MS} ms` : `network: ${err.message}`)
  }
  const text = await res.text()
  if (!res.ok) throw new ModelError(`HTTP ${res.status}: ${text.slice(0, 200)}`)
  let body
  try { body = JSON.parse(text) } catch { throw new ModelError('response was not JSON') }
  if (body.error) throw new ModelError(`error: ${JSON.stringify(body.error).slice(0, 200)}`)
  const content = body.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) throw new ModelError('empty response')
  return { content, usage: body.usage }
}

// ---------- model assignment ----------
function loadPins() {
  const p = join(HERE, 'models.json')
  if (!existsSync(p)) return {}
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch (err) { console.warn(`[models.json] ignored: ${err.message}`); return {} }
}

// Each role gets a different primary model; every other free model is a fallback.
function assignModels(free, pins) {
  const plan = {}
  ROLES.forEach((role, i) => {
    const pinned = (pins[role.name] || []).filter(Boolean)
    const rotated = free.length ? [...free.slice(i % free.length), ...free.slice(0, i % free.length)] : []
    plan[role.name] = [...new Set([...pinned, ...rotated])]
  })
  return plan
}

// ---------- run one role ----------
async function runRole(role, ctx, candidates, sessionId, runDir, idx) {
  const tried = []
  for (const model of candidates) {
    const agentId = `bridge-${role.name.toLowerCase()}-${randomUUID().slice(0, 8)}`
    const agentName = `${role.name} - ${model}`
    await office({ type: 'agent_spawned', sessionId, agent: { id: agentId, name: agentName, role: role.sprite, agentType: role.name, task: role.task } })
    await sleep(STEP_DELAY_MS)
    await office({ type: 'agent_working', sessionId, agentId, tool: 'OmniRoute', status: `calling ${model}` })
    console.log(`  ${agentName}: calling...`)
    const t0 = Date.now()
    try {
      const { content, usage } = await chat(model, role.system, role.input(ctx))
      const ms = Date.now() - t0
      const file = join(runDir, `${String(idx + 1).padStart(2, '0')}-${role.name.toLowerCase()}.md`)
      writeFileSync(file, `# ${role.name}\n\nModel: ${model}  \nTime: ${ms} ms${tried.length ? `  \nFell back after: ${tried.map(t => `${t.model} (${t.error})`).join('; ')}` : ''}\n\n---\n\n${content}\n`)
      await office({ type: 'agent_working', sessionId, agentId, tool: 'Write', status: `saved ${file.split(/[\\/]/).pop()}` })
      await sleep(STEP_DELAY_MS)
      await office({ type: 'agent_completed', sessionId, agentId, model, durationMs: ms, ...(usage?.total_tokens ? { tokens: usage.total_tokens } : {}), result: content.replace(/\s+/g, ' ').slice(0, 120) })
      console.log(`  ${agentName}: done in ${ms} ms -> ${file}`)
      return { role: role.name, model, ms, file, content, tried }
    } catch (err) {
      const msg = err instanceof ModelError ? err.message : `unexpected: ${err.message}`
      tried.push({ model, error: msg })
      console.warn(`  ${agentName}: FAILED (${msg}); trying next model`)
      await office({ type: 'agent_working', sessionId, agentId, tool: 'OmniRoute', failed: true, status: `${model} failed: ${msg.slice(0, 80)}` })
      await sleep(800)
      await office({ type: 'agent_completed', sessionId, agentId, result: `failed: ${msg.slice(0, 80)} - handing to next model` })
      await sleep(800)
    }
  }
  const e = new Error(`${role.name}: every model failed: ${tried.map(t => `${t.model} (${t.error})`).join('; ') || 'no candidate models'}`)
  e.tried = tried
  throw e
}

// ---------- main ----------
async function main() {
  const args = process.argv.slice(2)
  if (!API_KEY) {
    console.error('OMNIROUTE_API_KEY is not set. Put it in .env (gitignored) or the environment.')
    process.exit(2)
  }

  const all = await listModels()
  const free = all.filter(id => FREE_RE.test(id) && !EXCLUDE_RE.test(id))

  if (args[0] === '--list-models') {
    console.log(`${all.length} models, ${free.length} free chat models (match /${FREE_RE.source}/i, not /${EXCLUDE_RE.source}/i):`)
    for (const id of all) console.log(`${free.includes(id) ? '  [free] ' : '         '}${id}`)
    return
  }

  const goal = args.join(' ').trim()
  if (!goal) { console.error('Usage: node bridge.mjs "your goal"'); process.exit(2) }

  const pins = loadPins()
  if (!free.length && !Object.keys(pins).length) throw new Error(`No model id matches /${FREE_RE.source}/i and models.json pins nothing. Run --list-models.`)
  const plan = assignModels(free, pins)

  const runId = new Date().toISOString().replace(/[:.]/g, '-')
  const runDir = join(HERE, 'results', runId)
  mkdirSync(runDir, { recursive: true })
  const sessionId = `bridge-${runId}`
  const project = 'AI Office Bridge'

  console.log(`Goal: ${goal}\nRun: ${runDir}`)
  for (const r of ROLES) console.log(`  ${r.name}: ${plan[r.name].slice(0, 3).join(', ')}${plan[r.name].length > 3 ? ` (+${plan[r.name].length - 3} fallbacks)` : ''}`)

  await office({ type: 'session_started', sessionId, project, cwd: HERE, source: 'startup', model: plan.Manager[0], title: goal.slice(0, 80) })
  await office({ type: 'task_created', sessionId, taskId: runId, subject: goal.slice(0, 80) })

  const ctx = { goal, outputs: {} }
  const steps = []
  let failure = null
  for (const [i, role] of ROLES.entries()) {
    try {
      const step = await runRole(role, ctx, plan[role.name], sessionId, runDir, i)
      ctx.outputs[role.name] = step.content
      steps.push(step)
    } catch (err) {
      failure = err.message
      steps.push({ role: role.name, model: null, error: err.message, tried: err.tried || [] })
      console.error(err.message)
      break
    }
  }

  const verdict = (ctx.outputs.Reviewer || '').match(/VERDICT:\s*(PASS|REVISE)/i)?.[1]?.toUpperCase() || null
  const summary = { goal, runId, ok: !failure, verdict, failure, steps: steps.map(({ content, ...s }) => s) }
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(summary, null, 2))

  if (!failure) await office({ type: 'task_completed', sessionId, taskId: runId, subject: goal.slice(0, 80) })
  await office({ type: 'session_ended', sessionId, reason: failure ? 'failed' : 'done' })

  console.log(failure ? `\nStopped: ${failure}` : `\nDone. Reviewer verdict: ${verdict ?? 'n/a'}`)
  console.log(`Results: ${runDir}`)
  process.exitCode = failure ? 1 : 0
}

main().catch(err => { console.error(`bridge: ${err.message}`); process.exit(1) })
