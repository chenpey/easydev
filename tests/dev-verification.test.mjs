import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply as applyConfig, DEFAULT_CONFIG } from '../plugin/config.js'
import { createEasyDevService } from '../plugin/easydev-service.js'
import { createRoleDelegation } from '../plugin/role-delegation.js'
import { createDshSubagentProvider } from '../plugin/lib/dsh-subagent-provider.js'
import { createStateStore } from '../plugin/state-store.js'
import { createAgyProvider } from '../plugin/lib/agy/provider.js'
import { makeJsonToolResult, makeToolError, resolveWorkspaceCwd, roleModelOf } from '../plugin/lib/delegation-boundary.js'
import { createUnifiedControlContentMiddleware, createUnifiedControlMiddleware } from '../plugin/lib/unified-control.js'

const EXPECTED_WARNING_BODY = 'dev 分片完成改动但未检测到命令验证（或收尾呈未完成测试状态），已阻断自动标 done，请由主代理补跑验证后再关闭任务。'
const EXPECTED_AGY_WARNING = `AGY_VERIFICATION_MISSING: ${EXPECTED_WARNING_BODY}`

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

function makeHarness({ storage = createMemoryStorage(), subagents = null, now = () => 1_000_000, config = DEFAULT_CONFIG, agyClientFactory } = {}) {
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

const makeAgent = (id, cwd) => ({ id, session: { id, header: { cwd }, events: [] } })

function makeChildAgent(childId, cwd) {
  const executeHooks = []
  const agent = {
    id: childId,
    session: {
      id: childId,
      header: { cwd },
      events: [{ type: 'subagent/descriptor', descriptor: { childId } }],
    },
    ctx: {
      tools: { restrict() {}, getAll: () => [] },
      on(ev, fn) {
        if (ev === 'tools/execute') {
          executeHooks.push(fn)
          return () => {}
        }
        return () => {}
      },
      effect() {},
    },
  }
  return {
    agent,
    executeHooks,
    async runTool(name, args = {}) {
      let result = { kind: 'allow' }
      for (const hook of executeHooks) {
        result = await hook({ name, arguments: args }, async () => result)
      }
      return result
    },
  }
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

function makeFakeAgyClient() {
  let resolvePrompt
  const promptPromise = new Promise(r => { resolvePrompt = r })
  const state = {
    sessionId: `acp-${Math.random().toString(36).slice(2)}`,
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
  return {
    state,
    canceled: false,
    finish(text = 'ok', stopReason = 'end_turn') {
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
}

test('detectDevVerificationMissing pure helper matches agy regexes and 300-char tail window', async () => {
  const { detectDevVerificationMissing } = await import('../plugin/lib/dev-verification.js')

  assert.deepEqual(
    detectDevVerificationMissing({ wroteFiles: true, ranCommand: false, text: '改动已完成' }),
    { missing: true, warning: EXPECTED_WARNING_BODY },
  )
  assert.deepEqual(
    detectDevVerificationMissing({ wroteFiles: true, ranCommand: true, text: '改动已完成，正在运行 17 个目标测试文件' }),
    { missing: true, warning: EXPECTED_WARNING_BODY },
  )
  assert.deepEqual(
    detectDevVerificationMissing({ wroteFiles: true, ranCommand: true, text: '修复了正在运行时的超时问题，全部 17 个目标测试文件已通过' }),
    { missing: false, warning: null },
  )
  assert.deepEqual(
    detectDevVerificationMissing({ wroteFiles: false, ranCommand: false, text: '已分析完成' }),
    { missing: false, warning: null },
  )
  const paddedTail = `正在运行测试 ${'已完成。'.repeat(100)}`
  assert.deepEqual(
    detectDevVerificationMissing({ wroteFiles: true, ranCommand: true, text: paddedTail }),
    { missing: false, warning: null },
  )
})

test('DSH dev unverified edits & incomplete claim set verificationMissing, block auto-complete, and recover on follow-up run', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-dsh-verify-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))

  const resolvers = new Map()
  const subagents = {
    listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(resolve => { resolvers.set(opts.childId, resolve) }),
      dispose: async () => {},
    }),
  }
  const { delegation, store } = makeHarness({ subagents })
  const lead = makeAgent('sess-dsh-verify', ws)

  await delegation.handleTodo(lead, {
    op: 'init',
    items: [
      { title: '写代码未跑命令' },
      { title: '跑过命令但收尾称测试运行中' },
      { title: '正常跑完测试' },
      { title: '失败分片不标 verificationMissing' },
    ],
  })

  // t1: write without bash
  const d1 = await delegation.dispatchRole(lead, 'dev', { prompt: 'edit 1', name: 'dev-no-cmd', todoId: 't1' })
  assert.equal(d1.isError, false)
  const c1 = d1.value.childId
  const child1 = makeChildAgent(c1, ws)
  assert.equal((await delegation.onAgentCreated({ agent: child1.agent })).action, 'restricted')
  await child1.runTool('write', { file_path: 'src/secret-internal.js' })
  resolvers.get(c1)({ stopReason: 'completed', output: [{ type: 'text', text: '改动已完成 RAW_SECRET_OUTPUT_1' }] })
  const rec1 = await waitForRecord(store, c1, r => r?.status === 'completed')
  assert.equal(rec1.verificationMissing, true)

  // [easydev_verification] notice queued and contains only name/role/warning (no raw text or path)
  assert.equal(delegation.hasPendingVerificationNotices('sess-dsh-verify'), true)
  const noticeText = delegation.drainVerificationNoticeText('sess-dsh-verify')
  assert.match(noticeText, /\[easydev_verification\].*dev-no-cmd.*role=dev/u)
  assert.ok(noticeText.includes(EXPECTED_WARNING_BODY))
  assert.equal(noticeText.includes('RAW_SECRET_OUTPUT_1'), false)
  assert.equal(noticeText.includes('secret-internal.js'), false)
  assert.equal(delegation.hasPendingVerificationNotices('sess-dsh-verify'), false)

  // t2: edit + bash, incomplete tail claim
  const d2 = await delegation.dispatchRole(lead, 'dev', { prompt: 'edit 2', name: 'dev-incomplete', todoId: 't2' })
  assert.equal(d2.isError, false)
  const c2 = d2.value.childId
  const child2 = makeChildAgent(c2, ws)
  await delegation.onAgentCreated({ agent: child2.agent })
  await child2.runTool('edit', { file_path: 'src/a.js' })
  await child2.runTool('bash', { command: 'node --test' })
  resolvers.get(c2)({ stopReason: 'completed', output: [{ type: 'text', text: '改动已完成，正在运行 17 个目标测试文件' }] })
  const rec2 = await waitForRecord(store, c2, r => r?.status === 'completed')
  assert.equal(rec2.verificationMissing, true)

  // t3: write + bash, completed summary
  const d3 = await delegation.dispatchRole(lead, 'dev', { prompt: 'edit 3', name: 'dev-ok', todoId: 't3' })
  assert.equal(d3.isError, false)
  const c3 = d3.value.childId
  const child3 = makeChildAgent(c3, ws)
  await delegation.onAgentCreated({ agent: child3.agent })
  await child3.runTool('write', { file_path: 'src/b.js' })
  await child3.runTool('bash', { command: 'node --test' })
  resolvers.get(c3)({ stopReason: 'completed', output: [{ type: 'text', text: '修复了正在运行时的超时问题，全部 17 个目标测试文件已通过' }] })
  const rec3 = await waitForRecord(store, c3, r => r?.status === 'completed')
  assert.equal(rec3.verificationMissing, undefined)

  // t4: failed dev run with write without bash must NOT set verificationMissing
  const d4 = await delegation.dispatchRole(lead, 'dev', { prompt: 'edit 4', name: 'dev-fail', todoId: 't4' })
  assert.equal(d4.isError, false)
  const c4 = d4.value.childId
  const child4 = makeChildAgent(c4, ws)
  await delegation.onAgentCreated({ agent: child4.agent })
  await child4.runTool('write', { file_path: 'src/c.js' })
  resolvers.get(c4)({ stopReason: 'error', diagnostic: 'Subagent failure (code: SERVER; HTTP status: 500)' })
  const rec4 = await waitForRecord(store, c4, r => r?.status === 'failed')
  assert.equal(rec4.verificationMissing, undefined)

  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(await delegation.autoCompleteSettledTodos('sess-dsh-verify'), [])
  const snapBefore = await delegation.getTodoSnapshot('sess-dsh-verify')
  assert.equal(snapBefore.items[0].status, 'in_progress')
  assert.equal(snapBefore.items[0].runs[0].verificationMissing, true)
  assert.equal(snapBefore.items[1].status, 'in_progress')
  assert.equal(snapBefore.items[1].runs[0].verificationMissing, true)
  assert.equal(snapBefore.items[2].status, 'done')
  assert.equal(snapBefore.items[2].runs[0].verificationMissing, undefined)
  assert.equal(snapBefore.items[3].status, 'in_progress')
  assert.equal(snapBefore.items[3].runs[0].verificationMissing, undefined)

  // state-store: failed status must preserve existing verificationMissing
  await store.updateSubagentStatus(c1, 'failed')
  assert.equal((await store.getSubagent(c1)).verificationMissing, true)

  // Follow-up continuation on c1 runs bash and completes -> clears verificationMissing & allows auto-done
  await delegation.onSubagentStart({ id: c1 })
  assert.equal((await store.getSubagent(c1)).verificationMissing, undefined)
  const resumed1 = makeChildAgent(c1, ws)
  await delegation.onAgentCreated({ agent: resumed1.agent })
  await resumed1.runTool('bash', { command: 'node --test' })
  await delegation.onSubagentEnd({
    id: c1,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: '补跑验证全部通过' }],
  })
  const rec1After = await store.getSubagent(c1)
  assert.equal(rec1After.status, 'completed')
  assert.equal(rec1After.verificationMissing, undefined)
  await delegation.autoCompleteSettledTodos('sess-dsh-verify')
  const snapAfter = await delegation.getTodoSnapshot('sess-dsh-verify')
  assert.equal(snapAfter.items[0].status, 'done')
  assert.equal(snapAfter.items[0].runs[0].verificationMissing, undefined)
})

