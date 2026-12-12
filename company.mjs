#!/usr/bin/env node
// AI Company: CEO (you) talks to the Team Lead (Sonnet). Sonnet plans, Opus
// advises Sonnet, you approve the plan, then Sonnet hands the tasks to the
// department leads (agency agents on Claude). Each lead briefs a free model,
// checks its work and sends it back (up to twice) if needed. Sonnet reports to you.
//
//   node company.mjs                         start the building at http://127.0.0.1:3335
//   node company.mjs goal "text"             tell Sonnet a goal (as CEO)
//   node company.mjs goal "text" --plan p.json
//        skip Sonnet's planning call: p.json is the plan, written in a Claude Code chat:
//        {"summary": "...", "tasks": [{"title": "...", "brief": "...", "department": "engineering"}]}
//   node company.mjs approve ["note"]        approve the plan that is waiting for you
//   node company.mjs changes "note"          send the plan back to Sonnet with a note
//
// Each run is saved under results/company/<run>/ and the report also goes to your
// Obsidian vault (company.json -> toolbox.reportsFolder). Events also go to Claude Office.
//
// Chat: every message to Sonnet runs on your Claude Code setup (connectors, plugins,
// skills, agents, the OmniBrain vault server). Reading tools run at once; a tool that
// changes something waits for your OK on an approval card. Big jobs go to the team.

import http from 'node:http'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, normalize, extname } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { HERE, office, chat, claudeCli, claudeAgent, AGENT_BUILTINS, checkSubscription, extractJson, ModelError, isCooling, sleep } from './lib.mjs'
import { PROVIDERS, provider, parseRef, makeRef, saveKey, fetchModels, cachedModels, guessDepartment, SKILL_FOR, loadRoster, saveRoster, botName, usable, isPaid, publicProviders } from './providers.mjs'

const PORT = Number(process.env.COMPANY_PORT || 3335)
const TOKEN_FILE = join(HERE, '.company-token')
const CFG = JSON.parse(readFileSync(join(HERE, 'company.json'), 'utf8'))
const PACE_MS = Number(process.env.COMPANY_PACE_MS || 1200) // lets the walks show
const DEPTS = CFG.departments
const deptName = id => DEPTS.find(d => d.id === id)?.name || id

// Worker bots: the models switched on in Bots & keys (office-roster.json).
// On the first start they are the workers from company.json (OmniRoute models),
// if OmniRoute is set up; otherwise the office starts with no bots.
let roster = loadRoster(process.env.OMNIROUTE_API_KEY ? CFG.workers : [])
const workers = () => roster.bots.filter(b => b.on).map(b => ({ ...b, model: b.ref, skill: b.skill || SKILL_FOR[b.department] || 'general tasks' }))
const workerRoom = w => ({ id: w.id, role: 'Worker', department: w.department, name: w.id, model: w.ref, skill: w.skill, provider: w.provider, status: 'idle', line: 'Free' })

// ---------------------------------------------------------------- state
const rooms = {
  ceo: { id: 'ceo', role: 'CEO', name: 'You', model: 'human', status: 'idle', line: 'Tell Sonnet what you need' },
  lead: { id: 'lead', role: 'Team Lead', name: CFG.lead.label, model: CFG.lead.model, status: 'idle', line: 'Waiting for you' },
  adviser: { id: 'adviser', role: 'Adviser', name: CFG.adviser.label, model: CFG.adviser.model, status: 'idle', line: 'Advises Sonnet' },
}
for (const d of DEPTS) rooms[`${d.id}-lead`] = { id: `${d.id}-lead`, role: 'Department Lead', department: d.id, name: d.lead.label, agent: d.lead.agent, model: d.lead.model, status: 'idle', line: `Leads ${d.name}` }
for (const w of workers()) rooms[w.id] = workerRoom(w)

// Department leads are agency agents installed in Claude Code (~/.claude/agents/<agent>.md,
// from msitarzewski/agency-agents): their persona becomes the system prompt.
function persona(agent) {
  const file = join(homedir(), '.claude', 'agents', `${agent}.md`)
  if (!existsSync(file)) return `You are an experienced ${agent.replace(/-/g, ' ')}.`
  return readFileSync(file, 'utf8').replace(/^---[\s\S]*?\n---\s*/, '').slice(0, 6000)
}

// ---------------------------------------------------------------- model scoreboard
// How each free model does under review, kept across runs in model-stats.json.
// Workers whose model passes review more often get the work first.
const STATS_FILE = join(HERE, 'model-stats.json')
const stats = (() => { try { return JSON.parse(readFileSync(STATS_FILE, 'utf8')) } catch { return {} } })()
function scoreModel(model, what) { // what: approved | redo | junk | error
  const s = stats[model] ||= { approved: 0, redo: 0, junk: 0, error: 0 }
  s[what] = (s[what] || 0) + 1
  s.last = new Date().toISOString()
  try { writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2)) } catch { /* scoreboard is best effort */ }
  broadcast({ type: 'stats', stats })
}
const passRate = model => { // smoothed, so a model with no history counts as 50 %
  const s = stats[model]
  const n = s ? s.approved + s.redo + s.junk + s.error : 0
  return ((s?.approved || 0) + 1) / (n + 2)
}

const state = { rooms, departments: DEPTS, run: null, log: [], chat: [], tasks: [], approval: null, report: null, toolbox: null, stats }
const clients = new Set()

function broadcast(msg) {
  const data = `data: ${JSON.stringify(msg)}\n\n`
  for (const res of clients) res.write(data)
}
function log(text, who = null) {
  const entry = { at: Date.now(), who, text }
  state.log.push(entry)
  if (state.log.length > 300) state.log.shift()
  broadcast({ type: 'log', entry })
  console.log(`${who ? `[${who}] ` : ''}${text}`)
}
function say(from, text, extra = {}) { // the CEO's conversation with Sonnet (Opus speaks up too)
  const entry = { at: Date.now(), from, text, ...extra }
  state.chat.push(entry)
  if (state.chat.length > 200) state.chat.shift()
  broadcast({ type: 'chat', entry })
}
function setRoom(id, patch) {
  Object.assign(rooms[id], patch)
  broadcast({ type: 'room', room: rooms[id] })
}
const pushTasks = () => broadcast({ type: 'tasks', tasks: state.tasks })
function setRun(patch) { state.run = { ...state.run, ...patch }; broadcast({ type: 'run', run: state.run }) }
async function memo(from, to, label) { broadcast({ type: 'memo', from, to, label }); await sleep(PACE_MS) }
async function meeting(who, label) { broadcast({ type: 'meeting', who, label }); await sleep(PACE_MS) }

