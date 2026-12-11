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
import { readFileSync, writeFileSync, renameSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"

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

// A7: surface Firebase auth failures in Chinese instead of raw EMAIL_EXISTS / INVALID_LOGIN_CREDENTIALS.
const AUTH_MESSAGES = {
  EMAIL_EXISTS: "该邮箱已注册，请改用「邮箱 + 密码」登录",
  INVALID_LOGIN_CREDENTIALS: "邮箱或密码不对",
  INVALID_PASSWORD: "邮箱或密码不对",
  EMAIL_NOT_FOUND: "该邮箱未注册",
  WEAK_PASSWORD: "密码太弱（至少 6 位）",
  INVALID_EMAIL: "邮箱格式不对",
  INVALID_REFRESH_TOKEN: "登录已失效（refresh token 被吊销或改密），请在 RusherAI 卡片重新登录",
  TOKEN_EXPIRED: "登录已过期，请重新登录",
  USER_DISABLED: "账号已被停用",
  INVALID_ID_TOKEN: "登录态无效，请重新登录",
  OPERATION_NOT_ALLOWED: "站点未开放该登录方式",
}

function firebaseError(status, payload) {
  const raw = payload?.error?.message ?? payload?.message ?? `Firebase ${status}`
  const code = payload?.error?.status ?? payload?.error?.code
  const err = new Error(AUTH_MESSAGES[String(raw).toUpperCase()] ?? raw)
  err.status = status
  err.code = code
  err.rawMessage = raw
  return err
}

// C1: a permanently dead credential (revoked / password changed / disabled) must mark the account
// expired so the host stops routing to it and prompts re-login — NOT "kept" (silent dead account).
// Transient network / 5xx failures stay "kept". Detection uses the raw upstream code, not the
// human-facing (possibly translated) message.
export function isTerminalAuthError(error) {
  const s = String(error?.rawMessage ?? error?.code ?? error?.message ?? "").toUpperCase()
  return /INVALID_REFRESH_TOKEN|TOKEN_EXPIRED|USER_DISABLED|EMAIL_NOT_FOUND|INVALID_ID_TOKEN|INVALID_GRANT/.test(s)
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

// ID-token cache. The refresh token is permanent, but minting an ID token costs a securetoken
// round-trip (~300 ms) and the gateway spawns a FRESH plugin isolate per request, so an in-memory
// cache would never hit. The minted ID token (1 h life) is cached ON DISK keyed by a hash of the
// refresh token, shared by every isolate, with a 60 s safety buffer before expiry. This keeps the
// logged-in fast path (cooldown-cached chat) at ~0.05 s instead of paying a Firebase refresh first.
const SESSION_FILE = join(tmpdir(), "magpie-rusherai-session.v1.json")
const SESSION_IS_TEST = !!process.env.NODE_TEST_CONTEXT
let testSessions = {}
export function __resetSessionCache() { testSessions = {} }
function loadSessions() {
  if (SESSION_IS_TEST) return testSessions
  try { const m = JSON.parse(readFileSync(SESSION_FILE, "utf8")); return m && typeof m === "object" ? m : {} } catch { return {} }
}
function saveSessions(map) {
  if (SESSION_IS_TEST) { testSessions = map; return }
  try {
    const tmp = `${SESSION_FILE}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(map), { mode: 0o600 }) // holds a bearer ID token: owner-only
    renameSync(tmp, SESSION_FILE)
  } catch { /* a failed cache write must never break the request */ }
}
const sessionKey = (rt) => createHash("sha256").update(String(rt)).digest("hex").slice(0, 24)

export async function cachedSession({ refreshToken, fetchImpl = fetch, signal }) {
  const key = sessionKey(refreshToken)
  const map = loadSessions()
  const hit = map[key]
  if (hit && hit.idToken && Number(hit.expiresAt) - 60_000 > Date.now()) {
    return { idToken: hit.idToken, refreshToken, uid: hit.uid ?? "", expiresIn: Math.max(0, Math.round((Number(hit.expiresAt) - Date.now()) / 1000)) }
  }
  const fresh = await refreshSession({ refreshToken, fetchImpl, signal })
  const now = Date.now()
  map[key] = { idToken: fresh.idToken, uid: fresh.uid, expiresAt: now + (Number(fresh.expiresIn) || 3600) * 1000 }
  for (const [k, v] of Object.entries(map)) if (Number(v?.expiresAt) < now) delete map[k] // prune dead entries
  saveSessions(map)
  return { ...fresh, refreshToken: fresh.refreshToken || refreshToken }
}

// Drop a cached ID token so the next cachedSession re-mints. A Firestore 401 means the cached token
// was revoked early (password change / server-side revocation) or the local clock skewed; the refresh
// token is permanent, so the credential is NOT dead — re-mint once instead of poisoning every isolate
// until natural expiry (~59 min) (P2-10).
export function invalidateSession(refreshToken) {
  const key = sessionKey(refreshToken)
  const map = loadSessions()
  if (map[key]) { delete map[key]; saveSessions(map) }
}

// Usage-card cache, disk-backed for the same per-isolate reason as the ID-token cache: the gateway
// spawns a fresh isolate per request, so an in-memory Map would never hit (P2-9). Keyed by the same
// refresh-token hash; stores {until, value}. The TTL is computed at WRITE time (Date.now() inside
// usageCacheSet) so a slow failure — e.g. the 12 s usage timeout — is not cached already-expired, which
// a `now` captured before the await would do (P2-8). Success 60 s / failure 5 s are passed by the caller.
const USAGE_FILE = join(tmpdir(), "magpie-rusherai-usage.v1.json")
const USAGE_IS_TEST = !!process.env.NODE_TEST_CONTEXT
let testUsage = {}
export function __resetUsageCache() { testUsage = {} }
function loadUsage() {
  if (USAGE_IS_TEST) return testUsage
  try { const m = JSON.parse(readFileSync(USAGE_FILE, "utf8")); return m && typeof m === "object" ? m : {} } catch { return {} }
}
function saveUsage(map) {
  if (USAGE_IS_TEST) { testUsage = map; return }
  try {
    const tmp = `${USAGE_FILE}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(map), { mode: 0o600 })
    renameSync(tmp, USAGE_FILE)
  } catch { /* a failed cache write must never break the request */ }
}
export function usageCacheGet(refreshToken) {
  const hit = loadUsage()[sessionKey(refreshToken)]
  return hit && Number(hit.until) > Date.now() ? hit.value : null
}
export function usageCacheSet(refreshToken, value, ttlMs) {
  const map = loadUsage()
  const now = Date.now()
  map[sessionKey(refreshToken)] = { until: now + ttlMs, value }
  for (const [k, v] of Object.entries(map)) if (Number(v?.until) < now) delete map[k] // prune expired
  saveUsage(map)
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
  // R12: `??` treats an EMPTY `key` as a present value, so a record whose `key` was cleared (host
  // rotation, a partial write, an import that kept `refresh` only) but whose `refresh` still held the
  // token resolved to "" — the account then looked ANONYMOUS and every Firestore tool demanded a
  // re-login while a perfectly valid token sat in the same record. Take the first NON-EMPTY string.
  for (const field of [auth.key, auth.refresh]) {
    if (typeof field === "string" && field.trim()) return field.trim()
  }
  const access = typeof auth.access === "string" ? auth.access.trim() : ""
  // R6-P3: `access` holds the account EMAIL for login records, not a refresh token. Only accept it as
  // a last-resort token when it does not look like an email — else a malformed record (key lost) would
  // send the email to securetoken → INVALID_REFRESH_TOKEN → wrongly mark a live account expired.
  return access.includes("@") ? "" : access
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

// Atomic commit. `writes` is a list of:
//   { update: path, fields: {...}, transform: [{field, increment} | {field, appendMissingElements}] }
// Field transforms are the REST equivalent of FieldValue.increment() / arrayUnion(). A single input
// write may carry both plain fields and transforms. Firestore's Write.updateTransforms CAN combine
// update+transform on one document in a single op; here each input write is expanded into an update
// write plus a separate transform write, which :commit also accepts (the old JS SDK's shape, measured
// 200 live). The two-op expansion is kept because it is the live-verified shape; the "cannot combine
// update+transform" restriction applies to batchWrite, NOT to :commit (A11 comment correction).
// No currentDocument precondition is used: this project's rules reject readWrite transactions
// (recon FIREBASE.md §5), but a blind atomic commit with transforms is allowed (measured 200).
export async function commit({ writes, idToken, fetchImpl = fetch, signal }) {
  const ops = []
  for (const w of writes) {
    const name = `${DOC_ROOT}/${docPath(w.update)}`
    const mask = Object.keys(w.fields ?? {})
    if (mask.length) ops.push({ update: { name, fields: toFirestore(w.fields ?? {}) }, updateMask: { fieldPaths: mask } })
    const transforms = (w.transform ?? []).map((t) => {
      if (Array.isArray(t.appendMissingElements)) {
        return { fieldPath: t.field, appendMissingElements: { values: t.appendMissingElements.map((x) => toFirestore({ x }).x) } }
      }
      return { fieldPath: t.field, increment: { integerValue: String(Math.trunc(t.increment)) } }
    })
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

export async function runQuery({ collection, field, op = "EQUAL", value, limit = 50, cursorAfter = null, idToken, fetchImpl = fetch, signal }) {
  const structuredQuery = {
    from: [{ collectionId: collection }],
    where: { fieldFilter: { field: { fieldPath: field }, op, value: toFirestore({ v: value }).v } },
    // R9-2: explicit __name__ ordering is the cursor's anchor. `__name__` carries the built-in
    // document-name index, so this needs NO composite index and is safe for every existing caller.
    orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
    limit,
  }
  // R9-2 / R10-1: continuation via the protocol-legal structuredQuery cursor. Firestore v1
  // StructuredQuery has NO `startAfter` field (R9-2's guess) — the cursor type is
  // `Cursor { values: [Value], before: boolean }` and "startAfter" semantics are expressed as
  // `startAt: { values: [{referenceValue}], before: false }`. Google API JSON transcoding rejects
  // unknown fields with 400, which made R9-2's paging a silent total failure for any ledger of
  // >= 100 rows (a full page always triggers the next request). referenceValue is the full
  // document name (`projects/.../databases/(default)/documents/...`), matching __name__ ordering.
  // A cursor is stable under concurrent writes: offset paging can skip a row that arrives
  // between two pages, a cursor never does.
  if (cursorAfter) structuredQuery.startAt = { values: [{ referenceValue: cursorAfter }], before: false }
  const res = await fetchImpl(`${FIRESTORE}:runQuery`, {
    method: "POST",
    headers: { authorization: `Bearer ${idToken}`, "content-type": "application/json" },
    body: JSON.stringify({ structuredQuery }), signal,
  })
  const text = await res.text().catch(() => "")
  // Firestore REST :runQuery is a server-streaming RPC transcoded to a JSON ARRAY of
  // RunQueryResponse messages (recon fb.py parses with r.json(); 07_prod_evidence.py iterates
  // the array). Parse the whole body as JSON first; only fall back to NDJSON if that fails.
  // The old split("\n") parse threw on the real pretty-printed array and silently returned [],
  // breaking every referral claim/balance/info read against the live API (BUG #224).
  let rows
  try {
    const parsed = JSON.parse(text)
    rows = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    try { rows = text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) } catch { rows = [] }
  }
  if (!res.ok) throw firebaseError(res.status, rows[0] ?? { message: text })
  return rows.filter((l) => l && l.document).map((l) => fromFirestore(l.document))
}

// Bounded scan with explicit continuation. A full final page means completeness is unknown;
// only a short page proves the end. The resume point is the last actually returned document.
export async function runQueryAll({ collection, field, op = "EQUAL", value, pageSize = 100, maxRows = 1000, cursorAfter = null, idToken, fetchImpl = fetch, signal }) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || !Number.isInteger(maxRows) || maxRows < 1) {
    throw new RangeError("pageSize and maxRows must be positive integers")
  }
  const seen = new Map()
  let cursor = cursorAfter
  let lastReturned = null
  for (let page = 0; page < 12; page++) {
    const limit = Math.min(pageSize, maxRows - seen.size)
    const batch = await runQuery({ collection, field, op, value, limit, cursorAfter: cursor, idToken, fetchImpl, signal })
    // R12: drop a re-served boundary document. `startAt {values, before:false}` is the exclusive
    // (startAfter) shape — the same one the JS SDK emits — so a correct backend never re-serves the
    // cursor row. But a backend that DID serve it inclusively made every page yield limit-1 new rows
    // and left `tail === cursor`, i.e. a continuation cursor that can never advance: a caller
    // following the "continue with cursor=…" hint would loop forever with zero progress. Filtering the
    // exact boundary doc keeps the scan progressing under either semantics; `batch.length` (not the
    // filtered length) still drives the short-page test, so completeness is unchanged.
    const served = cursor ? batch.filter((d) => d?._name !== cursor) : batch
    for (const doc of served) {
      const key = doc?._name ?? doc?.id ?? doc?.uid ?? doc?.newUserUid ?? JSON.stringify(doc)
      if (!seen.has(key)) {
        seen.set(key, doc)
        lastReturned = doc?._name ?? null
        if (seen.size >= maxRows) break
      }
    }
    const capped = seen.size >= maxRows && batch.length >= limit
    if (capped) return { rows: [...seen.values()], truncated: true, nextCursor: lastReturned }
    if (batch.length < limit) return { rows: [...seen.values()], truncated: false, nextCursor: null }
    const tail = served[served.length - 1]?._name ?? null
    // No new row to anchor on (the page repeated what we already scanned) → an incomplete read with NO
    // usable cursor. Returning the old cursor here was a lie: resuming from it makes no progress.
    if (!tail || tail === cursor) return { rows: [...seen.values()], truncated: true, nextCursor: null }
    cursor = tail
  }
  return { rows: [...seen.values()], truncated: true, nextCursor: lastReturned }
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

// R8-2 (P11/O6): a vendor date field may be missing, non-numeric, or out of the Date range
// (|ms| > 8.64e15). A bare `new Date(ms).toISOString()` throws RangeError on those, which crashed
// the whole quota card AND check-in. Guard once here: non-finite / non-positive / out-of-range → null
// so callers OMIT the key instead of crashing or inventing an epoch date.
const MAX_DATE_MS = 8.64e15
export function isoDateOrNull(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0 || n > MAX_DATE_MS) return null
  const t = new Date(n).getTime()
  if (!Number.isFinite(t)) return null
  try { return new Date(t).toISOString() } catch { return null }
}

// A vendor numeric field is only "reported" when it is a real number or a numeric string.
// `Number(null)`, `Number("")` and `Number([])` are all 0 — treating those as a reported 0 is the
// fabrication this whole guard exists to prevent.
function reportedNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && v.trim() !== "") { const n = Number(v); return Number.isFinite(n) ? n : null }
  return null
}