test('DSH onSubagentEnd already-terminal completed branch attaches verificationMissing, failed branch does not', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-dsh-terminal-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))

  const services = new Map()
  const ctx = {
    get(key) { return services.get(key) },
    provide(key, val) { services.set(key, val) },
    on() {},
    effect() {},
    logger: { warn() {}, debug() {} },
  }
  const storage = createMemoryStorage()
  services.set('storage', storage)
  services.set('subagents', {
    listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    startActivation: async opts => ({
      childId: opts.childId,
      result: new Promise(() => {}),
      dispose: async () => {},
    }),
  })
  applyConfig(ctx, DEFAULT_CONFIG)
  const store = createStateStore(ctx, { now: () => 1_000_000, activeHandles: new Map() })
  services.set('easydevStateStore', store)
  const svc = createEasyDevService(ctx)
  services.set('easydevService', svc)
  const dsh = createDshSubagentProvider({
    ctx,
    getStore: () => store,
    getHandles: () => store.activeHandles,
    getEasyDevService: () => svc,
    presetId: 'easydev',
    now: () => 1_000_000,
  })
  const lead = makeAgent('sess-terminal', ws)

  // Completed already-terminal branch
  const d1 = await dsh.dispatch(lead, 'dev', { provider: 'deepseek-official', model: 'deepseek-flash' }, { prompt: 'p1', name: 'dev-race-ok' })
  assert.equal(d1.isError, false)
  const c1 = d1.value.childId
  const child1 = makeChildAgent(c1, ws)
  await dsh.onAgentCreated({ agent: child1.agent })
  await child1.runTool('write', { file_path: 'src/race.js' })
  await store.updateSubagentStatus(c1, 'completed')
  await dsh.onSubagentEnd({
    id: c1,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: '改动已完成' }],
  })
  const rec1 = await store.getSubagent(c1)
  assert.equal(rec1.status, 'completed')
  assert.equal(rec1.verificationMissing, true)
  assert.equal(dsh.hasPendingVerificationNotices('sess-terminal'), true)
  assert.match(dsh.drainVerificationNoticeText('sess-terminal'), /\[easydev_verification\].*dev-race-ok/u)

  // Failed already-terminal branch must NOT attach verificationMissing
  const d2 = await dsh.dispatch(lead, 'dev', { provider: 'deepseek-official', model: 'deepseek-flash' }, { prompt: 'p2', name: 'dev-race-fail' })
  const c2 = d2.value.childId
  const child2 = makeChildAgent(c2, ws)
  await dsh.onAgentCreated({ agent: child2.agent })
  await child2.runTool('write', { file_path: 'src/race-fail.js' })
  await store.updateSubagentStatus(c2, 'failed')
  await dsh.onSubagentEnd({
    id: c2,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: '改动已完成' }],
  })
  const rec2 = await store.getSubagent(c2)
  assert.equal(rec2.status, 'failed')
  assert.equal(rec2.verificationMissing, undefined)
  assert.equal(dsh.hasPendingVerificationNotices('sess-terminal'), false)
})

