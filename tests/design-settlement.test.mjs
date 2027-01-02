import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { apply as applyConfig, DEFAULT_CONFIG } from '../plugin/config.js'
import { createEasyDevService } from '../plugin/easydev-service.js'
import { createStateStore } from '../plugin/state-store.js'
import { createRoleDelegation } from '../plugin/role-delegation.js'
import {
  DESIGN_HARD_CAP_BYTES,
  DESIGN_REMIND_CAP_BYTES,
  DESIGN_SOFT_CAP_FULL_BYTES,
  OVERSIZED_DESIGN_DRAFT_HEADING,
  TRUNCATED_DESIGN_DRAFT_HEADING,
  designSizeTierWarning,
  inspectDesignMarkdown,
  renderDesignMarkdown,
  verifyDesignManifestAnchors,
} from '../plugin/lib/design-output.js'
import { settleDesignMarkdown } from '../plugin/lib/design-settlement.js'

const FIXED_NOW_MS = Date.parse('2027-01-02T12:00:00.000Z')
const FIXED_ISO = new Date(FIXED_NOW_MS).toISOString()

function makeTempWorkspace(t, prefix = 'easydev-design-settlement-') {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(ws, { recursive: true, force: true }))
  return ws
}

function makeOutputTarget(ws, relPath, { archiveExisting = false } = {}) {
  const targetReal = join(ws, relPath)
  mkdirSync(dirname(targetReal), { recursive: true })
  return {
    workspaceReal: ws,
    targetReal,
    outputPath: relPath,
    archiveExisting,
  }
}

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    domain() { return this },
    async get(k) { return map.get(k) },
    async set(k, v) { map.set(k, v) },
    async delete(k) { map.delete(k) },
    async keys(prefix) { return [...map.keys()].filter(k => k.startsWith(prefix)) },
  }
}

function makeDelegationHarness({ config = DEFAULT_CONFIG, subagents = null, agyClientFactory, now = () => FIXED_NOW_MS } = {}) {
  const storage = createMemoryStorage()
  const services = new Map()
  const ctx = {
    get(key) { return services.get(key) },
    provide(key, val) { services.set(key, val) },
    on() {},
    effect() {},
    logger: { warn() {}, debug() {} },
  }
  services.set('storage', storage)
  if (subagents) services.set('subagents', subagents)
  applyConfig(ctx, config)
  const store = createStateStore(ctx, { now, activeHandles: new Map() })
  services.set('easydevStateStore', store)
  const svc = createEasyDevService(ctx)
  services.set('easydevService', svc)
  const delegation = createRoleDelegation(ctx, {
    activeHandles: store.activeHandles,
    now,
    ...(agyClientFactory ? { agyClientFactory } : {}),
  })
  return { ctx, store, svc, delegation, storage }
}

function makeAgyClientFactory() {
  const clients = []
  const agyClientFactory = () => {
    let resolvePrompt
    const promptPromise = new Promise(r => { resolvePrompt = r })
    const state = {
      sessionId: `acp-design-${clients.length + 1}`,
      text: '',
      toolCallCount: 0,
      deniedPermissionCount: 0,
      deniedEvents: [],
      currentModeId: 'default',
      warnings: [],
      lastActivityAt: Date.now(),
      toolCalls: [],
      toolKindCounts: {},
    }
    const client = {
      state,
      canceled: false,
      finish(text, stopReason = 'end_turn') {
        state.text = text
        resolvePrompt({ stopReason, text })
      },
      async start() { return { sessionId: state.sessionId } },
      async setMode(m) { state.currentModeId = m; return {} },
      async setModel(s) { return { model: s, thoughtLevel: 'high', requested: s, matched: true } },
      async prompt() { return promptPromise },
      cancel() { this.canceled = true; resolvePrompt({ stopReason: 'cancelled', text: state.text }) },
      forceKill() {},
      dispose() {},
    }
    clients.push(client)
    return client
  }
  return { agyClientFactory, clients }
}

async function waitForRecord(store, childId, predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rec = await store.getSubagent(childId)
    if (predicate(rec)) return rec
    await new Promise(r => setTimeout(r, 5))
  }
  return store.getSubagent(childId)
}

