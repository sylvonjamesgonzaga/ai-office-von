// AI providers the office can call directly, the keys for them (kept only in the
// gitignored .env), their model lists, and the roster of worker bots.
//
// A model is named by a "ref": "<provider>::<model id>", for example
// "groq::openai/gpt-oss-120b". A ref without "::" is an OmniRoute model, so the
// model names already in company.json keep working.
//
// Paid models stay locked until the CEO turns on "Allow paid models"; the guard
// runs again on every call, not only in the settings page.

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

const ENV_FILE = join(HERE, '.env')
const ROSTER_FILE = join(HERE, 'office-roster.json')
const MODELS_FILE = join(HERE, 'models-cache.json')

// kind: claude = your Claude plan through the Claude Code CLI (no key)
//       openai = an OpenAI-style API (base URL + key)
// free: 'all' = every model is free on the provider's free plan
//       'tagged' = only models the provider marks as free
//       'none' = a paid provider: every model costs money
export const PROVIDERS = [
  { id: 'claude', name: 'Claude (your plan)', kind: 'claude', free: 'all', builtIn: true,
    note: 'Runs on your Claude Pro or Max plan through Claude Code. No key and no bill; it counts toward your plan limits.' },
  { id: 'groq', name: 'Groq', kind: 'openai', base: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY', free: 'all',
    signup: 'https://console.groq.com/keys', note: 'Very fast. Free plan with daily limits; stays free unless you upgrade the account.' },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai', base: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', free: 'tagged',
    signup: 'https://openrouter.ai/settings/keys', note: 'Many models. Only models marked free are free; the rest use credits.' },
  { id: 'gemini', name: 'Google Gemini', kind: 'openai', base: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: 'GEMINI_API_KEY', free: 'all',
    signup: 'https://aistudio.google.com/apikey', warn: 'Free only while the key\'s Google project has no billing account linked. With billing linked, every call is charged.' },
  { id: 'cerebras', name: 'Cerebras', kind: 'openai', base: 'https://api.cerebras.ai/v1', keyEnv: 'CEREBRAS_API_KEY', free: 'all',
    signup: 'https://cloud.cerebras.ai', note: 'Very fast. Free plan with daily limits.' },
  { id: 'mistral', name: 'Mistral', kind: 'openai', base: 'https://api.mistral.ai/v1', keyEnv: 'MISTRAL_API_KEY', free: 'all',
    signup: 'https://console.mistral.ai/api-keys', note: 'Free "Experiment" plan with rate limits.' },
  { id: 'ollama', name: 'Ollama (on this PC)', kind: 'openai', base: 'http://localhost:11434/v1', free: 'all', keyless: true,
    signup: 'https://ollama.com/download', note: 'Models that run on your own computer. Install Ollama and pull a model first.' },
  { id: 'omniroute', name: 'OmniRoute (optional)', kind: 'openai', base: 'http://localhost:20128/v1', keyEnv: 'OMNIROUTE_API_KEY', baseEnv: 'OMNIROUTE_URL', free: 'tagged',
    signup: 'https://www.npmjs.com/package/omniroute', note: 'Your own router on this PC (port 20128). Optional: the office works without it.' },
  { id: 'openai', name: 'OpenAI', kind: 'openai', base: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY', free: 'none',
    signup: 'https://platform.openai.com/api-keys', note: 'Paid: every call costs money.' },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', base: 'https://api.deepseek.com/v1', keyEnv: 'DEEPSEEK_API_KEY', free: 'none',
    signup: 'https://platform.deepseek.com/api_keys', note: 'Paid: every call costs money.' },
]
const byId = Object.fromEntries(PROVIDERS.map(p => [p.id, p]))
export const provider = id => byId[id]

const CLAUDE_MODELS = [
  { id: 'haiku', name: 'Claude Haiku', description: 'fast, light work' },
  { id: 'sonnet', name: 'Claude Sonnet', description: 'strong all-round, writing and code' },
  { id: 'opus', name: 'Claude Opus', description: 'deepest reasoning; uses your plan limits fastest' },
]

// ---------------------------------------------------------------- refs
export function parseRef(ref) {
  const i = String(ref).indexOf('::')
  return i === -1 ? { provider: 'omniroute', model: String(ref) } : { provider: ref.slice(0, i), model: ref.slice(i + 2) }
}
export const makeRef = (providerId, model) => providerId === 'omniroute' ? model : `${providerId}::${model}`