export function summarizeProfile(raw) {
  if (!raw) return null
  // R12: a GENUINE `weeklyTokens: 0` (a revoked/blocked plan) used to fall back to the 50M default via
  // `Number(x) || WEEKLY_TOKENS`, so the card advertised a full allowance for an account that has none —
  // the same "fabricated reading" class as R8-1's fabricated `used`. Only an ABSENT / non-numeric
  // weeklyTokens falls back to the site's own initialiser value; a reported 0 stays 0.
  const reportedWeekly = reportedNumber(raw.weeklyTokens)
  const weekly = reportedWeekly !== null && reportedWeekly >= 0 ? reportedWeekly : WEEKLY_TOKENS
  // R8-1 (O5 / §P4.3 iron rule 2): preserve `used` nullability. `Number(null/undefined/"abc")||0`
  // fabricated a 0 for an UNKNOWN used, and the main routing window then reported used:0 — the host
  // reads 0% used as a fresh account and routes it to the FRONT. Unknown used must stay unknown so
  // windowsFrom can OMIT the key (host → null → not routed). A genuine 0 is still a known 0.
  const reportedUsed = reportedNumber(raw.used)
  const usedKnown = reportedUsed !== null
  const used = usedKnown ? reportedUsed : 0
  const bonus = Number(raw.bonusTokens) || 0
  // R8-2: a non-finite / non-positive / out-of-range periodStart is "no period", not a huge timestamp.
  const reportedStart = reportedNumber(raw.periodStart)
  const periodStart = reportedStart !== null && reportedStart > 0 && reportedStart <= MAX_DATE_MS ? reportedStart : 0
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
    usedKnown,
    bonusTokens: bonus,
    referralCount: Number(raw.referralCount) || 0,
    totalUsed: Number(raw.totalUsed) || 0,
    periodStart,
    periodEnds,
    weeklyLeft,
    available: weeklyLeft + bonus,
    // null when used is unknown → windowsFrom omits `used` (never fabricate 0 for routing).
    // R12: clamp BOTH ends. Only the 100 cap existed, so a negative `used` (corrupt doc) produced a
    // negative percentage that the card renders as a negative bar.
    usedPct: usedKnown ? (weekly > 0 ? Math.max(0, Math.min(100, Math.round((used / weekly) * 1000) / 10)) : 0) : null,
    windowExpired: Boolean(periodStart) && Date.now() - periodStart >= WEEK_MS,
    msUntilReset: periodStart ? Math.max(0, periodEnds - Date.now()) : 0,
  }
}