function makeAgyDesignConfig() {
  return {
    ...DEFAULT_CONFIG,
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { provider: 'agy', model: 'gemini-3-flash', reasoningEffort: 'inherit' },
    },
  }
}

function makeDshDesignConfig() {
  return {
    ...DEFAULT_CONFIG,
    roles: {
      ...DEFAULT_CONFIG.roles,
      design: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'inherit' },
    },
  }
}

function makeDesignPayload({ design = 'Keep design minimal and explicit.', changeManifest = [], summary = 'Short summary.' } = {}) {
  return {
    title: 'Design Settlement Check',
    summary,
    non_goals: ['No unrelated changes'],
    change_manifest: changeManifest,
    design,
    acceptance: ['Writes identical content and deduplicates warnings'],
    open_questions: [],
  }
}

test('settleDesignMarkdown covers first write, EEXIST, archiveExisting, allowOverwrite, and computed sectionBytes', t => {
  const ws = makeTempWorkspace(t)
  const target = makeOutputTarget(ws, 'scratch/spec/design.md')
  const md = [
    `版本: v1｜冻结时间: ${FIXED_ISO}`,
    '',
    '# Design',
    '',
    '## 冻结施工规格',
    '',
    '### 验收标准（acceptance）',
    '- Writes verbatim',
    '',
    '### 详细契约与设计',
    'Body content.',
    '',
  ].join('\n')

  // 1. First write
  const r1 = settleDesignMarkdown({ markdown: md, outputTarget: target })
  assert.equal(r1.outcome, 'written')
  assert.equal(r1.oversized, false)
  assert.equal(r1.ownsOutputPath, true)
  assert.equal(r1.writeRes.ok, true)
  assert.equal(r1.bytes, Buffer.byteLength(md, 'utf8'))
  assert.equal(r1.hardCapBytes, DESIGN_HARD_CAP_BYTES)
  assert.ok(r1.sectionBytes && r1.sectionBytes.sections.length > 0)
  assert.ok(Array.isArray(r1.topSections) && r1.topSections.length <= 3)
  assert.equal(readFileSync(target.targetReal, 'utf8'), md)
  assert.deepEqual(r1.warnings, [])

  // 2. EEXIST on first round with different content
  const mdV2 = md.replace('Body content.', 'Updated body content.')
  const rEexist = settleDesignMarkdown({ markdown: mdV2, outputTarget: target, allowOverwrite: false })
  assert.equal(rEexist.outcome, 'write_failed')
  assert.equal(rEexist.oversized, false)
  assert.equal(rEexist.ownsOutputPath, false)
  assert.equal(rEexist.writeRes.ok, false)
  assert.equal(rEexist.writeRes.code, 'EEXIST')
  assert.equal(readFileSync(target.targetReal, 'utf8'), md)

  // 3. archiveExisting archives old content and writes new content
  const rArchive = settleDesignMarkdown({
    markdown: mdV2,
    outputTarget: { ...target, archiveExisting: true },
    allowOverwrite: false,
  })
  assert.equal(rArchive.outcome, 'written')
  assert.equal(rArchive.ownsOutputPath, true)
  assert.equal(rArchive.writeRes.ok, true)
  assert.ok(typeof rArchive.writeRes.archivedTo === 'string' && rArchive.writeRes.archivedTo.length > 0)
  assert.equal(readFileSync(target.targetReal, 'utf8'), mdV2)
  assert.equal(readFileSync(join(ws, rArchive.writeRes.archivedTo), 'utf8'), md)

  // 4. Continuation allowOverwrite replaces file without archive
  const mdV3 = md.replace('Body content.', 'Continuation v3 content.')
  const rOverwrite = settleDesignMarkdown({ markdown: mdV3, outputTarget: target, allowOverwrite: true })
  assert.equal(rOverwrite.outcome, 'written')
  assert.equal(rOverwrite.ownsOutputPath, true)
  assert.equal(rOverwrite.writeRes.ok, true)
  assert.equal(readFileSync(target.targetReal, 'utf8'), mdV3)
})

