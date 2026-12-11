// Firebase Auth + Firestore REST client (the site's real backend).
//
// Everything here is what the browser bundle does with the Firebase SDK, reduced to fetch:
//   signUp          POST identitytoolkit/v1/accounts:signUp?key=KEY
//   signIn          POST identitytoolkit/v1/accounts:signInWithPassword?key=KEY
//   refresh         POST securetoken/v1/token?key=KEY   (grant_type=refresh_token)
//   read doc        GET  firestore/v1/projects/P/databases/(default)/documents/<path>
//   update doc      PATCH …?updateMask.fieldPaths=a&updateMask.fieldPaths=b
//   atomic commit   POST …/documents:commit   (transforms: increment / setToServerValue)
//
// Profile schema (Firestore `users/{uid}`), copied from the bundle's initialiser:
//   uid,email,displayName,photoURL,referralCode,referredBy,referredByUid,
//   weeklyTokens(5e7),used,bonusTokens,referralCount,totalUsed,periodStart,createdAt,updatedAt
import { API_KEY } from "./firebase-key.mjs"

export const PROJECT_ID = "aichat-1a829"
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000
export const WEEKLY_TOKENS = 50_000_000
export const REFERRAL_BONUS = 5_000_000

const IDENTITY = "https://identitytoolkit.googleapis.com/v1"
const SECURE_TOKEN = "https://securetoken.googleapis.com/v1/token"
const FIRESTORE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`
const DOC_ROOT = `projects/${PROJECT_ID}/databases/(default)/documents`

const json = (body) => ({ "content-type": "application/json", body: JSON.stringify(body) })

async function readJson(res) {
  const text = await res.text().catch(() => "")
  if (!text) return {}
  try { return JSON.parse(text) } catch { return { message: text } }
}

function firebaseError(status, payload) {
  const msg = payload?.error?.message ?? payload?.message ?? `Firebase ${status}`
  const err = new Error(msg)
  err.status = status
  err.code = payload?.error?.status ?? payload?.error?.code
  return err
}

// ---- auth ---------------------------------------------------------------------------------

export async function signInWithPassword({ email, password, fetchImpl = fetch, signal }) {
  const res = await fetchImpl(`${IDENTITY}/accounts:signInWithPassword?key=${encodeURIComponent(API_KEY)}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, returnSecureToken: true }), signal,
  })
  const payload = await readJson(res)
  if (!res.ok) throw firebaseError(res.status, payload)
  return normalizeAuth(payload)
}

// Fresh account. The site never calls this (it uses the SDK's createUserWithEmailAndPassword),
// the plugin exposes it so an account can be created without a browser.
export async function signUpWithPassword({ email, password, fetchImpl = fetch, signal }) {
  const res = await fetchImpl(`${IDENTITY}/accounts:signUp?key=${encodeURIComponent(API_KEY)}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, returnSecureToken: true }), signal,
  })
  const payload = await readJson(res)
  if (!res.ok) throw firebaseError(res.status, payload)
  return normalizeAuth(payload)
}

export async function refreshSession({ refreshToken, fetchImpl = fetch, signal }) {
  const res = await fetchImpl(`${SECURE_TOKEN}?key=${encodeURIComponent(API_KEY)}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`,
    signal,
  })
  const payload = await readJson(res)
  if (!res.ok) throw firebaseError(res.status, payload)
  return {
    idToken: payload.id_token,
    refreshToken: payload.refresh_token,
    uid: payload.user_id,
    expiresIn: Number(payload.expires_in) || 3600,
  }
}

// accounts:lookup fills in the email for a bare refresh-token login (securetoken only returns
// the uid), so the account card shows an address instead of an opaque uid.
export async function lookupAccount({ idToken, fetchImpl = fetch, signal }) {
  const res = await fetchImpl(`${IDENTITY}/accounts:lookup?key=${encodeURIComponent(API_KEY)}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken }), signal,
  })
  const payload = await readJson(res)
  if (!res.ok) throw firebaseError(res.status, payload)
  const u = payload?.users?.[0] ?? {}
  return { email: u.email ?? "", displayName: u.displayName ?? "", uid: u.localId ?? "" }
}