test('wait_agent delivers [easydev_verification] in content and rich payload paths while preserving key order', async () => {
  const makeStubDelegation = () => {
    const drained = { rec: false, ws: false, ver: false, design: false }
    return {
      hasPendingDshEmptyReplyNotices: () => !drained.rec,
      drainDshEmptyReplyNoticeText: async () => { drained.rec = true; return '[easydev_recovery] rec' },
      hasPendingWriteSetNotices: () => !drained.ws,
      drainWriteSetNoticeText: async () => { drained.ws = true; return '[easydev_writeset] ws' },
      hasPendingVerificationNotices: () => !drained.ver,
      drainVerificationNoticeText: async () => { drained.ver = true; return '[easydev_verification] ver' },
      hasPendingDesignOutputNotices: () => !drained.design,
      drainDesignOutputNoticeText: async () => { drained.design = true; return '[easydev_design_output] design' },
      getTodoSyncReminder: async () => '[easydev_todo] reminder',
      autoCompleteSettledTodos: async () => [],
      hasAgyPendingOrActive: () => false,
      activeDshSummaries: () => [],
      activeAgySummaries: () => [],
      collectSettledAgyRuns: () => [],
      getAuditLog: () => null,
      checkMissedParallelReady: async () => null,
      consumeDshSettlement: () => false,
      countActiveDsh: async () => 1,
      waitDshSettlementSignal: async () => ({ settled: true, timedOut: false, aborted: false }),
      recordDshSettlementDelivery: () => {},
    }
  }

  // 1. Content path (payload === undefined)
  const stub1 = makeStubDelegation()
  const execMw1 = createUnifiedControlMiddleware({ delegation: stub1 })
  const contentMw1 = createUnifiedControlContentMiddleware({ delegation: stub1 })
  const exec = { name: 'wait_agent', arguments: {}, agent: { session: { id: 'p1' } } }
  const r1 = await execMw1(exec, async () => ({ isError: false, value: { timedOut: false }, content: [{ type: 'text', text: 'base' }] }))
  const d1 = await contentMw1(exec, r1, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'base' }] }))
  const texts = d1.content.map(c => c.text)
  assert.deepEqual(texts, [
    'base',
    '[easydev_recovery] rec',
    '[easydev_writeset] ws',
    '[easydev_verification] ver',
    '[easydev_design_output] design',
    '[easydev_todo] reminder',
  ])
  const r1b = await execMw1(exec, async () => ({ isError: false, value: { timedOut: false }, content: [{ type: 'text', text: 'base2' }] }))
  const d1b = await contentMw1(exec, r1b, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'base2' }] }))
  assert.equal(d1b.content.some(c => c.text.includes('[easydev_verification]')), false)

  // 2. Rich payload path (payload !== undefined, via mixed/agy wait)
  const stub2 = {
    ...makeStubDelegation(),
    hasAgyPendingOrActive: () => true,
    countActiveDsh: async () => 0,
    collectSettledAgyRuns: () => ({
      results: [{
        runId: 'agy-1',
        status: 'completed',
        role: 'dev',
        blockedQuestions: [{ question: 'q?' }],
      }],
      remaining: 0,
    }),
  }
  const execMw2 = createUnifiedControlMiddleware({ delegation: stub2 })
  const contentMw2 = createUnifiedControlContentMiddleware({ delegation: stub2 })
  const exec2 = { name: 'wait_agent', arguments: {}, agent: { session: { id: 'p2' } } }
  const r2 = await execMw2(exec2, async () => ({ isError: false, value: { timedOut: false }, content: [] }))
  const d2 = await contentMw2(exec2, r2, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
  const payload = JSON.parse(d2.content[0].text)
  const keys = Object.keys(payload)
  assert.equal(payload.dshVerificationNotice, '[easydev_verification] ver')
  assert.ok(keys.indexOf('dshWriteSetNotice') < keys.indexOf('dshVerificationNotice'))
  assert.ok(keys.indexOf('dshVerificationNotice') < keys.indexOf('dshDesignOutputNotice'))
  assert.ok(keys.indexOf('dshDesignOutputNotice') < keys.indexOf('todoReminder'))
  assert.ok(keys.indexOf('decisionNotice') < keys.indexOf('todoReminder'))

  const r2b = await execMw2(exec2, async () => ({ isError: false, value: { timedOut: false }, content: [] }))
  const d2b = await contentMw2(exec2, r2b, async () => ({ kind: 'accept', content: [{ type: 'text', text: '{}' }] }))
  const payload2 = JSON.parse(d2b.content[0].text)
  assert.equal(Object.hasOwn(payload2, 'dshVerificationNotice'), false)
})