test('settleDesignMarkdown writes oversized salvage draft with banner, rawBytes, and custom hardCapBytes support', t => {
  const ws = makeTempWorkspace(t)
  const target = makeOutputTarget(ws, 'scratch/spec/oversized.md')
  const body = 'a'.repeat(DESIGN_HARD_CAP_BYTES + 128)
  const md = [
    `版本: v1｜冻结时间: ${FIXED_ISO}`,
    '',
    '# Oversized',
    '',
    '## 冻结施工规格',
    '',
    '### 详细契约与设计',
    body,
    '',
  ].join('\n')

  const res = settleDesignMarkdown({ markdown: md, outputTarget: target })
  const expectedBytes = Buffer.byteLength(md, 'utf8')
  assert.equal(res.outcome, 'oversized_draft')
  assert.equal(res.oversized, true)
  assert.equal(res.ownsOutputPath, true)
  assert.equal(res.bytes, expectedBytes)
  assert.equal(res.hardCapBytes, DESIGN_HARD_CAP_BYTES)
  assert.equal(res.writeRes.ok, true)
  assert.ok(res.warnings.some(w => w.includes('DESIGN_OUTPUT_OVERSIZED')))
  const written = readFileSync(target.targetReal, 'utf8')
  assert.equal(written.split('\n')[0], OVERSIZED_DESIGN_DRAFT_HEADING)
  assert.ok(written.includes(`${expectedBytes} bytes`))

  // Custom hardCapBytes overrides threshold and matching tierWarning
  const customTarget = makeOutputTarget(ws, 'scratch/spec/custom-cap.md')
  const customMd = '版本: v1｜冻结时间: 2027-01-02T12:00:00.000Z\n\n## 冻结施工规格\n\n### 验收标准\n- ok\n'
  const customRes = settleDesignMarkdown({ markdown: customMd, outputTarget: customTarget, hardCapBytes: 32 })
  assert.equal(customRes.outcome, 'oversized_draft')
  assert.equal(customRes.oversized, true)
  assert.equal(customRes.hardCapBytes, 32)
  assert.ok(customRes.warnings.some(w => w.includes('DESIGN_OUTPUT_OVERSIZED') && w.includes('32 bytes')))
})

test('settleDesignMarkdown deduplicates warnings in order: baseWarnings -> anchors (blocking, warnings) -> tierWarning', t => {
  const ws = makeTempWorkspace(t)
  writeFileSync(join(ws, 'existing.js'), 'export const keepMe = 1\n', 'utf8')
  const target = makeOutputTarget(ws, 'scratch/spec/anchors.md')
  const filler = 'x'.repeat(DESIGN_REMIND_CAP_BYTES + 256)
  const payload = makeDesignPayload({
    design: filler,
    changeManifest: [
      { path: 'missing-anchor.js', action: 'modify', symbols: 'foo', responsibility: 'Missing path' },
      { path: 'existing.js', action: 'create', symbols: 'keepMe', responsibility: 'Already exists' },
    ],
  })
  const rendered = renderDesignMarkdown(payload, { version: 1, frozenAt: FIXED_ISO })
  const anchorCheck = verifyDesignManifestAnchors(ws, { markdown: rendered.markdown, structured: payload })
  assert.ok(anchorCheck.blocking.length >= 1)
  assert.ok(anchorCheck.warnings.length >= 1)
  const expectedTier = designSizeTierWarning(Buffer.byteLength(rendered.markdown, 'utf8'), rendered.sectionBytes)
  assert.ok(expectedTier && expectedTier.includes('DESIGN_OUTPUT_SIZE_REMIND'))

  const baseWarnings = [
    'BASE_CUSTOM_WARNING',
    anchorCheck.blocking[0], // duplicate of blocking warning should stay at original position
  ]
  const res = settleDesignMarkdown({
    markdown: rendered.markdown,
    structured: payload,
    outputTarget: target,
    baseWarnings,
    sectionBytes: rendered.sectionBytes,
  })
  assert.equal(res.outcome, 'written')
  assert.deepEqual(res.warnings, [
    'BASE_CUSTOM_WARNING',
    ...anchorCheck.blocking,
    ...anchorCheck.warnings,
    expectedTier,
  ])

  // When tierWarning is already present in baseWarnings, it is deduplicated in place
  const targetDup = makeOutputTarget(ws, 'scratch/spec/anchors-dup-tier.md')
  const resDup = settleDesignMarkdown({
    markdown: rendered.markdown,
    structured: payload,
    outputTarget: targetDup,
    baseWarnings: ['BASE_CUSTOM_WARNING', expectedTier],
    sectionBytes: rendered.sectionBytes,
  })
  assert.equal(resDup.outcome, 'written')
  assert.deepEqual(resDup.warnings, [
    'BASE_CUSTOM_WARNING',
    expectedTier,
    ...anchorCheck.blocking,
    ...anchorCheck.warnings,
  ])
})

