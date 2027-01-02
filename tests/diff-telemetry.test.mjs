import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply as applyGuard, classifyBashCommand, hasGitDiffCommand } from '../plugin/guard.js'
import { createAuditLog } from '../plugin/lib/audit-log.js'
import { dshRoleRulesHeader } from '../plugin/lib/role-prompt.js'

test('classifyBashCommand strips leading cd && hops while preserving isSimpleCommand and version', () => {
  assert.deepEqual(classifyBashCommand('cd /Users/demo/repo && git status --short'), {
    commandClass: 'git',
    isSimpleCommand: false,
    classifierVersion: 'v1_simple',
  })
  assert.deepEqual(classifyBashCommand('cd "/tmp/my repo" && rg foo src'), {
    commandClass: 'probe',
    isSimpleCommand: false,
    classifierVersion: 'v1_simple',
  })
  assert.deepEqual(classifyBashCommand("cd '/tmp/a' && cd sub && FOO=1 sed -n 1,20p file.js"), {
    commandClass: 'doc_read',
    isSimpleCommand: false,
    classifierVersion: 'v1_simple',
  })
  assert.deepEqual(classifyBashCommand('cd /repo && npm test'), {
    commandClass: 'test',
    isSimpleCommand: false,
    classifierVersion: 'v1_simple',
  })
})

test('hasGitDiffCommand detects git diff/show anywhere as a command without false positives on strings', () => {
  assert.equal(hasGitDiffCommand('git diff'), true)
  assert.equal(hasGitDiffCommand('git show HEAD --stat'), true)
  assert.equal(hasGitDiffCommand('cd /repo && git -C /other --no-pager diff -- plugin/guard.js'), true)
  assert.equal(hasGitDiffCommand('cd /repo && cat a.js; FOO=1 git -c color.ui=false show HEAD'), true)
  assert.equal(hasGitDiffCommand('(git diff HEAD~1) | head -40'), true)

  assert.equal(hasGitDiffCommand('git status --short'), false)
  assert.equal(hasGitDiffCommand('grep -n "git diff" README.md'), false)
  assert.equal(hasGitDiffCommand('echo "git show HEAD"'), false)
  assert.equal(hasGitDiffCommand(''), false)
  assert.equal(hasGitDiffCommand(null), false)
})

test('guard + audit-log records hasGitDiff and cd-stripped commandClass on tool_io events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'easydev-diff-telemetry-'))
  try {
    const auditLog = createAuditLog({ filePath: join(dir, 'audit-events.jsonl') })
    const handlers = new Map()
    const ctx = {
      get: name => (name === 'easydevAuditLog' ? auditLog : undefined),
      on: (event, fn) => {
        const list = handlers.get(event) ?? []
        list.push(fn)
        handlers.set(event, list)
        return () => {}
      },
      logger: () => ({ warn() {}, info() {}, error() {} }),
    }
    applyGuard(ctx, { enableChecker: false })
    const executeHandlers = handlers.get('tools/execute') ?? []
    assert.equal(executeHandlers.length, 1)
    const runExecute = executeHandlers[0]

    const bigDiff = 'd'.repeat(9000)
    await runExecute(
      {
        name: 'bash',
        arguments: { command: 'cd /repo && cat a.js; git diff -- plugin/guard.js' },
        agent: { session: { id: 'session-test-1' } },
      },
      async () => ({
        isError: false,
        content: [{ type: 'text', text: bigDiff }],
        value: { exitCode: 0 },
      }),
    )

    await runExecute(
      {
        name: 'bash',
        arguments: { command: 'cd /repo && git status --short' },
        agent: { session: { id: 'session-test-1' } },
      },
      async () => ({
        isError: false,
        content: [{ type: 'text', text: 'M plugin/guard.js' }],
        value: { exitCode: 0 },
      }),
    )

    const events = auditLog.recent({ kind: 'tool_io', sessionId: 'session-test-1' })
    assert.equal(events.length, 2)
    assert.equal(events[0].commandClass, 'doc_read')
    assert.equal(events[0].hasGitDiff, true)
    assert.equal(events[0].largeOutput, true)
    assert.ok(events[0].modelChars > 8192)

    assert.equal(events[1].commandClass, 'git')
    assert.equal('hasGitDiff' in events[1], false)
    assert.equal('largeOutput' in events[1], false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DSH review role header prioritizes injected diff snapshot over easydev_git_read', () => {
  const header = dshRoleRulesHeader('review')
  assert.match(header, /先读 Host 注入的 diff 快照或落盘 patch/u)
  assert.match(header, /`easydev_git_read` 仅用于历史、blame 与快照缺失部分/u)
  assert.match(header, /patch 已含内容不整读源文件/u)
})
