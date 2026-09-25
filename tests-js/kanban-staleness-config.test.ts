/**
 * Behavioral coverage for the kanban dashboard's configurable staleness tiers.
 *
 * The dashboard bundle (`plugins/kanban/dashboard/dist/index.js`) is a plain
 * IIFE that bails out immediately without `window.__HERMES_PLUGIN_SDK__` and
 * exports nothing, so the card-colouring helpers can't be imported directly.
 * We extract the self-contained staleness block from the bundle source and
 * evaluate it, which exercises the real shipped code rather than a copy.
 *
 * Contract under test:
 *  - a null/absent config reproduces the historical hardcoded thresholds
 *    exactly (running: amber 10m, red 1h; ready/blocked: 1h/24h; todo: 7d/30d)
 *  - `config.staleness` overrides the tiers per status
 *  - `config.staleness_running_basis: "heartbeat"` colours a running card by
 *    time since its last kanban_heartbeat instead of wall-clock start age,
 *    falling back to start age when the run has never heartbeat
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { describe, test } from 'vitest'

const REPO_ROOT = path.resolve(__dirname, '..')
const BUNDLE = path.join(REPO_ROOT, 'plugins/kanban/dashboard/dist/index.js')

const HOUR = 60 * 60
const DAY = 24 * HOUR

const AMBER = 'hermes-kanban-card--stale-amber'
const RED = 'hermes-kanban-card--stale-red'

type Tier = { amber?: number; red?: number }
type Config = {
  staleness?: Record<string, Tier>
  staleness_running_basis?: string
} | null

type Age = {
  created_age_seconds?: number | null
  started_age_seconds?: number | null
  heartbeat_age_seconds?: number | null
}

type Task = { status: string; age?: Age | null }

type StalenessClass = (task: Task | null, config: Config) => string

/**
 * Pull `const STALENESS = {...}` through the end of `stalenessClass` out of the
 * bundle and evaluate it. Fails loudly if the block can't be located, so a
 * refactor that renames or relocates it surfaces here instead of silently
 * testing nothing.
 */
function loadStalenessClass(): StalenessClass {
  const source = fs.readFileSync(BUNDLE, 'utf-8')

  const start = source.indexOf('const STALENESS = {')
  assert.notEqual(start, -1, 'could not find `const STALENESS = {` in the dashboard bundle')

  const marker = '  function stalenessClass(task, config) {'
  const fnStart = source.indexOf(marker, start)
  assert.notEqual(fnStart, -1, 'could not find `stalenessClass(task, config)` in the dashboard bundle')

  // The function body ends at the first line that is exactly two-space `}`.
  const end = source.indexOf('\n  }\n', fnStart)
  assert.notEqual(end, -1, 'could not find the end of `stalenessClass` in the dashboard bundle')

  const block = source.slice(start, end + '\n  }\n'.length)
  // eslint-disable-next-line no-new-func
  return new Function(`${block}\nreturn stalenessClass;`)() as StalenessClass
}

const stalenessClass = loadStalenessClass()

function running(age: Age): Task {
  return { status: 'running', age }
}