test('settleDesignMarkdown reports write_failed for redacted marker, escaped path, directory target, and unwritable parent', t => {
  const ws = makeTempWorkspace(t)

  // 1. Known [REDACTED:<Rule>] marker blocked by write guard
  const redactedTarget = makeOutputTarget(ws, 'scratch/spec/redacted.md')
  const rRedacted = settleDesignMarkdown({
    markdown: '版本: v1｜冻结时间: 2027-01-02T12:00:00.000Z\n\nsecret [REDACTED:Stripe Key]\n',
    outputTarget: redactedTarget,
  })
  assert.equal(rRedacted.outcome, 'write_failed')
  assert.equal(rRedacted.ownsOutputPath, false)
  assert.equal(rRedacted.writeRes.code, 'DESIGN_WRITE_GUARD_BLOCKED')

  // 2. Escaped/mismatched targetReal rejected
  const outsideDir = makeTempWorkspace(t, 'easydev-design-outside-')
  const rEscape = settleDesignMarkdown({
    markdown: '版本: v1｜冻结时间: 2027-01-02T12:00:00.000Z\n\nok\n',
    outputTarget: {
      workspaceReal: ws,
      targetReal: join(outsideDir, 'escape.md'),
      outputPath: '../escape.md',
    },
  })
  assert.equal(rEscape.outcome, 'write_failed')
  assert.equal(rEscape.ownsOutputPath, false)
  assert.equal(rEscape.writeRes.code, 'INVALID_ARGS')

  // 3. Target is an existing directory
  const dirPath = join(ws, 'scratch/spec/as-dir.md')
  mkdirSync(dirPath, { recursive: true })
  const rDir = settleDesignMarkdown({
    markdown: '版本: v1｜冻结时间: 2027-01-02T12:00:00.000Z\n\nok\n',
    outputTarget: {
      workspaceReal: ws,
      targetReal: dirPath,
      outputPath: 'scratch/spec/as-dir.md',
    },
  })
  assert.equal(rDir.outcome, 'write_failed')
  assert.equal(rDir.ownsOutputPath, false)
  assert.equal(rDir.writeRes.code, 'EEXIST')

  // 4. Parent directory read-only (best-effort; skip assertion only if running as root)
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roDir = join(ws, 'scratch/ro')
    mkdirSync(roDir, { recursive: true })
    chmodSync(roDir, 0o555)
    try {
      const rRo = settleDesignMarkdown({
        markdown: '版本: v1｜冻结时间: 2027-01-02T12:00:00.000Z\n\nok\n',
        outputTarget: {
          workspaceReal: ws,
          targetReal: join(roDir, 'out.md'),
          outputPath: 'scratch/ro/out.md',
        },
      })
      assert.equal(rRo.outcome, 'write_failed')
      assert.equal(rRo.ownsOutputPath, false)
      assert.equal(rRo.writeRes.code, 'WRITE_FAILED')
    } finally {
      chmodSync(roDir, 0o755)
    }
  }
})

