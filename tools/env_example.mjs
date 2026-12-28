#!/usr/bin/env node
/**
 * Keep .env.example in sync with the config schema.
 *
 * The template and src/config.js drift the moment one key is added by hand, and the
 * coverage test in test/unit.test.js is the only thing that notices -- by failing in the
 * middle of someone else's session. This reports what is missing and what no longer
 * exists, and with --write appends the missing keys using each key's *real* default: a
 * template whose example value differs from the code's default teaches the wrong thing.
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

console.log(`missing from .env.example: ${missing.length ? missing.join(', ') : '(none)'}`)
console.log(`unknown keys in .env.example: ${stale.length ? stale.join(', ') : '(none)'}`)

if (write && missing.length) {
  let add = '\n# ---- appended by tools/env_example.mjs (move these into their section) ----\n'
  for (const env of missing) {
    const key = schemaEnv.get(env)
    const def = DEFAULTS[key]
    add += `# ${key} (default ${JSON.stringify(def.def)}${def.kind ? `, ${def.kind}` : ''})\n#${env}=${def.def}\n`
  }
  fs.writeFileSync(file, text.replace(/\s*$/, '\n') + add)
  console.log(`appended ${missing.length} keys`)
}
process.exit(missing.length || stale.length ? 1 : 0)