function normalizeAuth(p) {
  return {
    idToken: p.idToken,
    refreshToken: p.refreshToken,
    uid: p.localId,
    email: p.email ?? "",
    displayName: p.displayName ?? "",
    expiresIn: Number(p.expiresIn) || 3600,
  }
}

// Resolve a usable ID token from whatever the credential record holds.
// Accepts {key} (refresh token), {refresh}, or a raw string. Always refreshes: ID tokens
// live 1h and the host only stores what we hand back.
export async function idTokenFrom(auth, { fetchImpl = fetch } = {}) {
  const refreshToken = authRefresh(auth)
  if (!refreshToken) {
    const err = new Error("尚未登录 RusherAI 账号")
    err.code = "sign_in_required"
    throw err
  }
  const fresh = await refreshSession({ refreshToken, fetchImpl })
  return fresh
}

export function authRefresh(auth) {
  if (!auth) return ""
  if (typeof auth === "string") return auth.trim()
  return String(auth.key ?? auth.refresh ?? auth.access ?? "").trim()
}

// ---- firestore ----------------------------------------------------------------------------

const docPath = (path) => path.replace(/^\/+/, "")

export async function getDoc({ path, idToken, fetchImpl = fetch, signal }) {
  const res = await fetchImpl(`${FIRESTORE}/${docPath(path)}`, {
    headers: { authorization: `Bearer ${idToken}` }, signal,
  })
  const payload = await readJson(res)
  if (res.status === 404) return null
  if (!res.ok) throw firebaseError(res.status, payload)
  return fromFirestore(payload)
}

export async function patchDoc({ path, fields, idToken, fetchImpl = fetch, signal }) {
  const mask = Object.keys(fields).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&")
  const res = await fetchImpl(`${FIRESTORE}/${docPath(path)}?${mask}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${idToken}`, "content-type": "application/json" },
    body: JSON.stringify({ fields: toFirestore(fields) }), signal,
  })
  const payload = await readJson(res)
  if (!res.ok) throw firebaseError(res.status, payload)
  return fromFirestore(payload)
}

// Atomic commit (transaction). `writes` is a list of:
//   { update: path, fields: {...}, transform: [{field, increment}] }
// Field transforms are the REST equivalent of FieldValue.increment(). A single input write may
// carry both plain fields and increments; the API cannot update+transform one document in one
// op, so each expands into an update write and a separate transform write (neither is dropped).
export async function commit({ writes, idToken, fetchImpl = fetch, signal }) {
  const ops = []
  for (const w of writes) {
    const name = `${DOC_ROOT}/${docPath(w.update)}`
    const mask = Object.keys(w.fields ?? {})
    if (mask.length) ops.push({ update: { name, fields: toFirestore(w.fields ?? {}) }, updateMask: { fieldPaths: mask } })
    const transforms = (w.transform ?? []).map((t) => ({
      fieldPath: t.field,
      increment: { integerValue: String(Math.trunc(t.increment)) },
    }))
    if (transforms.length) ops.push({ transform: { document: name, fieldTransforms: transforms } })
  }
  const res = await fetchImpl(`${FIRESTORE}:commit`, {
    method: "POST",
    headers: { authorization: `Bearer ${idToken}`, "content-type": "application/json" },
    body: JSON.stringify({ writes: ops }), signal,
  })
  const payload = await readJson(res)
  if (!res.ok) throw firebaseError(res.status, payload)
  return payload
}