test('DSH and agy channels produce consistent disk output, outcome, and deduplicated warnings for normal & oversized Markdown', async t => {
  const ws = makeTempWorkspace(t)
  writeFileSync(join(ws, 'present.js'), 'export const present = 1\n', 'utf8')

  const cases = [
    {
      name: 'normal-with-anchors-and-remind',
      payload: makeDesignPayload({
        design: 'y'.repeat(DESIGN_REMIND_CAP_BYTES + 256),
        changeManifest: [
          { path: 'absent-file.js', action: 'modify', symbols: 'missingSym', responsibility: 'Absent file' },
          { path: 'present.js', action: 'create', symbols: 'present', responsibility: 'Already exists' },
        ],
      }),
      expectedOutcome: 'written',
      expectedOversized: false,
    },
    {
      name: 'oversized-with-anchors',
      payload: makeDesignPayload({
        design: 'z'.repeat(DESIGN_HARD_CAP_BYTES + 512),
        changeManifest: [
          { path: 'absent-over.js', action: 'modify', symbols: 'missingSym', responsibility: 'Absent file' },
        ],
      }),
      expectedOutcome: 'oversized_draft',
      expectedOversized: true,
    },
  ]

  for (const tc of cases) {
    const rendered = renderDesignMarkdown(tc.payload, { version: 1, frozenAt: FIXED_ISO })
    const markdown = rendered.markdown
    const anchorCheck = verifyDesignManifestAnchors(ws, { markdown, structured: tc.payload })
    const tierWarning = designSizeTierWarning(Buffer.byteLength(markdown, 'utf8'), rendered.sectionBytes)
    assert.ok(tierWarning)

    // DSH channel
    const dshResolvers = new Map()
    const subagents = {
      listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
      startActivation: async opts => ({
        childId: opts.childId,
        result: new Promise(resolve => { dshResolvers.set(opts.childId, resolve) }),
        dispose: async () => {},
      }),
    }
    const dshHarness = makeDelegationHarness({ config: makeDshDesignConfig(), subagents })
    const dshParent = { id: `p-dsh-${tc.name}`, session: { id: `p-dsh-${tc.name}`, header: { cwd: ws }, events: [] } }
    const dshPath = `scratch/parity/dsh-${tc.name}.md`
    const dshDisp = await dshHarness.delegation.dispatchRole(dshParent, 'design', { prompt: 'design', outputPath: dshPath })
    assert.equal(dshDisp.isError, false)
    dshResolvers.get(dshDisp.value.childId)({ stopReason: 'completed', output: [{ type: 'text', text: markdown }] })
    const dshRec = await waitForRecord(dshHarness.store, dshDisp.value.childId, r => r?.status === 'completed')
    assert.equal(dshRec.ownsOutputPath, true)
    const dshNotice = dshHarness.delegation.drainDesignOutputNoticeText(dshParent.id)

    // agy channel (fixed clock matches FIXED_ISO so rendered markdown is byte-identical)
    const { agyClientFactory, clients } = makeAgyClientFactory()
    const agyHarness = makeDelegationHarness({ config: makeAgyDesignConfig(), agyClientFactory })
    t.after(() => agyHarness.delegation.abortAgyRuns())
    const agyParent = { id: `p-agy-${tc.name}`, session: { id: `p-agy-${tc.name}`, header: { cwd: ws } } }
    const agyPath = `scratch/parity/agy-${tc.name}.md`
    const agyDisp = await agyHarness.delegation.dispatchRole(agyParent, 'design', { prompt: 'design', outputPath: agyPath })
    assert.equal(agyDisp.isError, false)
    clients[0].finish(JSON.stringify(tc.payload))
    const agyWait = await agyHarness.delegation.handleAgyWait(agyParent, { runId: agyDisp.value.runId })

    // Disk parity
    const dshDisk = readFileSync(join(ws, dshPath), 'utf8')
    const agyDisk = readFileSync(join(ws, agyPath), 'utf8')
    assert.equal(dshDisk, agyDisk, `${tc.name}: DSH and agy disk contents must match`)

    // Outcome parity
    assert.equal(agyWait.value.designOutputOutcome, tc.expectedOutcome)
    if (tc.expectedOversized) {
      assert.equal(agyWait.value.designOutputOversized, true)
      assert.equal(agyWait.value.nextRequiredStep, undefined)
      assert.equal(agyWait.value.structured.error, 'DESIGN_OUTPUT_OVERSIZED')
      assert.equal(dshDisk.split('\n')[0], OVERSIZED_DESIGN_DRAFT_HEADING)
      assert.match(dshNotice, /DESIGN_OUTPUT_OVERSIZED/u)
      assert.ok(dshNotice.includes(`rawBytes`) || dshNotice.includes(String(Buffer.byteLength(markdown, 'utf8'))))
    } else {
      assert.equal(agyWait.value.outputPath, agyPath)
      assert.equal(agyWait.value.structured.value.outputPath, agyPath)
      assert.match(dshNotice, /已自动写入/u)
    }

    // Deduplicated anchor + tier warning parity (each warning appears exactly once in agy & DSH notice)
    const expectedSharedWarnings = [...anchorCheck.blocking, ...anchorCheck.warnings, tierWarning]
    for (const w of expectedSharedWarnings) {
      assert.equal(agyWait.value.warnings.filter(x => x === w).length, 1, `${tc.name}: agy warning dedup failed for ${w}`)
      assert.equal(dshNotice.split(w).length - 1, 1, `${tc.name}: DSH notice dedup failed for ${w}`)
    }
    // Check DSH's own inspection did not duplicate the tier warning
    const dshInspected = inspectDesignMarkdown(markdown)
    assert.equal(dshInspected.warnings.filter(w => w === tierWarning).length, 1)
  }
})