// ---------------------------------------------------------------- Claude Office mirror
let officeSession = null
const officeIds = {}
async function officeSpawn(roomId, task) {
  const r = rooms[roomId]
  const id = `company-${roomId}-${randomUUID().slice(0, 6)}`
  officeIds[roomId] = id
  const sprite = { adviser: 'general-purpose', lead: 'code-reviewer' }[roomId] || 'fullstack-developer'
  await office({ type: 'agent_spawned', sessionId: officeSession, agent: { id, name: `${r.role} - ${r.model}`, role: sprite, agentType: r.role, task } })
}
async function officeWork(roomId, status, failed = false) {
  if (officeIds[roomId]) await office({ type: 'agent_working', sessionId: officeSession, agentId: officeIds[roomId], tool: 'Model', status, ...(failed ? { failed: true } : {}) })
}
async function officeDone(roomId, result) {
  if (officeIds[roomId]) await office({ type: 'agent_completed', sessionId: officeSession, agentId: officeIds[roomId], result: String(result).replace(/\s+/g, ' ').slice(0, 120) })
  delete officeIds[roomId]
}

// ---------------------------------------------------------------- model calls with fallback
// Sonnet / Opus / department leads: Claude CLI on the Pro plan first, then free OmniRoute models.
const leaderCfg = id => id === 'adviser' ? CFG.adviser : id === 'lead' ? CFG.lead : DEPTS.find(d => `${d.id}-lead` === id).lead
async function callLeader(roomId, system, user, line) {
  const cfg = leaderCfg(roomId)
  const spares = [...new Set([...cfg.fallback, ...workers().map(w => w.ref)])]
    .filter(ref => parseRef(ref).provider !== 'claude' && usable(ref, roster) && !isCooling(ref))
  const chain = [{ engine: cfg.engine, model: cfg.model }, ...spares.map(model => ({ engine: 'model', model }))]
  for (const step of chain) {
    setRoom(roomId, { status: 'working', model: step.model, line })
    await officeWork(roomId, `thinking on ${step.model}`)
    try {
      const t0 = Date.now()
      const r = step.engine === 'claude' ? await claudeCli(step.model, system, user) : await chat(step.model, system, user, undefined, { allowPaid: roster.allowPaid })
      const ms = Date.now() - t0
      if (r.model && step.engine === 'claude') setRoom(roomId, { model: r.model })
      log(`answered on ${r.model || step.model} in ${(ms / 1000).toFixed(1)} s${step.engine === 'claude' ? ' (Pro plan)' : isPaid(step.model, roster) ? ' (paid)' : ' (free)'}`, rooms[roomId].name)
      return r.content
    } catch (err) {
      const msg = err instanceof ModelError ? err.message : `unexpected: ${err.message}`
      log(`${step.model} failed: ${msg}. Falling back.`, rooms[roomId].name)
      setRoom(roomId, { status: 'failed', line: `${step.model} failed, switching` })
      await officeWork(roomId, `${step.model} failed: ${msg.slice(0, 60)}`, true)
      await sleep(600)
    }
  }
  throw new Error(`${rooms[roomId].name}: every model failed`)
}