test('agy dev verification runs through onAgyBeforeSettle and provider.js consumes hookPatch.verificationMissing', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-agy-verify-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))

  // 1. provider.js must delegate dev verification via hookPatch instead of inline regexes
  const providerSrc = readFileSync(fileURLToPath(new URL('../plugin/lib/agy/provider.js', import.meta.url)), 'utf8')
  assert.equal(providerSrc.includes('INCOMPLETE_DEV_VERIFICATION_RE'), false)
  assert.equal(providerSrc.includes('COMPLETED_DEV_VERIFICATION_RE'), false)

  const agyRecords = new Map()
  const agyStore = {
    async reserveAgyRun(record) { agyRecords.set(record.runId, { ...record }) },
    async updateAgyRun(runId, patch) { agyRecords.set(runId, { ...(agyRecords.get(runId) ?? {}), ...patch }) },
    async getAgyRun(runId) { return agyRecords.get(runId) },
    async listAgyRunsByParent(pid) { return [...agyRecords.values()].filter(r => r.parentSessionId === pid) },
  }
  const directClients = []
  const directProvider = createAgyProvider({
    getStore: () => agyStore,
    now: () => 1_000_000,
    resolveWorkspaceCwd,
    makeToolError,
    makeJsonToolResult,
    roleModelOf,
    sanitizeText: text => text,
    permissionPolicyFor: () => () => ({ action: 'allow', reason: 'test' }),
    onBeforeSettle: async () => ({
      verificationMissing: true,
      warnings: [EXPECTED_AGY_WARNING],
    }),
    clientFactory: () => {
      const c = makeFakeAgyClient()
      directClients.push(c)
      return c
    },
  })
  const dRun = await directProvider.dispatchAgy({
    agent: makeAgent('sess-direct', ws),
    role: 'dev',
    mode: 'dev',
    roleCfg: {},
    args: {},
    promptText: 'edit',
  })
  directClients[0].finish('改动已完成')
  const dWait = await directProvider.handleAgyWait({ parentSessionId: 'sess-direct', args: { runId: dRun.value.runId } })
  assert.equal(dWait.value.verificationMissing, true)
  assert.ok(dWait.value.warnings.includes(EXPECTED_AGY_WARNING))
  assert.equal(agyRecords.get(dRun.value.runId).verificationMissing, true)

  // 2. Full role-delegation wiring for agy dev
  const devClients = []
  const { delegation } = makeHarness({
    config: {
      ...DEFAULT_CONFIG,
      roles: { ...DEFAULT_CONFIG.roles, dev: { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 300 } },
    },
    agyClientFactory: () => {
      const c = makeFakeAgyClient()
      devClients.push(c)
      return c
    },
  })
  const lead = makeAgent('sess-agy-verify', ws)
  await delegation.handleTodo(lead, {
    op: 'init',
    items: [
      { title: 'agy 写代码未跑命令' },
      { title: 'agy 跑过命令但尾句运行中' },
      { title: 'agy 正常跑完测试' },
    ],
  })
  await delegation.dispatchRole(lead, 'dev', { prompt: 'edit 1', todoId: 't1' })
  devClients[0].state.toolKindCounts = { edit: 1 }
  devClients[0].finish('改动已完成')

  await delegation.dispatchRole(lead, 'dev', { prompt: 'edit 2', todoId: 't2' })
  devClients[1].state.toolKindCounts = { edit: 1, execute: 1 }
  devClients[1].finish('改动已完成，正在运行目标测试')

  await delegation.dispatchRole(lead, 'dev', { prompt: 'edit 3', todoId: 't3' })
  devClients[2].state.toolKindCounts = { edit: 1, execute: 1 }
  devClients[2].finish('修复完成，全部测试已通过')

  await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(await delegation.autoCompleteSettledTodos('sess-agy-verify'), [])
  const snap = await delegation.getTodoSnapshot('sess-agy-verify')
  assert.equal(snap.items[0].status, 'in_progress')
  assert.equal(snap.items[0].runs[0].verificationMissing, true)
  assert.equal(snap.items[1].status, 'in_progress')
  assert.equal(snap.items[1].runs[0].verificationMissing, true)
  assert.equal(snap.items[2].status, 'done')
  assert.equal(snap.items[2].runs[0].verificationMissing, undefined)
})