// ---------------------------------------------------------------- keys (.env)
export const baseUrl = p => ((p.baseEnv && process.env[p.baseEnv]) || process.env[`${p.id.toUpperCase()}_BASE_URL`] || p.base).replace(/\/$/, '')
export const keyOf = p => (p.keyEnv && process.env[p.keyEnv]) || ''
export const mask = k => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '')

export function saveKey(providerId, key) {
  const p = byId[providerId]
  if (!p?.keyEnv) throw new Error('This provider does not use a key.')
  key = String(key || '').trim()
  if (key && (!/^[\x21-\x7e]+$/.test(key) || key.length > 400)) throw new Error('That does not look like an API key (spaces or odd characters).')
  const lines = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8').split(/\r?\n/) : []
  const keep = lines.filter(l => !l.startsWith(`${p.keyEnv}=`))
  while (keep.length && !keep[keep.length - 1].trim()) keep.pop()
  if (key) keep.push(`${p.keyEnv}=${key}`)
  writeFileSync(ENV_FILE, keep.join('\n') + '\n', { mode: 0o600 })
  if (key) process.env[p.keyEnv] = key
  else delete process.env[p.keyEnv]
  delete models[providerId]
  saveModelsCache()
}

// ---------------------------------------------------------------- model lists
const models = (() => { try { return JSON.parse(readFileSync(MODELS_FILE, 'utf8')) } catch { return {} } })()
function saveModelsCache() { try { writeFileSync(MODELS_FILE, JSON.stringify(models, null, 1)) } catch { /* cache only */ } }

// Not chat models: speech, pictures, embeddings, safety filters.
const NOT_CHAT = /\bbge-|whisper|tts|speech|audio|embed|moderation|guard|safeguard|rerank|imagen|image-gen|dall-e|gpt-image|veo|sora|orpheus|playai|aqa|transcri|realtime|ocr|-search-preview|computer-use|lyria|-native-audio/i

function isFree(p, m) {
  if (p.free === 'all') return true
  if (p.free === 'none') return false
  if (p.id === 'openrouter') {
    if (/:free$/.test(m.id)) return true
    const pr = m.pricing || {}
    return pr.prompt === '0' && pr.completion === '0' && !(pr.request && pr.request !== '0')
  }
  // OmniRoute: the same rule the office always used for free models
  return /free/i.test(m.id) || /^(groq|cerebras|gemini|mistral)\//.test(m.id)
}