// A reply that is not work at all ("I could not write an answer this time") must
// not reach the review or the report: treat it as a failed call and move on.
const JUNK = /(could not|couldn't|can ?not|unable to) (write|answer|complete|help|generate)|send your message again|try again later|as an ai (language )?model/i
function junkReason(text) {
  const t = String(text || '').trim()
  if (t.length < 80) return `reply too short (${t.length} chars)`
  if (t.length < 800 && JUNK.test(t)) return 'model gave up instead of working'
  return null
}

// Workers: own model, then the department's other bots, every other bot, then
// the spare models. Paid models only when they are allowed; a model that is
// resting after "too many requests" is skipped while others can cover.
async function callWorker(workerId, system, user, title) {
  const ws = workers()
  const w = ws.find(x => x.id === workerId) || { id: workerId, ref: rooms[workerId]?.model, department: rooms[workerId]?.department }
  const all = [...new Set([w.ref, ...ws.filter(x => x.department === w.department).map(x => x.ref), ...ws.map(x => x.ref), ...CFG.spareModels])]
    .filter(ref => ref && usable(ref, roster))
  const awake = all.filter(ref => !isCooling(ref))
  const chain = awake.length ? awake : all
  if (!chain.length) throw new Error(`${workerId}: no model is set up (add a key in Bots & keys)`)
  let cutOff = null // a reply still cut off after continuing: used only if no model does better
  for (const model of chain) {
    setRoom(workerId, { status: 'working', model, line: title })
    await officeWork(workerId, `calling ${model}`)
    try {
      const t0 = Date.now()
      const r = await chat(model, system, user, undefined, { allowPaid: roster.allowPaid })
      const junk = junkReason(r.content)
      if (junk) { scoreModel(model, 'junk'); throw new ModelError(junk) }
      if (r.truncated) { // some free providers cap the length: a cut-off file is never right, try a model that can finish
        scoreModel(model, 'junk')
        if (!cutOff || r.content.length > cutOff.content.length) cutOff = { content: r.content, model, truncated: true }
        throw new ModelError(`reply still cut off after ${r.parts} part(s)`)
      }
      log(`done on ${model} in ${((Date.now() - t0) / 1000).toFixed(1)} s${r.parts > 1 ? ` (${r.parts} parts joined)` : ''}`, workerId)
      return { content: r.content, model, truncated: false }
    } catch (err) {
      if (!/too short|gave up|cut off/.test(err.message)) scoreModel(model, 'error')
      log(`${model} failed: ${err.message}. Trying a spare model.`, workerId)
      setRoom(workerId, { status: 'failed', line: `${model} failed, switching` })
      await officeWork(workerId, `${model} failed: ${err.message.slice(0, 60)}`, true)
      await sleep(600)
    }
  }
  if (cutOff) { log(`no model finished it; keeping the longest cut-off reply (${cutOff.model})`, workerId); return cutOff }
  throw new Error(`${workerId}: every model failed`)
}

// ---------------------------------------------------------------- prompts
const deptList = () => DEPTS.map(d => `- ${d.id}: ${d.name} (${d.about}); lead: ${d.lead.label}; workers: ${workers().filter(w => w.department === d.id).map(w => `${w.id} (${w.skill})`).join(', ') || 'none of its own (bots from other departments help)'}`).join('\n')
const TASKS_JSON = '"tasks": [{"title": "short title", "brief": "what to produce and the acceptance criteria", "department": "<department id>"}]'
const P = {
  get leadPlan() { return `You are Sonnet, Team Lead of a small AI company. The CEO talks to you directly. Split the CEO's goal into 1 to 6 independent tasks and give each task to the best department. Each task must be small enough for one free AI model to finish in a single reply of at most about 300 lines. For code: one task per file (or two small related files), with the file name in the title; never one task for a whole app. In each brief, state the exact interfaces the task must match (file names, function names, routes, field names) so files written by different workers fit together.\nDepartments:\n${deptList()}\nReply with JSON only, no prose: {"reply": "one or two plain sentences to the CEO about your plan", "summary": "one sentence", ${TASKS_JSON}}` },
  get adviser() { return `You are Opus, the adviser of the Team Lead (Sonnet) at a small AI company. Check Sonnet's plan for the CEO's goal: missing pieces, risks, a better split, or the wrong department. Keep 1 to 6 tasks, each finishable in one reply of at most about 300 lines (code: one file per task), and only these departments:\n${deptList()}\nReply with JSON only: {"advice": "two to four short sentences to Sonnet", ${TASKS_JSON}} (tasks = the plan after your advice; repeat it unchanged if it is already good)` },
  worker: id => `You are ${id}, a worker at an AI company. Do the task completely and concretely. Hand in the deliverable itself (for code: the complete file in one code block), with at most a few lines of notes; no long explanations. Use Markdown. No placeholders, no questions back.`,
  deptRole: (d, team) => `\n\n---\nRight now you lead the ${d.name} department of an AI company. Your team of free AI models: ${team}. You do not do the work yourself: you brief a worker so they can do it in one reply, and you check what they hand in before it goes to the Team Lead (Sonnet).`,
  deptBrief: 'Sonnet gave your department this task. Write the brief for your worker: exact deliverable, format, length, acceptance criteria, pitfalls to avoid. Reply with JSON only: {"brief": "..."}',
  deptReview: 'Your worker handed in the work below. Check it against the task and your brief. APPROVE only if it is complete and correct; otherwise REDO with specific feedback the worker can act on in one reply. Also score it from 1 (useless) to 10 (perfect). Reply with JSON only: {"verdict": "APPROVE" or "REDO", "score": 1-10, "feedback": "short, specific"}',
  sonnetChat: vault => `You are Sonnet, Team Lead of the CEO's AI Company, shown to the CEO as a pixel-art office building. The CEO (the user) talks to you in the office chat; this is a chat, not a coding session.
Your company: Opus advises you; department leads (agency agents) brief and check free AI workers:
${deptList()}
You have the CEO's own Claude Code toolbox: their claude.ai connectors (Gmail, Google Drive, Sheets, Calendar, Canva, Figma, Vercel, Supabase and more), plugins, skills (Skill tool), subagents (Task tool), web search, and OmniBrain, the MCP server for the CEO's Obsidian vault (search_memory, read_memory, create_memory, update_memory, list_projects, get_project_context).${vault ? ` You can also read the vault's files directly in ${vault}.` : ''}
Rules:
- Always write in English, short and plain, no headings for short answers.
- Before asking the CEO for facts, search OmniBrain. Follow the vault rules in 00-System: never save secrets, never delete notes, preserve what is there.
- Reading tools run at once. A tool that changes something (sends, creates, edits, deletes, deploys, buys) is blocked until the CEO approves it: when you need one, call it anyway. When a call is refused, that is normal here: the CEO now sees an approval card for exactly that call, so reply in one sentence saying what you want to do and ask for their OK on the card (do not call it an error, and do not try other tools to get around it). If the CEO allows it, you will be asked to go ahead. Never spend money.
- Answer questions and small jobs yourself, with your tools.
- Hand bigger work (code, documents, plans, research write-ups) to the team: first gather the facts the team needs with your tools, then end your reply with one last line: TEAM GOAL: <a self-contained goal including those facts>. The team cannot use tools, so put everything they need in that line.`,
  leadReport: 'You are Sonnet, the Team Lead, reporting to the CEO. Write the final report in Markdown: a two-line summary, then the deliverables (merged and cleaned up, kept complete), then open issues and the next step you recommend. A task marked NEEDS WORK did not pass its department review: keep its deliverable, say plainly that it still needs work and why, and list it under open issues. Be direct.',
}
const MAX_REDOS = Number(process.env.COMPANY_MAX_REDOS || 2)
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n…[cut ${s.length - n} chars]` : s)
const cleanTasks = list => (Array.isArray(list) ? list : []).filter(t => t?.title).slice(0, 6).map(t => ({
  title: String(t.title).slice(0, 80), brief: String(t.brief || t.title), department: DEPTS.some(d => d.id === t.department) ? t.department : DEPTS[0].id,
}))

// ---------------------------------------------------------------- Sonnet's toolbox
// Your Claude Code setup as Sonnet sees it: connectors, plugins, skills, agents and
// MCP servers (OmniBrain = your Obsidian vault). Found by starting the CLI once and
// reading its init message (one tiny Haiku call on your Pro plan), cached in toolbox.json.
// The vault path can also come from OFFICE_VAULT in .env, so company.json stays shareable.
const TB = { enabled: false, ...CFG.toolbox, vault: process.env.OFFICE_VAULT || CFG.toolbox?.vault || "" }
const TOOLBOX_FILE = join(HERE, 'toolbox.json')
const SETTINGS_FILE = join(HERE, '.office-settings.json')
const WORKSPACE = join(HERE, 'workspace')
const VAULT_DIRS = TB.vault && existsSync(TB.vault) ? [TB.vault] : []
const READ_WORDS = new Set(['get', 'list', 'search', 'read', 'fetch', 'find', 'lookup', 'query', 'describe', 'count', 'aggregate', 'whoami', 'analyze'])
const WRITE_WORDS = new Set(['create', 'delete', 'update', 'send', 'write', 'upload', 'download', 'buy', 'deploy', 'remove', 'trash', 'cancel', 'publish', 'publishable', 'execute', 'apply', 'merge', 'pause', 'unpause', 'restore', 'import', 'set', 'add', 'post', 'patch', 'put', 'invoke', 'run', 'generate', 'transfer', 'accept', 'approve', 'revoke', 'issue', 'kill', 'stop', 'label', 'mark', 'move', 'copy', 'rename', 'edit', 'reply', 'forward', 'schedule', 'claim', 'react', 'authorize', 'share', 'request', 'close', 'open', 'rollback', 'promote', 'purchase', 'order', 'pay', 'refund', 'charge', 'activate', 'reset', 'rebase', 'connect', 'disconnect', 'extend', 'invalidate', 'stage', 'unlabel', 'untrash', 'spam', 'unmark', 'resolve', 'respond', 'secret', 'keys', 'key', 'token', 'tokens'])
const TRUSTED_SERVERS = ['omnibrain'] // your vault server: read, search, create, append only (no delete)
function isReadTool(name) {
  const [, server, tool = ''] = name.split('__')
  if (TRUSTED_SERVERS.includes(server)) return true
  const words = tool.split(/[_\-\s]+|(?=[A-Z])/).map(w => w.toLowerCase())
  return words.some(w => READ_WORDS.has(w)) && !words.some(w => WRITE_WORDS.has(w))
}
const serverKey = n => n.replace(/[^A-Za-z0-9_-]/g, '_') // "claude.ai Gmail" -> "claude_ai_Gmail"
const prettyServer = s => s === 'omnibrain' ? 'Vault' : s.replace(/^claude_ai_/, '').replace(/^plugin_[^_]+_/, '').replace(/_/g, ' ')
function prettyTool(name, input = {}) {
  if (name.startsWith('mcp__')) { const [, s, t] = name.split('__'); return `${prettyServer(s)}: ${t}` }
  if (name === 'Skill') return `skill ${input.skill || input.command || ''}`.trim()
  if (name === 'Task' || name === 'Agent') return `subagent ${input.subagent_type || ''}`.trim()
  if (['Read', 'Glob', 'Grep'].includes(name)) return `${name} ${String(input.file_path || input.pattern || input.path || '').slice(-60)}`.trim()
  if (name === 'WebSearch') return `web search "${String(input.query || '').slice(0, 50)}"`
  return name
}

function writeOfficeSettings(allow) {
  // hooks off (your plugins' session hooks are for your own chats); the allow list = reading tools
  writeFileSync(SETTINGS_FILE, JSON.stringify({ disableAllHooks: true, permissions: { allow } }, null, 2))
}
function summarizeToolbox(init) {
  const byServer = {}
  for (const t of init.tools.filter(t => t.startsWith('mcp__'))) (byServer[t.split('__')[1]] ||= []).push(t)
  const servers = (init.mcp_servers || []).map(s => {
    const tools = byServer[serverKey(s.name)] || []
    return { name: s.name, status: s.status, tools: tools.length, readTools: tools.filter(isReadTool).length }
  }).sort((a, b) => (a.status === 'connected' ? 0 : 1) - (b.status === 'connected' ? 0 : 1) || a.name.localeCompare(b.name))
  // keep reading tools seen in earlier scans (a slow connector may miss one scan)
  const before = (state.toolbox?.allow || []).filter(t => t.startsWith('mcp__') && t.split('__').length === 3 && isReadTool(t))
  const readMcp = [...new Set([...before, ...init.tools.filter(t => t.startsWith('mcp__') && isReadTool(t))])]
  return {
    at: new Date().toISOString(),
    servers,
    skills: (init.skills || []).map(String).sort(),
    agents: (init.agents || []).length,
    plugins: (init.plugins || []).map(p => p.name).sort(),
    builtins: init.tools.filter(t => !t.startsWith('mcp__')),
    vault: VAULT_DIRS[0] || null,
    reportsFolder: TB.reportsFolder || null,
    allow: [...AGENT_BUILTINS.filter(t => !['Read', 'Glob', 'Grep'].includes(t)), ...TRUSTED_SERVERS.map(s => `mcp__${s}`), ...readMcp],
  }
}
function setToolbox(tb) {
  state.toolbox = tb
  writeOfficeSettings(tb ? tb.allow : [...AGENT_BUILTINS, ...TRUSTED_SERVERS.map(s => `mcp__${s}`)])
  broadcast({ type: 'toolbox', toolbox: publicToolbox() })
}
let scanning = null, scanBusy = false
const publicToolbox = () => ({ ...(state.toolbox || {}), allow: undefined, allowCount: state.toolbox?.allow?.length || 0, scanning: scanBusy, enabled: !!TB.enabled })
function scanToolbox() {
  if (!TB.enabled) return Promise.resolve(null)
  scanning ??= (async () => {
    scanBusy = true
    mkdirSync(WORKSPACE, { recursive: true })
    if (!existsSync(SETTINGS_FILE)) writeOfficeSettings([...AGENT_BUILTINS, ...TRUSTED_SERVERS.map(s => `mcp__${s}`)])
    broadcast({ type: 'toolbox', toolbox: publicToolbox() })
    try {
      const { init } = await claudeAgent({ model: 'haiku', user: 'ok', initOnly: true, warmupMs: 12000, settingsFile: SETTINGS_FILE, cwd: WORKSPACE, addDirs: VAULT_DIRS, timeoutMs: 180000 })
      const tb = summarizeToolbox(init)
      writeFileSync(TOOLBOX_FILE, JSON.stringify(tb, null, 2))
      const on = tb.servers.filter(s => s.status === 'connected')
      log(`Toolbox: ${on.length} connectors on (${on.map(s => s.name.replace(/^claude\.ai /, '')).join(', ')}), ${tb.skills.length} skills, ${tb.agents} agents, ${tb.plugins.length} plugins`)
      scanning = null; scanBusy = false
      setToolbox(tb)
      return tb
    } catch (err) {
      log(`Toolbox scan failed: ${err.message}`)
      scanning = null; scanBusy = false
      broadcast({ type: 'toolbox', toolbox: publicToolbox() })
      return null
    }
  })()
  return scanning
}

// The report also goes to your Obsidian vault, as a new note (never overwrites).
function saveToVault(goal, report, runId) {
  if (!VAULT_DIRS.length || !TB.reportsFolder) return null
  const dir = join(VAULT_DIRS[0], ...TB.reportsFolder.split('/'))
  mkdirSync(dir, { recursive: true })
  const slug = goal.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'report'
  const day = new Date().toISOString().slice(0, 10)
  let file = join(dir, `${day}-${slug}.md`)
  for (let n = 2; existsSync(file); n++) file = join(dir, `${day}-${slug}-${n}.md`)
  const head = `---\ntype: report\nsource: ai-office\ncreated: ${day}\ntags:\n  - ai-office\n  - report\n---\n\n# ${goal.split('\n')[0].slice(0, 100)}\n\n> Goal from the CEO: ${goal.replace(/\s+/g, ' ').slice(0, 500)}\n> AI Office run \`${runId}\` (all files: results/company/${runId} in the AI Office folder)\n\n`
  writeFileSync(file, head + report + '\n', { flag: 'wx' })
  return file
}

// ---------------------------------------------------------------- the CEO's approval
let decide = null // resolves when the CEO answers the waiting plan (or tool request)
function waitForTools(denials, text) {
  const seen = new Set()
  const tools = denials.filter(d => !seen.has(d.tool) && seen.add(d.tool)).map(d => ({ name: d.tool, label: prettyTool(d.tool, d.input), input: JSON.stringify(d.input || {}).slice(0, 400) }))
  state.approval = { kind: 'tools', text: String(text || '').slice(0, 800), tools, at: Date.now() }
  broadcast({ type: 'approval', approval: state.approval })
  setRoom('lead', { status: 'waiting', line: `Needs your OK: ${tools[0].label}` })
  setRoom('ceo', { status: 'waiting', line: 'Sonnet asks to use a tool' })
  return new Promise(resolve => { decide = resolve })
}
function waitForCeo(plan, advice) {
  state.approval = { kind: 'plan', summary: plan.summary, tasks: plan.tasks, advice, at: Date.now() }
  broadcast({ type: 'approval', approval: state.approval })
  setRun({ phase: 'needs-you' })
  setRoom('lead', { status: 'waiting', line: 'Needs your OK on the plan' })
  setRoom('ceo', { status: 'waiting', line: 'Plan waiting for your OK' })
  return new Promise(resolve => { decide = resolve })
}
function answerCeo(approve, note) {
  if (!decide) return false
  const d = decide; decide = null
  const kind = state.approval?.kind
  state.approval = null
  broadcast({ type: 'approval', approval: null })
  if (kind === 'tools') {
    say('ceo', approve ? (note ? `Allowed. ${note}` : 'Allowed, go ahead.') : (note ? `Not allowed. ${note}` : 'Not allowed.'))
    setRoom('ceo', { status: 'done', line: approve ? 'Allowed the tool' : 'Said no to the tool' })
  } else {
    say('ceo', approve ? (note ? `Approved. ${note}` : 'Approved, go ahead.') : note)
    setRoom('ceo', { status: 'done', line: approve ? 'Approved the plan' : 'Asked for changes' })
  }
  d({ approve, note })
  return true
}

// ---------------------------------------------------------------- chat with Sonnet (with tools)
let chatSession = null // Sonnet remembers the conversation until the building restarts
let talking = false
async function sonnetToolsCall(user, allow) {
  const t0 = Date.now()
  const onEvent = ev => {
    if (ev.type !== 'assistant') return
    for (const b of ev.message?.content || []) {
      if (b.type !== 'tool_use') continue
      const label = prettyTool(b.name, b.input)
      log(`using ${label}`, rooms.lead.name)
      setRoom('lead', { status: 'working', line: `Using ${label}`.slice(0, 70) })
    }
  }
  const opts = { model: TB.model || CFG.lead.model, append: P.sonnetChat(VAULT_DIRS[0]), user, allow, settingsFile: SETTINGS_FILE, cwd: WORKSPACE, addDirs: VAULT_DIRS, onEvent }
  let r
  try { r = await claudeAgent({ ...opts, resume: chatSession }) } catch (err) {
    if (!chatSession) throw err
    log(`Could not continue the chat (${err.message}); starting a new one`, rooms.lead.name)
    chatSession = null
    r = await claudeAgent(opts)
  }
  chatSession = r.sessionId || chatSession
  setRoom('lead', { model: r.model })
  log(`answered on ${r.model} in ${((Date.now() - t0) / 1000).toFixed(1)} s (Pro plan, with your tools)`, rooms.lead.name)
  return r
}
async function sonnetTurn(text) {
  talking = true
  say('ceo', text)
  setRoom('ceo', { status: 'done', line: `Said: ${text.slice(0, 50)}` })
  await memo('ceo', 'lead', 'Message')
  setRoom('lead', { status: 'working', line: 'Reading your message' })
  try {
    let reply
    if (!TB.enabled) {
      reply = await callLeader('lead', P.sonnetChat(''), text, 'Answering you')
    } else {
      try {
        let user = text, allow = []
        for (let round = 0; ; round++) {
          const r = await sonnetToolsCall(user, allow)
          reply = r.content
          if (!r.denials.length || round >= 3) break
          if (reply.trim()) say('lead', reply.replace(/^\s*TEAM GOAL:[\s\S]*$/m, '').trim())
          const ans = await waitForTools(r.denials, reply)
          allow = ans.approve ? [...new Set(r.denials.map(d => d.tool))] : []
          user = ans.approve
            ? `The CEO approved: ${allow.map(t => prettyTool(t)).join(', ')}.${ans.note ? ` Note from the CEO: ${ans.note}` : ''} Go ahead now.`
            : `The CEO did not allow that.${ans.note ? ` The CEO says: ${ans.note}` : ''} Do not try it again; say what you can do instead.`
          setRoom('lead', { status: 'working', line: ans.approve ? 'Going ahead' : 'Finding another way' })
        }
      } catch (err) { // Claude unavailable: answer without tools on a free model
        log(`Tools unavailable: ${err.message}. Answering without them.`, rooms.lead.name)
        reply = await callLeader('lead', P.sonnetChat(''), text, 'Answering you (no tools)')
      }
    }
    const goal = reply.match(/^\s*TEAM GOAL:\s*([\s\S]+)$/m)?.[1]?.trim()
    const answer = reply.replace(/^\s*TEAM GOAL:[\s\S]*$/m, '').trim()
    if (answer) say('lead', answer)
    await memo('lead', 'ceo', goal ? 'Plan coming' : 'Reply')
    setRoom('lead', { status: 'done', line: goal ? 'Planning it with the team' : 'Answered you' })
    talking = false
    if (goal) { log(`Handing this to the team: ${goal.slice(0, 120)}`, rooms.lead.name); startRun(goal, null, { fromChat: true }) }
  } catch (err) {
    say('lead', `I could not answer: ${err.message}`)
    setRoom('lead', { status: 'failed', line: 'Could not answer' })
  } finally { talking = false }
}

// ---------------------------------------------------------------- one company run
async function runCompany(goal, presetPlan, opts = {}) {
  if (!workers().length) throw new Error('No worker bots are switched on. Open Bots & keys and turn on at least one model.')
  const runId = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = join(HERE, 'results', 'company', runId)
  mkdirSync(dir, { recursive: true })
  const save = (f, s) => writeFileSync(join(dir, f), typeof s === 'string' ? s : JSON.stringify(s, null, 2))
  const record = { goal, runId, startedAt: new Date().toISOString(), plans: [] }

  state.run = { id: runId, goal, phase: 'planning' }
  state.report = null; state.tasks = []; pushTasks()
  broadcast({ type: 'run', run: state.run })
  officeSession = `company-${runId}`
  await office({ type: 'session_started', sessionId: officeSession, project: 'AI Company', cwd: HERE, source: 'startup', title: goal.slice(0, 80) })
  await office({ type: 'task_created', sessionId: officeSession, taskId: runId, subject: goal.slice(0, 80) })
  save('00-goal.md', `# Goal from the CEO\n\n${goal}\n`)

  for (const id of Object.keys(rooms)) if (id !== 'ceo') setRoom(id, { status: 'idle', line: rooms[id].role === 'Worker' ? 'Free' : 'Ready' })
  if (!opts.fromChat) { // from the chat, the CEO's message is already there
    setRoom('ceo', { status: 'done', line: `Asked: ${goal.slice(0, 60)}` })
    say('ceo', goal)
    log(`New goal: ${goal}`, 'CEO')
    await memo('ceo', 'lead', 'Goal')
  }

  // 1. Sonnet plans, Opus advises, the CEO approves (or asks for changes)
  await officeSpawn('lead', 'Plan the goal with the departments')
  let plan = null, note = null, round = 0
  for (;;) {
    round++
    if (presetPlan && round === 1) {
      plan = { reply: 'I wrote this plan in the Claude Code chat.', summary: presetPlan.summary || goal, tasks: cleanTasks(presetPlan.tasks || presetPlan.assignments) }
      setRoom('lead', { status: 'working', line: 'Using the plan written in chat' })
      await sleep(PACE_MS)
    } else {
      const ask = `Goal from the CEO:\n${goal}${plan ? `\n\nYour previous plan:\n${JSON.stringify(plan.tasks)}\n\nThe CEO asked for changes:\n${note}` : ''}`
      const out = extractJson(await callLeader('lead', P.leadPlan, ask, plan ? 'Changing the plan' : 'Planning the goal'))
      const tasks = cleanTasks(out?.tasks)
      plan = tasks.length ? { reply: out.reply || '', summary: out.summary || goal, tasks }
        : { reply: 'I will treat the goal as one task.', summary: goal, tasks: [{ title: 'Goal', brief: goal, department: DEPTS[0].id }] }
    }
    setRoom('lead', { status: 'working', line: 'Asking Opus for advice' })
    log(`Plan: ${plan.tasks.map(t => `${t.title} (${deptName(t.department)})`).join(' / ')}`, rooms.lead.name)

    await meeting(['lead', 'adviser'], 'Plan review')
    await officeSpawn('adviser', 'Advise Sonnet on the plan')
    let advice = ''
    try {
      const out = extractJson(await callLeader('adviser', P.adviser, `CEO goal:\n${goal}\n\nSonnet's plan:\n${JSON.stringify({ summary: plan.summary, tasks: plan.tasks }, null, 2)}`, 'Advising Sonnet on the plan'))
      advice = String(out?.advice || '').trim()
      const tasks = cleanTasks(out?.tasks)
      if (tasks.length) plan.tasks = tasks
    } catch (err) { log(`No advice this time: ${err.message}`, rooms.adviser.name) }
    setRoom('adviser', { status: 'done', line: advice ? 'Advice given to Sonnet' : 'No advice' })
    await officeDone('adviser', advice || 'no advice')
    if (advice) { say('adviser', advice, { to: 'Sonnet' }); log(advice, rooms.adviser.name) }
    record.plans.push({ ...plan, advice, note })
    save(`01-plan-${round}.json`, { ...plan, advice })

    say('lead', `${plan.reply ? `${plan.reply} ` : ''}Here is the plan. Approve it, or tell me what to change.`, { plan: plan.tasks })
    await memo('lead', 'ceo', 'Plan')
    const answer = await waitForCeo(plan, advice)
    if (answer.approve) break
    note = answer.note || 'Make it better.'
    log(`Changes asked: ${note}`, 'CEO')
    setRun({ phase: 'planning' })
    if (round >= 4) { say('lead', 'That is four rounds. I will go with the last plan.'); break }
  }

  // 2. Sonnet hands each task to a department lead (an agency agent); the lead
  //    briefs a free worker, checks the work, sends it back once if needed,
  //    and hands the result to Sonnet.
  setRun({ phase: 'working' })
  const busy = {}
  const ws = workers()
  state.tasks = plan.tasks.map((t, i) => {
    const team = ws.filter(w => w.department === t.department)
    const pool = team.length ? team : ws // a department without bots borrows from the others
    const worker = [...pool].sort((a, b) => (busy[a.id] || 0) - (busy[b.id] || 0) || passRate(b.model) - passRate(a.model))[0]?.id || ws[i % ws.length].id
    busy[worker] = (busy[worker] || 0) + 1
    return { index: i, title: t.title, brief: t.brief, department: t.department, lead: `${t.department}-lead`, worker, status: 'pending' }
  })
  pushTasks()
  save('02-tasks.json', state.tasks)
  setRoom('lead', { status: 'working', line: `Handing out ${state.tasks.length} task(s)` })
  for (const t of state.tasks) log(`"${t.title}" -> ${deptName(t.department)}`, rooms.lead.name)

  const deptSystem = dId => {
    const d = DEPTS.find(x => x.id === dId)
    return persona(d.lead.agent) + P.deptRole(d, workers().filter(w => w.department === dId).map(w => `${w.id} (${w.skill})`).join(', ') || 'bots borrowed from other departments')
  }
  const doWork = async (task, feedback) => {
    await memo(task.lead, task.worker, feedback ? 'Redo' : task.title)
    task.status = 'working'; pushTasks()
    await officeSpawn(task.worker, task.title)
    try {
      const user = `Task: ${task.title}\n\nBrief from your department lead (${rooms[task.lead].name}):\n${task.workerBrief}${feedback ? `\n\nYour previous attempt was sent back. Feedback:\n${feedback}\n\nHand in the complete corrected work, not only the changes.\n\nPrevious attempt:\n${clip(task.output, 14000)}` : ''}`
      const r = await callWorker(task.worker, P.worker(task.worker), user, feedback ? `Redoing: ${task.title}` : task.title)
      Object.assign(task, { output: r.content, model: r.model, truncated: r.truncated, failed: false, status: 'review' })
      save(`03-task-${task.index + 1}-${task.worker}${feedback ? `-redo${task.round}` : ''}.md`, `# ${task.title}\n\n${deptName(task.department)}: ${task.worker} (${r.model}), lead ${rooms[task.lead].name}\n\n---\n\n${r.content}\n`)
      setRoom(task.worker, { status: 'done', line: `Handed in: ${task.title}` })
      await officeDone(task.worker, `handed in: ${task.title}`)
    } catch (err) {
      Object.assign(task, { failed: true, output: task.output || '', status: 'failed' })
      setRoom(task.worker, { status: 'failed', line: err.message })
      await officeDone(task.worker, `failed: ${err.message}`)
      log(err.message, task.worker)
    }
    pushTasks()
    await memo(task.worker, task.lead, task.failed ? 'Failed' : 'Done')
  }
  const chains = {} // a lead and a worker take their tasks one at a time
  const runTask = task => {
    const key = task.worker
    chains[key] = (chains[key] || Promise.resolve()).then(async () => {
      await memo('lead', task.lead, task.title)
      task.status = 'briefing'; pushTasks()
      await officeSpawn(task.lead, `Lead: ${task.title}`)
      try {
        const out = extractJson(await callLeader(task.lead, deptSystem(task.department), `${P.deptBrief}\n\nTask from Sonnet: ${task.title}\n${task.brief}\n\nWorker: ${task.worker}`, `Briefing ${task.worker}`))
        task.workerBrief = String(out?.brief || task.brief)
      } catch { task.workerBrief = task.brief }
      setRoom(task.lead, { status: 'idle', line: `Waiting for ${task.worker}` })
      await doWork(task)
      if (task.failed) { // the other worker in the department tries once
        const other = workers().find(w => w.department === task.department && w.id !== task.worker) || workers().find(w => w.id !== task.worker)
        if (other) { log(`${task.title}: ${task.worker} -> ${other.id}`, rooms[task.lead].name); task.worker = other.id; await doWork(task) }
      }
      // Review, send back with feedback, review the redo again: up to MAX_REDOS
      // times. Keep the best version; a task that never passes is marked
      // NEEDS WORK in the report instead of going in as if it were fine.
      if (!task.failed) {
        task.round = 0
        let best = null
        for (;;) {
          task.status = 'review'; pushTasks()
          let review = null
          try {
            review = extractJson(await callLeader(task.lead, deptSystem(task.department), `${P.deptReview}\n\nTask: ${task.title}\n${task.brief}\n\nYour brief:\n${task.workerBrief}\n\nWork${task.truncated ? ' (the model ran out of length at the very end)' : ''}:\n${clip(task.output, 14000)}`, `Checking ${task.worker}'s work${task.round ? ` (redo ${task.round})` : ''}`))
          } catch { /* the lead could not review: keep the work as it is */ }
          const approved = !review || !/REDO/i.test(review.verdict)
          const score = Math.max(0, Math.min(10, Number(review?.score) || (approved ? 8 : 4)))
          if (review) scoreModel(task.model, approved ? 'approved' : 'redo')
          const version = { output: task.output, model: task.model, worker: task.worker, truncated: task.truncated, review, score, approved }
          ;(task.history ||= []).push({ round: task.round, worker: task.worker, model: task.model, verdict: review?.verdict || 'not reviewed', score, feedback: review?.feedback || '' })
          if (!best || approved || score > best.score) best = version
          if (approved) { log(`Approved ${task.worker}'s "${task.title}"${review ? ` (${score}/10)` : ' (no review)'}`, rooms[task.lead].name); break }
          if (task.round >= MAX_REDOS) { log(`"${task.title}" still not right after ${MAX_REDOS} redo(s); keeping the best version (${best.score}/10)`, rooms[task.lead].name); break }
          task.round++
          task.status = 'redo'; pushTasks()
          log(`Sent back to ${task.worker} (redo ${task.round}): ${review.feedback || ''}`, rooms[task.lead].name)
          await doWork(task, review.feedback || 'Not good enough yet.')
          if (task.failed) { log(`Redo failed; keeping the earlier version`, rooms[task.lead].name); break }
        }
        Object.assign(task, { output: best.output, model: best.model, worker: best.worker, truncated: best.truncated, review: best.review, score: best.score, needsWork: !best.approved, failed: false })
      }
      task.status = task.failed ? 'failed' : task.needsWork ? 'needs-work' : 'done'; pushTasks()
      setRoom(task.lead, { status: task.failed ? 'failed' : 'done', line: `${task.failed ? 'Could not finish' : task.needsWork ? 'Needs work' : 'Finished'}: ${task.title}` })
      await officeDone(task.lead, task.status)
      await memo(task.lead, 'lead', task.failed ? 'Problem' : 'Done')
    })
    return chains[key]
  }
  setRoom('lead', { status: 'idle', line: 'Waiting for the departments' })
  await Promise.all(state.tasks.map(runTask))
  const reviews = state.tasks.map(t => ({ index: t.index, lead: rooms[t.lead].name, needsWork: !!t.needsWork, ...(t.review || {}), history: t.history || [] }))
  save('04-review.json', reviews)

  // 4. Sonnet reports to the CEO
  setRun({ phase: 'reporting' })
  const report = await callLeader('lead', P.leadReport,
    `Goal:\n${goal}\n\nPlan:\n${plan.summary || ''}\n\n${state.tasks.map(t => `## ${t.title} (${deptName(t.department)}, ${t.worker}, ${t.model || 'no model'})${t.failed ? ' FAILED' : t.needsWork ? ` NEEDS WORK (review ${t.score}/10: ${t.review?.feedback || 'not approved'})` : ''}\n${clip(t.output || '', 16000)}`).join('\n\n')}`, 'Writing your report')
  save('05-report-to-ceo.md', report)
  setRoom('lead', { status: 'done', line: 'Report sent to you' })
  await officeDone('lead', 'report sent to the CEO')
  await memo('lead', 'ceo', 'Report')

  let vaultFile = null
  try { vaultFile = saveToVault(goal, report, runId) } catch (err) { log(`Could not save the report to your vault: ${err.message}`) }
  if (vaultFile) log(`Report saved to your vault: ${vaultFile.slice(VAULT_DIRS[0].length + 1)}`, rooms.lead.name)
  state.report = { runId, goal, text: report, dir, vaultFile }
  say('lead', report, { report: true, vaultFile: vaultFile && vaultFile.slice(VAULT_DIRS[0].length + 1) })
  setRun({ phase: 'done' })
  setRoom('ceo', { status: 'done', line: 'Report on your desk' })
  broadcast({ type: 'report', report: state.report })
  record.tasks = state.tasks.map(({ output, ...t }) => t)
  record.reviews = reviews
  record.finishedAt = new Date().toISOString()
  save('run.json', record)
  await office({ type: 'task_completed', sessionId: officeSession, taskId: runId, subject: goal.slice(0, 80) })
  await office({ type: 'session_ended', sessionId: officeSession, reason: 'done' })
  log(`Run finished. Files: results/company/${runId}`)
}

// ---------------------------------------------------------------- Bots & keys
// Keys go to the gitignored .env and never come back to the page (only "gsk_…f3a9").
const busyRun = () => state.run && !['done', 'failed'].includes(state.run.phase)
const settingsView = () => ({
  providers: publicProviders().map(p => p.models ? { ...p, models: { ...p.models, list: p.models.list.map(m => ({ ...m, dept: guessDepartment(m, DEPTS) })) } } : p),
  allowPaid: roster.allowPaid,
  bots: roster.bots,
  departments: DEPTS.map(d => ({ id: d.id, name: d.name })),
  busy: !!busyRun(),
})
function applyRoster() { // save, then rebuild the worker rooms and redraw the building
  saveRoster(roster)
  const on = workers()
  const ids = new Set(on.map(w => w.id))
  for (const [id, r] of Object.entries(rooms)) if (r.role === 'Worker' && !ids.has(id)) delete rooms[id]
  for (const w of on) rooms[w.id] = { ...workerRoom(w), ...(rooms[w.id] ? { status: rooms[w.id].status, line: rooms[w.id].line } : {}) }
  broadcast({ type: 'snapshot', state: { ...state, toolbox: publicToolbox() } })
  broadcast({ type: 'settings', settings: settingsView() })
}
async function settingsAction(path, data) { // -> [status, body]
  const p = provider(String(data.provider || ''))
  if (path === '/settings/paid') {
    roster.allowPaid = !!data.allow
    if (!roster.allowPaid) for (const b of roster.bots) if (b.paid) b.on = false
    log(roster.allowPaid ? 'Paid models are allowed now: they cost money when they work.' : 'Paid models are off again.', 'CEO')
    applyRoster()
    return [200, settingsView()]
  }
  if (!p) return [400, { error: 'Unknown provider.' }]
  if (path === '/settings/key') {
    try { saveKey(p.id, data.key) } catch (err) { return [400, { error: err.message }] }
    log(data.key ? `Key saved for ${p.name}` : `Key removed for ${p.name}`, 'CEO')
    if (!data.key) { broadcast({ type: 'settings', settings: settingsView() }); return [200, settingsView()] }
    try { const m = await fetchModels(p.id); log(`${p.name}: ${m.list.filter(x => x.free).length} free models found`) }
    catch (err) { return [200, { ...settingsView(), error: err.message, errorFor: p.id }] }
    broadcast({ type: 'settings', settings: settingsView() })
    return [200, settingsView()]
  }
  if (path === '/settings/models') {
    try { await fetchModels(p.id) } catch (err) { return [200, { ...settingsView(), error: err.message, errorFor: p.id }] }
    return [200, settingsView()]
  }
  if (path === '/settings/bot') {
    if (busyRun()) return [409, { error: 'The team is working. Change the bots when the run is done.' }]
    const model = String(data.model || '')
    const ref = makeRef(p.id, model)
    const info = cachedModels(p.id)?.list.find(m => m.id === model) || { id: model, free: p.free !== 'none' }
    let bot = roster.bots.find(b => b.ref === ref)
    const dept = DEPTS.some(d => d.id === data.department) ? data.department : null
    if (data.on && !info.free && !roster.allowPaid) return [409, { error: 'This model costs money. Turn on "Allow paid models" first.' }]
    if (!bot) {
      if (!data.on && !dept) return [200, settingsView()]
      const department = dept || guessDepartment(info, DEPTS)
      bot = { id: botName(model, new Set([...roster.bots.map(b => b.id), ...Object.keys(rooms).filter(id => rooms[id].role !== 'Worker')])), ref, provider: p.id, model, name: info.name || model, department, skill: SKILL_FOR[department] || 'general tasks', paid: !info.free, on: false }
      roster.bots.push(bot)
    }
    if (dept && dept !== bot.department) { bot.department = dept; bot.skill = SKILL_FOR[dept] || bot.skill }
    if (typeof data.on === 'boolean') bot.on = data.on
    log(`${bot.id} (${p.name}) ${bot.on ? `is on, in ${deptName(bot.department)}` : 'is off'}`, 'CEO')
    applyRoster()
    return [200, settingsView()]
  }
  return [404, { error: 'not found' }]
}

// ---------------------------------------------------------------- HTTP server
function startRun(goal, plan, opts) {
  runCompany(goal, plan, opts).catch(err => {
    log(`Run stopped: ${err.message}`)
    say('lead', `I had to stop: ${err.message}`)
    setRun({ phase: 'failed', error: err.message })
    setRoom('lead', { status: 'failed', line: 'Run stopped' })
    office({ type: 'session_ended', sessionId: officeSession, reason: 'failed' })
  })
}

function startServer() {
  const token = randomBytes(24).toString('hex')
  writeFileSync(TOKEN_FILE, token, { mode: 0o600 })
  const page = () => readFileSync(join(HERE, 'building', 'index.html'), 'utf8').replace('__COMPANY_TOKEN__', token)
  const loopback = h => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(h || '')
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }

  const server = http.createServer((req, res) => {
    // Refuse other Host names (DNS rebinding) — this server can start model calls
    if (!loopback(req.headers.host)) { res.writeHead(403); return res.end('forbidden host') }
    const url = new URL(req.url, `http://${req.headers.host}`)

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end(page())
    }
    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const base = join(HERE, 'building', 'assets')
      const file = normalize(join(base, decodeURIComponent(url.pathname.slice('/assets/'.length))))
      if (!file.startsWith(base) || !existsSync(file)) { res.writeHead(404); return res.end('not found') }
      const type = { '.png': 'image/png', '.webp': 'image/webp' }[extname(file)] || 'application/octet-stream'
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=3600' })
      return res.end(readFileSync(file))
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.write(`data: ${JSON.stringify({ type: 'snapshot', state: { ...state, toolbox: publicToolbox() } })}\n\n`)
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }
    if (req.method === 'GET' && url.pathname === '/toolbox') return json(res, 200, publicToolbox())
    if (url.pathname === '/settings' || url.pathname.startsWith('/settings/')) {
      if (req.headers['x-company-token'] !== token) return json(res, 401, { error: 'bad token' })
      if (req.method === 'GET' && url.pathname === '/settings') return json(res, 200, settingsView())
      if (req.method !== 'POST') return json(res, 405, { error: 'POST only' })
      let body = ''
      req.on('data', d => { body += d; if (body.length > 20_000) req.destroy() })
      req.on('end', async () => {
        let data
        try { data = JSON.parse(body || '{}') } catch { return json(res, 400, { error: 'invalid JSON' }) }
        try { const [code, out] = await settingsAction(url.pathname, data); json(res, code, out) }
        catch (err) { json(res, 500, { error: err.message }) }
      })
      return
    }
    if (req.method === 'POST' && ['/goal', '/message', '/approve', '/toolbox/scan'].includes(url.pathname)) {
      if (req.headers['x-company-token'] !== token) return json(res, 401, { error: 'bad token' })
      let body = ''
      req.on('data', d => { body += d; if (body.length > 100_000) req.destroy() })
      req.on('end', () => {
        let data
        try { data = JSON.parse(body || '{}') } catch { return json(res, 400, { error: 'invalid JSON' }) }
        if (url.pathname === '/toolbox/scan') {
          if (!TB.enabled) return json(res, 409, { error: 'The toolbox is off in company.json.' })
          scanToolbox(); return json(res, 202, { ok: true })
        }
        if (url.pathname === '/approve') {
          const approve = data.approve !== false
          const note = String(data.note || '').trim()
          if (!approve && !note) return json(res, 400, { error: 'Tell Sonnet what to change.' })
          return answerCeo(approve, note) ? json(res, 200, { ok: true }) : json(res, 409, { error: 'Nothing is waiting for your OK.' })
        }
        const text = String(data.goal || data.text || '').trim()
        if (!text) return json(res, 400, { error: 'Write a message first.' })
        if (decide) { answerCeo(false, text); return json(res, 200, { ok: true, as: 'changes' }) }
        if (talking) return json(res, 409, { error: 'Sonnet is still answering your last message.' })
        if (busyRun()) return json(res, 409, { error: `Sonnet is busy with: ${state.run.goal.slice(0, 80)}. You can message again when it is done.` })
        const plan = data.plan && Array.isArray(data.plan.tasks || data.plan.assignments) ? data.plan : null
        if (url.pathname === '/message' && !plan) { json(res, 202, { ok: true, as: 'chat' }); return sonnetTurn(text) }
        json(res, 202, { ok: true, as: 'goal' })
        startRun(text, plan)
      })
      return
    }
    res.writeHead(404); res.end('not found')
  })
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`AI Company building: http://127.0.0.1:${PORT}/`)
    const ready = workers().filter(w => usable(w.ref, roster))
    if (!ready.length) console.warn('No worker bot is ready: open Bots & keys in the building, add a free key and switch on some models.')
    else console.log(`${ready.length} worker bot(s) ready: ${ready.map(w => w.id).join(', ')}`)
    checkSubscription().then(s => console.log(s.ok
      ? `Opus/Sonnet run on your Claude ${s.plan} subscription (no API billing).`
      : `Opus/Sonnet disabled, they could cost money: ${s.why}. Free models stand in.`))
    if (TB.enabled) {
      if (existsSync(TOOLBOX_FILE)) try { setToolbox(JSON.parse(readFileSync(TOOLBOX_FILE, 'utf8'))) } catch {}
      scanToolbox()
    }
  })
}

// ---------------------------------------------------------------- CLI
async function post(path, payload) {
  if (!existsSync(TOKEN_FILE)) { console.error('The building is not running. Start it: node company.mjs'); process.exit(1) }
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Company-Token': readFileSync(TOKEN_FILE, 'utf8').trim() },
    body: JSON.stringify(payload),
  }).catch(err => { console.error(`Building not reachable: ${err.message}`); process.exit(1) })
  console.log(res.status, await res.text())
}
async function cliGoal(args) {
  const planIdx = args.indexOf('--plan')
  let plan = null
  if (planIdx !== -1) { plan = JSON.parse(readFileSync(args[planIdx + 1], 'utf8')); args.splice(planIdx, 2) }
  const goal = args.join(' ').trim()
  if (!goal) { console.error('Usage: node company.mjs goal "text" [--plan plan.json]'); process.exit(2) }
  await post('/goal', { goal, plan })
}

const [cmd, ...rest] = process.argv.slice(2)
if (cmd === 'goal') cliGoal(rest)
else if (cmd === 'approve') post('/approve', { approve: true, note: rest.join(' ') })
else if (cmd === 'changes') post('/approve', { approve: false, note: rest.join(' ') })
else startServer()