test('R1: DSH early tool calls before activeTurns exists count without double counting or leaks', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-r1-activity-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))

  const services = new Map()
  const ctx = {
    get(key) { return services.get(key) },
    provide(key, val) { services.set(key, val) },
    on() {},
    effect() {},
    logger: { warn() {}, debug() {} },
  }
  const storage = createMemoryStorage()
  const resolvers = new Map()
  const onStartHooks = new Map()
  const children = new Map()
  services.set('storage', storage)
  services.set('subagents', {
    listAuthorizedModels: async () => [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    startActivation: async opts => {
      const hook = onStartHooks.get(opts.name)
      if (hook) await hook(opts.childId)
      return {
        childId: opts.childId,
        result: new Promise(resolve => { resolvers.set(opts.childId, resolve) }),
        dispose: async () => {},
      }
    },
  })
  applyConfig(ctx, DEFAULT_CONFIG)
  const store = createStateStore(ctx, { now: () => 1_000_000, activeHandles: new Map() })
  services.set('easydevStateStore', store)
  const svc = createEasyDevService(ctx)
  services.set('easydevService', svc)
  const settledMeta = []
  const dsh = createDshSubagentProvider({
    ctx,
    getStore: () => store,
    getHandles: () => store.activeHandles,
    getEasyDevService: () => svc,
    presetId: 'easydev',
    now: () => 1_000_000,
    onTurnSettled: meta => { settledMeta.push(meta) },
  })
  const lead = makeAgent('sess-r1', ws)

  // Case A: write happens during startActivation, BEFORE activeTurns is created.
  onStartHooks.set('early-write-only', async childId => {
    const child = makeChildAgent(childId, ws)
    children.set(childId, child)
    assert.equal((await dsh.onAgentCreated({ agent: child.agent })).action, 'restricted')
    await child.runTool('write', { file_path: 'src/early.js' })
  })
  const d1 = await dsh.dispatch(lead, 'dev', { provider: 'deepseek-official', model: 'deepseek-flash' }, { prompt: 'p1', name: 'early-write-only' })
  assert.equal(d1.isError, false)
  const c1 = d1.value.childId
  assert.equal(dsh.activeSummaries('sess-r1').find(s => s.childId === c1)?.toolCallCount, 1)
  resolvers.get(c1)({ stopReason: 'completed', output: [{ type: 'text', text: '改动已完成' }] })
  const rec1 = await waitForRecord(store, c1, r => r?.status === 'completed')
  assert.equal(rec1.verificationMissing, true)
  const meta1 = settledMeta.find(m => m.childId === c1 && m.turnSeq === 1)
  assert.equal(meta1?.toolCallCount, 1)

  // Case B: early write + edit before activeTurns, then bash after activeTurns (zero double count).
  onStartHooks.set('early-then-bash', async childId => {
    const child = makeChildAgent(childId, ws)
    children.set(childId, child)
    await dsh.onAgentCreated({ agent: child.agent })
    await child.runTool('write', { file_path: 'src/a.js' })
    await child.runTool('edit', { file_path: 'src/b.js' })
  })
  const d2 = await dsh.dispatch(lead, 'dev', { provider: 'deepseek-official', model: 'deepseek-flash' }, { prompt: 'p2', name: 'early-then-bash' })
  assert.equal(d2.isError, false)
  const c2 = d2.value.childId
  await children.get(c2).runTool('bash', { command: 'node --test' })
  assert.equal(dsh.activeSummaries('sess-r1').find(s => s.childId === c2)?.toolCallCount, 3)
  resolvers.get(c2)({ stopReason: 'completed', output: [{ type: 'text', text: '测试全部通过' }] })
  const rec2 = await waitForRecord(store, c2, r => r?.status === 'completed')
  assert.equal(rec2.verificationMissing, undefined)
  const meta2 = settledMeta.find(m => m.childId === c2 && m.turnSeq === 1)
  assert.equal(meta2?.toolCallCount, 3)

  // Case C: warm continuation fires tools before onSubagentStart (without re-triggering onAgentCreated),
  // then a later cold turn with zero tools sees 0 (no leak).
  await children.get(c1).runTool('write', { file_path: 'src/warm.js' })
  await children.get(c1).runTool('bash', { command: 'node --test' })
  await dsh.onSubagentStart({ id: c1 })
  assert.equal(dsh.activeSummaries('sess-r1').find(s => s.childId === c1)?.toolCallCount, 2)
  await dsh.onSubagentEnd({ id: c1, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '补跑验证全部通过' }] })
  const rec1Warm = await store.getSubagent(c1)
  assert.equal(rec1Warm.verificationMissing, undefined)
  assert.equal(settledMeta.find(m => m.childId === c1 && m.turnSeq === 2)?.toolCallCount, 2)

  await dsh.onSubagentStart({ id: c1 })
  await dsh.onSubagentEnd({ id: c1, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '纯答复' }] })
  assert.equal(settledMeta.find(m => m.childId === c1 && m.turnSeq === 3)?.toolCallCount, 0)
  dsh.dispose()
})

