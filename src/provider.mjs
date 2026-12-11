// Provider facts + model factory — no protocol details here.
//
// Reverse-engineered facts (2026-12-11, bundle assets/index-CIGyuQT0.js + live probes):
//   * chat upstream : POST https://allaitools-generate.freemodels.workers.dev/api/chat
//   * request body  : { messages, modelId, thinking, deepSearch, stream }
//   * response      : SSE (`data: {"choices":[{"delta":{"content":…}}]}`) or JSON `{content}`
//   * auth          : NONE for the chat endpoint (anonymous, IP rate limited)
//   * identity      : Firebase Auth project `aichat-1a829`; profile lives in Firestore `users/{uid}`
//   * allowance     : 50M tokens / 7 days, `used` + `bonusTokens`, weekly reset is client-side only
//   * activity      : referral code -> 5M bonus tokens per accepted invite
import { createRequire } from "node:module"

export const PROVIDER = "rusherai"
export const PROVIDER_NAME = "RusherAI"
export const WORKER_ORIGIN = "https://allaitools-generate.freemodels.workers.dev"
export const SITE_ORIGIN = "https://rusherai.com"
export const BASE = `${WORKER_ORIGIN}/api`
export const CHAT_ENDPOINT = `${BASE}/chat`
export const SDK = "@ai-sdk/openai-compatible"
export const ICON = createRequire(import.meta.url)("../package.json").magpie.icon

// Five boolean capabilities. Writing only {text:true} is "vendor said nothing" and lets
// models.dev voting mislabel the model — always spell all five out.
export const TEXT_ONLY = { text: true, image: false, audio: false, video: false, pdf: false }

// Upstream accepts no tools, no images, no attachments: the site's compose box is plain text.
// context/output are NOT published by the site; 128k/32k is the conservative working guess
// (documented in README "Unknowns"). Do not treat as vendor fact.
const CTX = 128_000
const OUT = 32_768

export const MODEL_DEFS = [
  { id: "gpt-6-astra", name: "GPT 6 Astra", vendor: "OpenAI", reasoning: true, badge: "FLAGSHIP" },
  { id: "claude-opus-5.5", name: "Claude Opus 5.5", vendor: "Anthropic", reasoning: true, badge: "PRO" },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5.5", vendor: "Anthropic", reasoning: true, badge: "PRO" },
  { id: "sol", name: "GPT 5.6 Sol", vendor: "OpenAI", reasoning: false, badge: "FAST" },
  { id: "terra", name: "GPT 5.6 Terra", vendor: "OpenAI", reasoning: true, badge: "THINKER" },
  { id: "claude-fable-5", name: "Claude Fable 5", vendor: "Anthropic", reasoning: false, badge: "CREATIVE" },
  { id: "claude-fable-5.1", name: "Claude Fable 5.1", vendor: "Anthropic", reasoning: false, badge: "CREATIVE" },
  { id: "glm-5.2", name: "GLM 5.2", vendor: "Z.AI", reasoning: false, badge: "SMART" },
  { id: "kimi-k3", name: "Kimi K3", vendor: "Moonshot AI", reasoning: false, badge: "MEMORY" },
]

export const MODEL_IDS = MODEL_DEFS.map((d) => d.id)
export const DEFAULT_MODEL = "gpt-6-astra"
export const isKnownModel = (id) => MODEL_IDS.includes(String(id ?? ""))

// One model entry builder for both positions (config static / provider.models dynamic):
// only the top-level tool key spelling differs (tool_call vs toolcall); capabilities is
// always `toolcall`.
export function modelEntry(def, { dynamic = false } = {}) {
  const topToolKey = dynamic ? "toolcall" : "tool_call"
  const upstreamId = def.upstreamId ?? def.id
  return {
    id: def.id,
    name: def.name ?? def.id,
    api: { id: upstreamId, url: CHAT_ENDPOINT, npm: SDK },
    status: "active",
    limit: { context: def.context ?? CTX, output: def.output ?? OUT },
    [topToolKey]: false,
    attachment: false,
    free: true,
    rate: 1,
    cost: { input: 0, output: 0 },
    capabilities: {
      reasoning: def.reasoning === true,
      attachment: false,
      toolcall: false,
      input: { ...TEXT_ONLY },
      output: { ...TEXT_ONLY },
    },
    modalities: { input: ["text"], output: ["text"] },
  }
}

export const modelsForConfig = () => Object.fromEntries(MODEL_DEFS.map((d) => [d.id, modelEntry(d)]))
export const modelsForProvider = () => Object.fromEntries(MODEL_DEFS.map((d) => [d.id, modelEntry(d, { dynamic: true })]))