test('channel mappings preserve DSH empty/missing-version-header and agy write-failure/truncated semantics', async t => {
  const ws = makeTempWorkspace(t)

  // 1. DSH empty output
  const dshResolvers = new Map()
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(resolve => { dshResolvers.set(opts.childId, resolve) }),
      dispose: async () => {},
    }),
  }
  const dshHarness = makeDelegationHarness({ config: makeDshDesignConfig(), subagents })
  const dshParent = { id: 'p-dsh-edge', session: { id: 'p-dsh-edge', header: { cwd: ws }, events: [] } }
  const emptyDisp = await dshHarness.delegation.dispatchRole(dshParent, 'design', { prompt: 'empty', outputPath: 'scratch/edge/empty.md' })
  dshResolvers.get(emptyDisp.value.childId)({ stopReason: 'completed', output: [{ type: 'text', text: '   ' }] })
  const emptyRec = await waitForRecord(dshHarness.store, emptyDisp.value.childId, r => r?.status === 'completed')
  assert.notEqual(emptyRec.ownsOutputPath, true)
  const emptyNotice = dshHarness.delegation.drainDesignOutputNoticeText(dshParent.id)
  assert.match(emptyNotice, /DESIGN_OUTPUT_EMPTY/u)

  // 1b. DSH continuation without version header rejects overwrite and preserves ownsOutputPath
  const contPath = 'scratch/edge/cont.md'
  const contV1 = `版本: v1｜冻结时间: ${FIXED_ISO}\n\n## 冻结施工规格\n\n### 验收标准\n- ok\n`
  const contDisp = await dshHarness.delegation.dispatchRole(dshParent, 'design', { prompt: 'v1', outputPath: contPath })
  assert.equal(contDisp.isError, false)
  dshResolvers.get(contDisp.value.childId)({ stopReason: 'completed', output: [{ type: 'text', text: contV1 }] })
  const contRec1 = await waitForRecord(dshHarness.store, contDisp.value.childId, r => r?.status === 'completed')
  assert.equal(contRec1.ownsOutputPath, true)
  dshHarness.delegation.drainDesignOutputNoticeText(dshParent.id)

  await dshHarness.delegation.onSubagentStart({ id: contDisp.value.childId })
  await dshHarness.delegation.onSubagentEnd({
    id: contDisp.value.childId,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Reply missing version header.' }],
  })
  const contRec2 = await waitForRecord(dshHarness.store, contDisp.value.childId, r => r?.turnSeq === 2 && r?.status === 'completed')
  assert.equal(contRec2.ownsOutputPath, true)
  const contNotice = dshHarness.delegation.drainDesignOutputNoticeText(dshParent.id)
  assert.match(contNotice, /MISSING_VERSION_HEADER/u)
  assert.equal(readFileSync(join(ws, contPath), 'utf8'), contV1)

  // 2. agy normal write failure excludes baseWarnings and keeps only DESIGN_OUTPUT_WRITE_FAILED
  const { agyClientFactory, clients } = makeAgyClientFactory()
  const agyHarness = makeDelegationHarness({ config: makeAgyDesignConfig(), agyClientFactory })
  t.after(() => agyHarness.delegation.abortAgyRuns())
  const agyParent = { id: 'p-agy-edge', session: { id: 'p-agy-edge', header: { cwd: ws } } }

  const failNormalPath = 'scratch/edge/normal-fail.md'
  const dFailNorm = await agyHarness.delegation.dispatchRole(agyParent, 'design', { prompt: 'fail norm', outputPath: failNormalPath })
  assert.equal(dFailNorm.isError, false)
  // Create file between dispatch and settle to trigger EEXIST write failure
  mkdirSync(join(ws, 'scratch/edge'), { recursive: true })
  writeFileSync(join(ws, failNormalPath), 'pre-existing different content\n', 'utf8')
  const failNormalPayload = makeDesignPayload({
    design: 'w'.repeat(DESIGN_REMIND_CAP_BYTES + 128),
    changeManifest: [{ path: 'no-such-file.js', action: 'modify', symbols: 'x', responsibility: 'Missing' }],
  })
  clients[0].finish(JSON.stringify(failNormalPayload))
  const wFailNorm = await agyHarness.delegation.handleAgyWait(agyParent, { runId: dFailNorm.value.runId })
  assert.equal(wFailNorm.value.designOutputOutcome, 'write_failed')
  assert.equal(wFailNorm.value.warnings.length, 1)
  assert.match(wFailNorm.value.warnings[0], /^DESIGN_OUTPUT_WRITE_FAILED \(EEXIST\):/u)

  // 3. agy oversized write failure sets suppressNextRequiredStep and keeps warnings + DESIGN_OUTPUT_WRITE_FAILED
  const failOverPath = 'scratch/edge/over-fail.md'
  const dFailOver = await agyHarness.delegation.dispatchRole(agyParent, 'design', { prompt: 'fail over', outputPath: failOverPath })
  assert.equal(dFailOver.isError, false)
  writeFileSync(join(ws, failOverPath), 'pre-existing oversized blocker\n', 'utf8')
  clients[1].finish(JSON.stringify(makeDesignPayload({ design: 'o'.repeat(DESIGN_HARD_CAP_BYTES + 256) })))
  const wFailOver = await agyHarness.delegation.handleAgyWait(agyParent, { runId: dFailOver.value.runId })
  assert.equal(wFailOver.value.designOutputOutcome, 'write_failed')
  assert.equal(wFailOver.value.nextRequiredStep, undefined)
  assert.ok(wFailOver.value.warnings.some(w => w.includes('DESIGN_OUTPUT_OVERSIZED')))
  assert.ok(wFailOver.value.warnings.some(w => /^DESIGN_OUTPUT_WRITE_FAILED \(EEXIST\):/u.test(w)))

  // 4. agy JSON failure branch still salvages truncated draft
  const truncPath = 'scratch/edge/truncated.md'
  const dTrunc = await agyHarness.delegation.dispatchRole(agyParent, 'design', { prompt: 'trunc', outputPath: truncPath })
  assert.equal(dTrunc.isError, false)
  clients[2].finish('{not valid json')
  const wTrunc = await agyHarness.delegation.handleAgyWait(agyParent, { runId: dTrunc.value.runId })
  assert.equal(wTrunc.value.designOutputOutcome, 'truncated_salvaged')
  assert.equal(readFileSync(join(ws, truncPath), 'utf8').split('\n')[0], TRUNCATED_DESIGN_DRAFT_HEADING)
})