test('R2: agy onBeforeSettle error isolates warning, persists terminal state, and publishes', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-r2-hook-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))

  const agyRecords = new Map()
  let failStore = false
  const agyStore = {
    async reserveAgyRun(record) { agyRecords.set(record.runId, { ...record }) },
    async updateAgyRun(runId, patch) {
      if (failStore) throw new Error('disk full')
      agyRecords.set(runId, { ...(agyRecords.get(runId) ?? {}), ...patch })
    },
    async getAgyRun(runId) { return agyRecords.get(runId) },
    async listAgyRunsByParent(pid) { return [...agyRecords.values()].filter(r => r.parentSessionId === pid) },
  }
  const clients = []
  const settledEvents = []
  let hookImpl = async () => { throw new Error('hook boom') }
  const provider = createAgyProvider({
    getStore: () => agyStore,
    now: () => 2_000_000,
    resolveWorkspaceCwd,
    makeToolError,
    makeJsonToolResult,
    roleModelOf,
    sanitizeText: text => text,
    permissionPolicyFor: () => () => ({ action: 'allow', reason: 'test' }),
    onBeforeSettle: (...args) => hookImpl(...args),
    onRunSettled: ev => { settledEvents.push(ev) },
    clientFactory: () => {
      const c = makeFakeAgyClient()
      clients.push(c)
      return c
    },
  })

  // 1. Throwing hook still persists terminal status and publishes.
  const r1 = await provider.dispatchAgy({
    agent: makeAgent('sess-r2', ws),
    role: 'dev',
    mode: 'dev',
    roleCfg: {},
    args: {},
    promptText: 'edit',
  })
  clients[0].finish('done')
  const w1 = await provider.handleAgyWait({ parentSessionId: 'sess-r2', args: { runId: r1.value.runId } })
  assert.equal(w1.value.status, 'completed')
  assert.equal(w1.value.terminal, true)
  assert.equal(agyRecords.get(r1.value.runId).status, 'completed')
  assert.equal(agyRecords.get(r1.value.runId).endedAt, 2_000_000)
  assert.deepEqual(
    w1.value.warnings.filter(w => w === '结算前置钩子失败：hook boom'),
    ['结算前置钩子失败：hook boom'],
  )
  assert.equal(settledEvents.length, 1)
  assert.equal(settledEvents[0].runId, r1.value.runId)

  // 2. Duplicate warning text is deduplicated and subsequent store error still appends its own warning.
  hookImpl = async (_handle, pending) => {
    pending.warnings.push('结算前置钩子失败：dup boom')
    throw new Error('dup boom')
  }
  failStore = true
  const r2 = await provider.dispatchAgy({
    agent: makeAgent('sess-r2', ws),
    role: 'dev',
    mode: 'dev',
    roleCfg: {},
    args: {},
    promptText: 'edit 2',
  })
  clients[1].finish('done 2')
  const w2 = await provider.handleAgyWait({ parentSessionId: 'sess-r2', args: { runId: r2.value.runId } })
  assert.equal(w2.value.status, 'completed')
  assert.equal(w2.value.warnings.filter(w => w === '结算前置钩子失败：dup boom').length, 1)
  assert.equal(w2.value.warnings.filter(w => w === '更新运行存储失败：disk full').length, 1)
  assert.equal(settledEvents.length, 2)
})