export async function runQuery({ collection, field, op = "EQUAL", value, limit = 50, idToken, fetchImpl = fetch, signal }) {
  const res = await fetchImpl(`${FIRESTORE}:runQuery`, {
    method: "POST",
    headers: { authorization: `Bearer ${idToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: collection }],
        where: { fieldFilter: { field: { fieldPath: field }, op, value: toFirestore({ v: value }).v } },
        limit,
      },
    }), signal,
  })
  const text = await res.text().catch(() => "")
  let lines
  try { lines = text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) } catch { lines = [] }
  if (!res.ok) throw firebaseError(res.status, lines[0] ?? { message: text })
  return lines.filter((l) => l.document).map((l) => fromFirestore(l.document))
}

// Referral codes are `RUSH` + 6 chars of the site's own alphabet (bundle `mw()`).
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
export function makeReferralCode(randomBytes = null) {
  const bytes = randomBytes ?? crypto.getRandomValues(new Uint8Array(6))
  let out = "RUSH"
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length]
  return out
}

// Initial profile — byte-for-byte the bundle's first-load document.
export function initialProfile({ uid, email = "", displayName = "", photoURL = "", referralCode }) {
  const now = Date.now()
  return {
    uid, email, displayName: displayName || (email ? email.split("@")[0] : "Member"), photoURL,
    referralCode, referredBy: null, referredByUid: null,
    weeklyTokens: WEEKLY_TOKENS, used: 0, bonusTokens: 0, referralCount: 0, totalUsed: 0,
    periodStart: now, createdAt: now, updatedAt: now,
  }
}

// ---- value codec --------------------------------------------------------------------------

export function toFirestore(obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) out[k] = { nullValue: null }
    else if (typeof v === "string") out[k] = { stringValue: v }
    else if (typeof v === "boolean") out[k] = { booleanValue: v }
    else if (typeof v === "number") out[k] = Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }
    else if (typeof v === "object" && !Array.isArray(v)) out[k] = { mapValue: { fields: toFirestore(v) } }
    else if (Array.isArray(v)) out[k] = { arrayValue: { values: v.map((x) => toFirestore({ x }).x) } }
    else out[k] = { stringValue: String(v) }
  }
  return out
}

export function fromFirestore(doc) {
  const fields = doc?.fields ?? {}
  const out = {}
  for (const [k, v] of Object.entries(fields)) out[k] = decodeValue(v)
  if (doc?.name) out._name = doc.name
  return out
}

function decodeValue(v) {
  if (!v || typeof v !== "object") return v
  if ("stringValue" in v) return v.stringValue
  if ("booleanValue" in v) return v.booleanValue
  if ("integerValue" in v) return Number(v.integerValue)
  if ("doubleValue" in v) return Number(v.doubleValue)
  if ("timestampValue" in v) return v.timestampValue
  if ("nullValue" in v) return null
  if ("mapValue" in v) return fromFirestore(v.mapValue)
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map(decodeValue)
  return v
}

// ---- domain helpers (mirror of the bundle's client logic) ---------------------------------

export function summarizeProfile(raw) {
  if (!raw) return null
  const weekly = Number(raw.weeklyTokens) || WEEKLY_TOKENS
  const used = Number(raw.used) || 0
  const bonus = Number(raw.bonusTokens) || 0
  const periodStart = Number(raw.periodStart) || 0
  const periodEnds = periodStart ? periodStart + WEEK_MS : 0
  const weeklyLeft = Math.max(0, weekly - used)
  return {
    uid: raw.uid ?? "",
    email: raw.email ?? "",
    displayName: raw.displayName ?? "",
    referralCode: raw.referralCode ?? "",
    referredBy: raw.referredBy ?? null,
    weeklyTokens: weekly,
    used,
    bonusTokens: bonus,
    referralCount: Number(raw.referralCount) || 0,
    totalUsed: Number(raw.totalUsed) || 0,
    periodStart,
    periodEnds,
    weeklyLeft,
    available: weeklyLeft + bonus,
    usedPct: weekly > 0 ? Math.min(100, Math.round((used / weekly) * 1000) / 10) : 0,
    windowExpired: Boolean(periodStart) && Date.now() - periodStart >= WEEK_MS,
    msUntilReset: periodStart ? Math.max(0, periodEnds - Date.now()) : 0,
  }
}
