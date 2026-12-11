// _audit_r9_live.mjs — live Firestore REST compatibility probe (read-only, own account). DELETE AFTER USE.
import { loadAccount } from "./src/tools.mjs"
import { authRefresh, cachedSession } from "./src/firebase.mjs"

const FIRESTORE = "https://firestore.googleapis.com/v1/projects/aichat-1a829/databases/(default)/documents"
const acct = loadAccount()
if (!acct) { console.log("NO_ACCOUNT"); process.exit(0) }
const s = await cachedSession({ refreshToken: authRefresh(acct) })
const { idToken, uid } = s
console.log("uid:", uid)

async function rawQuery(label, structuredQuery, extra = {}) {
  const res = await fetch(`${FIRESTORE}:runQuery`, {
    method: "POST",
    headers: { authorization: `Bearer ${idToken}`, "content-type": "application/json" },
    body: JSON.stringify({ structuredQuery, ...extra }),
  })
  const text = await res.text()
  let rows = []
  try { const p = JSON.parse(text); rows = Array.isArray(p) ? p : [p] } catch {}
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r ?? {})))]
  console.log(`\n[${label}] status=${res.status} rows=${rows.length} responseKeys=${JSON.stringify(keys)}`)
  if (!res.ok) console.log("  errorBody:", text.slice(0, 400))
  else console.log("  firstRow:", JSON.stringify(rows[0] ?? null).slice(0, 300))
  return { res, rows, text }
}

const base = {
  from: [{ collectionId: "referrals" }],
  where: { fieldFilter: { field: { fieldPath: "referrerUid" }, op: "EQUAL", value: { stringValue: uid } } },
  limit: 2,
}

// A: current 0.2.11 shape — orderBy __name__ added by R8-3
await rawQuery("A orderBy __name__", { ...base, orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }] })
// B: pre-R8 shape — no orderBy
await rawQuery("B no orderBy (old)", base)
// C: is top-level pageToken even a valid request field?
await rawQuery("C pageToken bogus", { ...base, orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }] }, { pageToken: "bogus-token" })
// D: does offset work (the protocol-correct pagination)?
await rawQuery("D offset:1", { ...base, orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }], offset: 1 })
process.exit(0)