test('R4: inspectDesignMarkdown and settleDesignMarkdown normalize CRLF to LF across bytes, tiers, and disk output', t => {
  const ws = makeTempWorkspace(t)
  const caps = [
    { name: '12KiB-remind', cap: DESIGN_REMIND_CAP_BYTES },
    { name: '16KiB-soft', cap: DESIGN_SOFT_CAP_FULL_BYTES },
    { name: '24KiB-hard', cap: DESIGN_HARD_CAP_BYTES },
  ]

  for (const { name, cap } of caps) {
    const prefix = [
      `版本: v1｜冻结时间: ${FIXED_ISO}`,
      '',
      '# CRLF Parity',
      '',
      '## 冻结施工规格',
      '',
      '### 验收标准（acceptance）',
      '- Byte parity holds across LF and CRLF',
      '',
      '### 详细契约与设计',
      'line-a\rline-b',
      '',
    ].join('\n')
    const padBytes = cap - Buffer.byteLength(prefix, 'utf8')
    assert.ok(padBytes > 0, `${name}: prefix must fit below cap`)
    // Exact `cap` bytes in LF; CRLF adds 12+ bytes of `\r` which would push past `cap` without normalization.
    const lf = prefix + 'p'.repeat(padBytes)
    assert.equal(Buffer.byteLength(lf, 'utf8'), cap)
    const crlf = lf.replace(/\n/gu, '\r\n')
    assert.ok(Buffer.byteLength(crlf, 'utf8') > cap)

    const lfInspect = inspectDesignMarkdown(lf)
    const crlfInspect = inspectDesignMarkdown(crlf)
    assert.equal(crlfInspect.bytes, lfInspect.bytes, `${name}: inspect bytes must match LF`)
    assert.equal(crlfInspect.bytes, crlfInspect.sectionBytes.totalBytes, `${name}: inspect bytes === sectionBytes.totalBytes`)
    assert.equal(crlfInspect.oversized, lfInspect.oversized, `${name}: inspect oversized must match LF`)
    assert.deepEqual(crlfInspect.warnings, lfInspect.warnings, `${name}: inspect warnings must match LF`)
    assert.equal(crlfInspect.hasVersionHeader, true)

    const lfTarget = makeOutputTarget(ws, `scratch/r4/${name}-lf.md`)
    const crlfTarget = makeOutputTarget(ws, `scratch/r4/${name}-crlf.md`)
    const lfSettle = settleDesignMarkdown({ markdown: lf, outputTarget: lfTarget })
    const crlfSettle = settleDesignMarkdown({ markdown: crlf, outputTarget: crlfTarget })
    assert.equal(crlfSettle.bytes, lfSettle.bytes, `${name}: settle bytes must match LF`)
    assert.equal(crlfSettle.bytes, crlfSettle.sectionBytes.totalBytes, `${name}: settle bytes === sectionBytes.totalBytes`)
    assert.equal(crlfSettle.oversized, lfSettle.oversized, `${name}: settle oversized must match LF`)
    assert.equal(crlfSettle.outcome, lfSettle.outcome, `${name}: settle outcome must match LF`)
    assert.deepEqual(crlfSettle.warnings, lfSettle.warnings, `${name}: settle warnings must match LF`)

    const lfDisk = readFileSync(lfTarget.targetReal, 'utf8')
    const crlfDisk = readFileSync(crlfTarget.targetReal, 'utf8')
    assert.equal(crlfDisk.includes('\r\n'), false, `${name}: written file must be LF-only`)
    assert.equal(crlfDisk.includes('line-a\rline-b'), true, `${name}: isolated CR must be preserved`)
    assert.equal(crlfDisk, lfDisk, `${name}: CRLF and LF disk output must be identical`)
    assert.equal(Buffer.byteLength(crlfDisk, 'utf8'), crlfSettle.bytes, `${name}: disk bytes === settle bytes`)
  }
})

