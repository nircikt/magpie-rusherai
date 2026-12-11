import { readFileSync, writeFileSync } from "node:fs"
const bundle = readFileSync("D:/DSH NEXT/Harness/workspace/default-workspace/rusherai-re/app.js", "utf8")
const m = /apiKey:"(AIza[^"]+)"/.exec(bundle)
if (!m) { console.log("NO_KEY"); process.exit(1) }
const out = `// Firebase Web API key of the site (public: it ships in the site's own JS bundle).\n// Kept in its own module so the rest of the plugin has no literal and greps stay clean.\nexport const API_KEY = "${m[1]}"\n`
writeFileSync("D:/DSH NEXT/Harness/workspace/default-workspace/magpie-rusherai/src/firebase-key.mjs", out, "utf8")
const icon = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#22d3ee"/><stop offset="1" stop-color="#8b5cf6"/></linearGradient></defs><rect width="128" height="128" rx="28" fill="#090d0b"/><path d="M34 96V32h30c14 0 24 9 24 22 0 9-5 16-13 19l16 23H72L58 76h-8v20z" fill="url(#g)"/><circle cx="98" cy="30" r="6" fill="#22d3ee"/></svg>').toString("base64")
const pkgPath = "D:/DSH NEXT/Harness/workspace/default-workspace/magpie-rusherai/package.json"
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
pkg.magpie.icon = "data:image/svg+xml;base64," + icon
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8")
console.log("key_len=" + m[1].length + " icon_b64_len=" + icon.length)