test('R3: shared todoId parallel dev blocks auto-complete until strictly sequential verified dev completes', async t => {
  const ws = mkdtempSync(join(tmpdir(), 'easydev-r3-todo-'))
  t.after(() => rmSync(ws, { recursive: true, force: true }))

  const { delegation, store } = makeHarness()
  const lead = makeAgent('sess-r3', ws)
  await delegation.handleTodo(lead, {
    op: 'init',
    items: [
      { title: '并行重叠分片' },
      { title: '边界相等时间戳' },
      { title: '异角色完成不可覆盖' },
      { title: '缺失 endedAt 不可覆盖' },
      { title: '严格顺序复验可覆盖' },
    ],
  })
  await delegation.handleTodo(lead, {
    op: 'update',
    updates: [
      { id: 't1', status: 'in_progress' },
      { id: 't2', status: 'in_progress' },
      { id: 't3', status: 'in_progress' },
      { id: 't4', status: 'in_progress' },
      { id: 't5', status: 'in_progress' },
    ],
  })

  const seedAgyRun = async rec => {
    await store.reserveAgyRun({
      parentSessionId: 'sess-r3',
      role: 'dev',
      model: 'test',
      ...rec,
    })
    if (rec.status && rec.status !== 'running') {
      await store.updateAgyRun(rec.runId, {
        status: rec.status,
        endedAt: rec.endedAt,
        ...(rec.verificationMissing === true ? { verificationMissing: true } : {}),
      })
    }
  }

  // t1: overlapping parallel dev (other.createdAt 1500 <= run.endedAt 2000)
  await seedAgyRun({ runId: 'agy-t1-a', todoId: 't1', status: 'completed', createdAt: 1000, endedAt: 2000, verificationMissing: true })
  await seedAgyRun({ runId: 'agy-t1-b', todoId: 't1', status: 'completed', createdAt: 1500, endedAt: 3000 })

  // t2: boundary equality (other.createdAt 2000 === run.endedAt 2000)
  await seedAgyRun({ runId: 'agy-t2-a', todoId: 't2', status: 'completed', createdAt: 1000, endedAt: 2000, verificationMissing: true })
  await seedAgyRun({ runId: 'agy-t2-b', todoId: 't2', status: 'completed', createdAt: 2000, endedAt: 3000 })

  // t3: strictly later run of different role cannot supersede dev verificationMissing
  await seedAgyRun({ runId: 'agy-t3-a', todoId: 't3', status: 'completed', createdAt: 1000, endedAt: 2000, verificationMissing: true })
  await seedAgyRun({ runId: 'agy-t3-b', todoId: 't3', role: 'research', status: 'completed', createdAt: 2500, endedAt: 3000 })

  // t4: missing finite endedAt on unverified run cannot be superseded
  await seedAgyRun({ runId: 'agy-t4-a', todoId: 't4', status: 'completed', createdAt: 1000, endedAt: null, verificationMissing: true })
  await seedAgyRun({ runId: 'agy-t4-b', todoId: 't4', status: 'completed', createdAt: 2500, endedAt: 3000 })

  // t5: strictly sequential verified dev (other.createdAt 2001 > run.endedAt 2000)
  await seedAgyRun({ runId: 'agy-t5-a', todoId: 't5', status: 'completed', createdAt: 1000, endedAt: 2000, verificationMissing: true })
  await seedAgyRun({ runId: 'agy-t5-b', todoId: 't5', status: 'completed', createdAt: 2001, endedAt: 3500 })

  assert.deepEqual(await delegation.autoCompleteSettledTodos('sess-r3'), ['t5'])
  const snap = await delegation.getTodoSnapshot('sess-r3')
  assert.equal(snap.items[0].status, 'in_progress')
  assert.equal(snap.items[1].status, 'in_progress')
  assert.equal(snap.items[2].status, 'in_progress')
  assert.equal(snap.items[3].status, 'in_progress')
  assert.equal(snap.items[4].status, 'done')
})
