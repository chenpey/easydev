import assert from 'node:assert/strict'
import test from 'node:test'

// Regression guard for the silent config loss fixed in 0.57.3: `stallTimeoutSec`
// is a Host-legal per-entry field (`plugin/config.js` ENTRY_FIELDS + 0/30..7200
// validation, `plugin/lib/model-router.js` bindingOf), but the rule text grammar
// has no slot for it. Every rule-text write-back path must therefore carry the
// previous entry's value over instead of rebuilding `entries` from the parse
// result alone.
test('routing entries keep stallTimeoutSec across rule-text write-backs', async () => {
  const {
    applyStagedPicks,
    formatRoutingEntries,
    parseRoutingText,
    preserveEntryStallTimeouts,
  } = await import('../client/routing-text.ts')
  const { normalizeEasyDevConfig } = await import('../plugin/config.js')

  // (a) Staged 「添加条目」 pick on a route whose agy entry carries the field.
  const models = {
    'agy-route': {
      entries: [
        { provider: 'agy', model: 'gemini-4-neon-high', reasoningEffort: 'inherit', totalTimeoutSec: 900, stallTimeoutSec: 240 },
      ],
    },
  }
  const merged = applyStagedPicks(models, {}, { 'agy-route': '* * magpie/opencode-go/deepseek-v4.1-flash' })
  assert.deepEqual(merged.applied, ['agy-route'])
  assert.equal(merged.models['agy-route'].entries[0].stallTimeoutSec, 240, 'existing entry keeps its stallTimeoutSec')
  assert.equal(merged.models['agy-route'].entries[0].totalTimeoutSec, 900)
  assert.equal(Object.hasOwn(merged.models['agy-route'].entries[1], 'stallTimeoutSec'), false, 'non-agy entry never inherits it')
  assert.doesNotThrow(() => normalizeEasyDevConfig({ models: merged.models }))

  // (b) Exact visible-key hit keeps the value; inputs stay untouched.
  const previous = [
    { provider: 'agy', model: 'm1', totalTimeoutSec: 600, stallTimeoutSec: 120, days: [1, 2] },
    { provider: 'agy', model: 'm2' },
  ]
  const snapshot = JSON.stringify(previous)
  const exact = preserveEntryStallTimeouts([
    { provider: 'agy', model: 'm1', totalTimeoutSec: 600, days: [1, 2] },
  ], previous)
  assert.equal(exact[0].stallTimeoutSec, 120)
  assert.equal(JSON.stringify(previous), snapshot, 'preserveEntryStallTimeouts must not mutate its inputs')

  // (c) In-place edit of days / totalTimeoutSec falls back to (provider, model).
  const edited = preserveEntryStallTimeouts([
    { provider: 'agy', model: 'm1', totalTimeoutSec: 900, days: [3] },
  ], previous)
  assert.equal(edited[0].stallTimeoutSec, 120, 'same provider/model entry keeps the value across a schedule or timeout edit')
  assert.equal(edited[0].totalTimeoutSec, 900)

  // (d) Deleting an entry never leaks its value to a sibling of the same model.
  const shrunk = preserveEntryStallTimeouts([{ provider: 'agy', model: 'm2' }], previous)
  assert.equal(Object.hasOwn(shrunk[0], 'stallTimeoutSec'), false, 'deleted entry value must not leak to a surviving sibling')
  const replaced = preserveEntryStallTimeouts([{ provider: 'agy', model: 'm3' }], previous)
  assert.equal(Object.hasOwn(replaced[0], 'stallTimeoutSec'), false, 'unmatched entry never inherits an unrelated value')
  // A surviving sibling of the *same* model must not inherit the deleted one's
  // value: matching consumes the no-field previous entry in the first pass too.
  const siblings = [
    { provider: 'agy', model: 'm1', totalTimeoutSec: 600, stallTimeoutSec: 120, days: [1, 2] },
    { provider: 'agy', model: 'm1', totalTimeoutSec: 600, days: [3] },
  ]
  const afterDelete = preserveEntryStallTimeouts([{ provider: 'agy', model: 'm1', totalTimeoutSec: 600, days: [3] }], siblings)
  assert.equal(Object.hasOwn(afterDelete[0], 'stallTimeoutSec'), false, 'same-model sibling must not inherit a deleted entry value')

  // (e) Non-agy entries never inherit the field, even from a stale previous entry.
  const nonAgy = preserveEntryStallTimeouts(
    [{ provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' }],
    [{ provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash', stallTimeoutSec: 60 }],
  )
  assert.equal(Object.hasOwn(nonAgy[0], 'stallTimeoutSec'), false)

  // (f) Normalization is idempotent: the preserved entries equal the committed
  // ones, which is what the settings card's dirty check compares against.
  const roundTrip = preserveEntryStallTimeouts(parseRoutingText(formatRoutingEntries(previous)).entries, previous)
  assert.deepEqual(roundTrip, previous, 'unchanged text must normalize back to the committed entries')

  // (g) Client-side pre-validation mirrors the Host rule (0 or 30..7200, agy only).
  const { validateLogicalModels } = await import('../client/dsh-model-helpers.ts')
  const routeOf = entry => ({ r: { entries: [entry] } })
  assert.deepEqual(validateLogicalModels(routeOf({ provider: 'agy', model: 'm1', reasoningEffort: 'inherit', stallTimeoutSec: 0 })), [])
  assert.deepEqual(validateLogicalModels(routeOf({ provider: 'agy', model: 'm1', reasoningEffort: 'inherit', stallTimeoutSec: 240 })), [])
  assert.ok(validateLogicalModels(routeOf({ provider: 'agy', model: 'm1', reasoningEffort: 'inherit', stallTimeoutSec: 5 })).length > 0)
  assert.ok(validateLogicalModels(routeOf({ provider: 'agy', model: 'm1', reasoningEffort: 'inherit', stallTimeoutSec: 7201 })).length > 0)
  assert.ok(validateLogicalModels(routeOf({ provider: 'magpie', model: 'm1', stallTimeoutSec: 60 })).length > 0)
})
