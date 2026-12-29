#!/usr/bin/env node
/**
 * Keep .env.example in sync with the config schema.
 *
 * The template and src/config.js drift the moment one key is added by hand, and the
 * coverage test in test/unit.test.js is the only thing that notices -- by failing in the
 * middle of someone else's session. This reports what is missing and what no longer
 * exists, and with --write appends the missing keys using each key's *real* default and
 * rewrites example values that no longer match the schema default: a template whose example
 * value differs from the code's default teaches the wrong thing.
 *
 *   node tools/env_example.mjs          # report (exit 1 when out of sync)
 *   node tools/env_example.mjs --write  # append missing keys
 */
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULTS } from '../src/config.js'

const file = path.join(import.meta.dirname, '..', '.env.example')
const write = process.argv.includes('--write')
const text = fs.readFileSync(file, 'utf8')
const documented = new Set([...text.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]))
const schemaEnv = new Map(Object.entries(DEFAULTS).map(([k, v]) => [v.env, k]))

const missing = [...schemaEnv.keys()].filter((e) => !documented.has(e))
const stale = [...documented].filter((e) => !schemaEnv.has(e))

// The other way this file lies: a key keeps the *old* default in its example line forever.
// Somebody reads `#DUCK_SPEAK_MAX_SENTENCES=3`, copies it, and gets a limit the code no longer
// has. Coverage tests cannot see that -- the key is documented, the value is not true.
const drifted = []
const refreshed = text.replace(/^#([A-Z][A-Z0-9_]+)=(.*)$/gm, (line, env, val) => {
  const key = schemaEnv.get(env)
  if (!key) return line
  const def = DEFAULTS[key]
  // Only numbers and flags have one true spelling of a default here. Strings carry hand-written
  // placeholders (`#DUCK_HOST=(required)`) that are more useful than the default, and floats
  // differ cosmetically (`1.0` vs `1`) -- rewriting those would churn thirty lines to hide the
  // two that actually lied.
  if (def.kind !== 'int' && def.kind !== 'bool') return line
  const want = String(def.def)
  if (val === want) return line
  drifted.push(`${env}: ${val || '(empty)'} -> ${want}`)
  return `#${env}=${want}`
})

console.log(`missing from .env.example: ${missing.length ? missing.join(', ') : '(none)'}`)
console.log(`unknown keys in .env.example: ${stale.length ? stale.join(', ') : '(none)'}`)
console.log(`example values that no longer match the default: ${drifted.length ? drifted.join('; ') : '(none)'}`)

if (write && (missing.length || drifted.length)) {
  let body = refreshed
  if (missing.length) {
    let add = '\n# ---- appended by tools/env_example.mjs (move these into their section) ----\n'
    for (const env of missing) {
      const key = schemaEnv.get(env)
      const def = DEFAULTS[key]
      add += `# ${key} (default ${JSON.stringify(def.def)}${def.kind ? `, ${def.kind}` : ''})\n#${env}=${def.def}\n`
    }
    body = body.replace(/\s*$/, '\n') + add
  }
  fs.writeFileSync(file, body)
  console.log(`appended ${missing.length} keys, refreshed ${drifted.length} example values`)
}
// Reporting drift is the point; but a run that just fixed it must not also report failure,
// or `--write` looks like it did not work.
process.exit(missing.length || stale.length || (drifted.length && !write) ? 1 : 0)