test('CN-7: agy truncated salvage draft normalizes CRLF to LF on disk', async t => {
  const ws = makeTempWorkspace(t)
  const { agyClientFactory, clients } = makeAgyClientFactory()
  const agyHarness = makeDelegationHarness({ config: makeAgyDesignConfig(), agyClientFactory })
  t.after(() => agyHarness.delegation.abortAgyRuns())
  const agyParent = { id: 'p-agy-cn7', session: { id: 'p-agy-cn7', header: { cwd: ws } } }

  const truncPath = 'scratch/edge/truncated-crlf.md'
  const dTrunc = await agyHarness.delegation.dispatchRole(agyParent, 'design', { prompt: 'trunc crlf', outputPath: truncPath })
  assert.equal(dTrunc.isError, false)
  clients[0].finish('{\r\n  "title": "cut",\r\n  "summary": "partial\r\n')
  const wTrunc = await agyHarness.delegation.handleAgyWait(agyParent, { runId: dTrunc.value.runId })
  assert.equal(wTrunc.value.designOutputOutcome, 'truncated_salvaged')

  const written = readFileSync(join(ws, truncPath), 'utf8')
  assert.equal(written.split('\n')[0], TRUNCATED_DESIGN_DRAFT_HEADING)
  assert.equal(written.includes('\r\n'), false)
  assert.ok(written.includes('"title": "cut"'))
})