export async function fetchModels(providerId) {
  const p = byId[providerId]
  if (!p) throw new Error('Unknown provider.')
  let list
  if (p.kind === 'claude') {
    list = CLAUDE_MODELS.map(m => ({ ...m, free: true }))
  } else {
    if (!p.keyless && !keyOf(p)) throw new Error('Add a key first.')
    let res
    try {
      res = await fetch(`${baseUrl(p)}/models`, {
        headers: p.keyless ? {} : { Authorization: `Bearer ${keyOf(p)}` },
        signal: AbortSignal.timeout(20000),
      })
    } catch (err) {
      throw new Error(p.keyless || p.id === 'omniroute' ? `${p.name} is not running on this PC (${err.cause?.code || err.message}).` : `Could not reach ${p.name}: ${err.message}`)
    }
    const text = await res.text()
    if (res.status === 401 || res.status === 403) throw new Error(`${p.name} refused the key (HTTP ${res.status}). Check that you copied all of it.`)
    if (!res.ok) throw new Error(`${p.name} answered HTTP ${res.status}: ${text.slice(0, 120)}`)
    let body
    try { body = JSON.parse(text) } catch { throw new Error(`${p.name} did not send a model list.`) }
    const raw = Array.isArray(body) ? body : body.data || body.models || []
    list = raw.map(m => {
      const id = String(m.id || m.name || '').replace(/^models\//, '')
      return {
        id,
        name: m.display_name || m.displayName || (m.name && m.name !== m.id ? m.name : '') || id,
        description: String(m.description || '').slice(0, 300),
        context: m.context_length || m.context_window || m.max_context_length || m.inputTokenLimit || null,
        pricing: m.pricing,
        chat: m.capabilities?.completion_chat,
      }
    }).filter(m => m.id && m.chat !== false && !NOT_CHAT.test(m.id))
      .map(({ pricing, chat, ...m }) => ({ ...m, free: isFree(p, { ...m, pricing }) }))
      .sort((a, b) => (b.free - a.free) || a.id.localeCompare(b.id))
  }
  models[providerId] = { at: new Date().toISOString(), list }
  saveModelsCache()
  return models[providerId]
}
export const cachedModels = providerId => models[providerId] || null

// ---------------------------------------------------------------- departments, guessed
// From the model's name and description: code models go to Engineering,
// reasoning models to Research & Planning, the rest to Content. The CEO can
// change it in the settings; the scoreboard shows over time who does well where.
const CODE = /cod(e|er|ing|estral)|devstral|starcoder|programm|software|swe-|kimi-dev|qwen.?3?.?coder/i
const REASON = /\br1\b|-r1|reason|think|qwq|magistral|o[134]-|\bo[134]\b|nemotron.*ultra|math|logic|plan|research|-405b|-235b|ultra|opus/i
export function guessDepartment(model, departments) {
  const ids = departments.map(d => d.id)
  const text = `${model.id} ${model.name || ''} ${model.description || ''}`
  const pick = id => (ids.includes(id) ? id : ids[0])
  if (CODE.test(text)) return pick('engineering')
  if (REASON.test(text)) return pick('research')
  return pick(ids.includes('content') ? 'content' : ids[ids.length - 1])
}
export const SKILL_FOR = {
  engineering: 'writing and fixing code',
  research: 'reasoning, planning and analysis',
  content: 'writing and general tasks',
}

// ---------------------------------------------------------------- the roster (worker bots)
// office-roster.json (gitignored): { allowPaid, bots: [{ id, ref, provider, model, name, department, skill, paid, on }] }
export function loadRoster(cfgWorkers = []) {
  if (existsSync(ROSTER_FILE)) {
    try {
      const r = JSON.parse(readFileSync(ROSTER_FILE, 'utf8'))
      return { allowPaid: !!r.allowPaid, bots: Array.isArray(r.bots) ? r.bots : [] }
    } catch { /* broken file: start again from company.json */ }
  }
  // first start: the workers from company.json (OmniRoute models), so nothing changes
  return {
    allowPaid: false,
    bots: cfgWorkers.map(w => ({ id: w.id, ref: w.model, provider: 'omniroute', model: w.model, name: w.model, department: w.department, skill: w.skill, paid: false, on: true })),
  }
}
export function saveRoster(roster) { writeFileSync(ROSTER_FILE, JSON.stringify(roster, null, 2)) }

export function botName(model, taken) {
  let base = String(model).split('/').pop().replace(/:free$/, '').replace(/[-_](instruct|it|chat|preview|latest|exp)(?=$|[-_])/gi, '')
    .replace(/-\d{4}-?\d{2}-?\d{2}$/, '').replace(/[^A-Za-z0-9.-]+/g, '-').toLowerCase()
  if (base.length > 24) base = base.slice(0, 25).replace(/-[^-]*$/, '') // cut at a dash, not mid-word
  base = base.slice(0, 24).replace(/-+$/, '') || 'bot'
  let id = base
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
  return id
}

// Can this ref be called right now? (provider set up, not a locked paid model)
export function usable(ref, roster) {
  const { provider: pid } = parseRef(ref)
  const p = byId[pid]
  if (!p) return false
  if (p.kind === 'claude') return true
  if (!p.keyless && !keyOf(p)) return false
  const bot = roster.bots.find(b => b.ref === ref)
  const paid = bot ? bot.paid : p.free === 'none'
  return !paid || roster.allowPaid
}
export const isPaid = (ref, roster) => {
  const bot = roster.bots.find(b => b.ref === ref)
  return bot ? !!bot.paid : provider(parseRef(ref).provider)?.free === 'none'
}

// What the settings page may see: never a key, only whether there is one.
export function publicProviders() {
  return PROVIDERS.map(p => ({
    id: p.id, name: p.name, kind: p.kind, free: p.free, builtIn: !!p.builtIn, keyless: !!p.keyless,
    signup: p.signup || null, note: p.note || '', warn: p.warn || '',
    hasKey: p.kind === 'claude' || p.keyless ? null : !!keyOf(p), masked: mask(keyOf(p)),
    models: models[p.id] || (p.kind === 'claude' ? { at: null, list: CLAUDE_MODELS.map(m => ({ ...m, free: true })) } : null),
  }))
}