describe('kanban dashboard staleness tiers', () => {
  test('an unset config reproduces the historical hardcoded thresholds', () => {
    for (const config of [null, {}] as Config[]) {
      // running: amber at 10m, red at 1h, measured from start age
      assert.equal(stalenessClass(running({ started_age_seconds: 9 * 60 }), config), '')
      assert.equal(stalenessClass(running({ started_age_seconds: 10 * 60 }), config), AMBER)
      assert.equal(stalenessClass(running({ started_age_seconds: HOUR - 1 }), config), AMBER)
      assert.equal(stalenessClass(running({ started_age_seconds: HOUR }), config), RED)

      // ready / blocked: amber at 1h, red at 24h, measured from created age
      for (const status of ['ready', 'blocked']) {
        assert.equal(stalenessClass({ status, age: { created_age_seconds: HOUR - 1 } }, config), '')
        assert.equal(stalenessClass({ status, age: { created_age_seconds: HOUR } }, config), AMBER)
        assert.equal(stalenessClass({ status, age: { created_age_seconds: 24 * HOUR } }, config), RED)
      }

      // todo: amber at 7d, red at 30d
      assert.equal(stalenessClass({ status: 'todo', age: { created_age_seconds: 6 * DAY } }, config), '')
      assert.equal(stalenessClass({ status: 'todo', age: { created_age_seconds: 7 * DAY } }, config), AMBER)
      assert.equal(stalenessClass({ status: 'todo', age: { created_age_seconds: 30 * DAY } }, config), RED)
    }
  })

  test('a status with no tier and a task with no age are never coloured', () => {
    assert.equal(stalenessClass({ status: 'done', age: { created_age_seconds: 99 * DAY } }, null), '')
    assert.equal(stalenessClass({ status: 'running', age: null }, null), '')
    assert.equal(stalenessClass(null, null), '')
    assert.equal(stalenessClass(running({ started_age_seconds: null }), null), '')
  })

  test('config.staleness overrides the thresholds per status', () => {
    // The lab default suggested in the card: running amber 1h, red 4h, which
    // matches what the dispatcher actually enforces.
    const config: Config = { staleness: { running: { amber: HOUR, red: 4 * HOUR } } }

    // A 90-minute render is amber, not red — under the old constants it was red.
    assert.equal(stalenessClass(running({ started_age_seconds: 90 * 60 }), config), AMBER)
    assert.equal(stalenessClass(running({ started_age_seconds: HOUR - 1 }), config), '')
    assert.equal(stalenessClass(running({ started_age_seconds: 4 * HOUR }), config), RED)

    // Statuses the override didn't mention keep their defaults.
    assert.equal(stalenessClass({ status: 'ready', age: { created_age_seconds: HOUR } }, config), AMBER)
  })

  test('heartbeat basis colours running cards by liveness, not duration', () => {
    const config: Config = {
      staleness: { running: { amber: HOUR, red: 4 * HOUR } },
      staleness_running_basis: 'heartbeat',
    }

    // The reported regression: 8h46m old, heartbeat one minute ago, live PID.
    // Under the start-age basis this is red; under the heartbeat basis it's clean.
    const healthyLongRun = running({ started_age_seconds: 31560, heartbeat_age_seconds: 60 })
    assert.equal(stalenessClass(healthyLongRun, config), '')
    assert.equal(stalenessClass(healthyLongRun, { staleness: config.staleness }), RED)

    // The inverse: young task whose worker died — red despite a short start age.
    assert.equal(
      stalenessClass(running({ started_age_seconds: 59 * 60, heartbeat_age_seconds: 5 * HOUR }), config),
      RED,
    )

    // No heartbeat recorded yet: fall back to start age rather than going blank.
    assert.equal(
      stalenessClass(running({ started_age_seconds: 5 * HOUR, heartbeat_age_seconds: null }), config),
      RED,
    )
  })

  test('the bundle fallback tiers match the backend defaults in plugin_api.py', () => {
    const py = fs.readFileSync(path.join(REPO_ROOT, 'plugins/kanban/dashboard/plugin_api.py'), 'utf-8')
    const block = py.slice(py.indexOf('_DEFAULT_STALENESS'), py.indexOf('_STALENESS_RUNNING_BASES'))

    // Each status' amber/red must agree with what the bundle falls back to when
    // GET /config is unreachable, else an offline dashboard silently recolours.
    const expected: Record<string, [number, number]> = {
      ready: [HOUR, 24 * HOUR],
      running: [10 * 60, HOUR],
      blocked: [HOUR, 24 * HOUR],
      todo: [7 * DAY, 30 * DAY],
    }

    for (const [status, [amber, red]] of Object.entries(expected)) {
      const row = block.split('\n').find((line) => line.trim().startsWith(`"${status}"`))
      assert.ok(row, `no _DEFAULT_STALENESS row for status ${status}`)

      const evaluate = (expr: string): number =>
        // eslint-disable-next-line no-new-func
        new Function(`return ${expr};`)() as number

      const amberExpr = row.match(/"amber":\s*([^,]+),/)
      const redExpr = row.match(/"red":\s*([^}]+)\}/)
      assert.ok(amberExpr && redExpr, `could not parse tiers for ${status}: ${row}`)

      assert.equal(evaluate(amberExpr[1]), amber, `${status}.amber`)
      assert.equal(evaluate(redExpr[1]), red, `${status}.red`)

      // And the bundle's own copy agrees for the same status.
      assert.equal(stalenessClass({ status, age: { created_age_seconds: amber, started_age_seconds: amber } }, null), AMBER)
      assert.equal(stalenessClass({ status, age: { created_age_seconds: red, started_age_seconds: red } }, null), RED)
    }
  })
})
