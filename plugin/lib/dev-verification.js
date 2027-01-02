/**
 * Shared dev verification guard (`plugin/lib/dev-verification.js`).
 *
 * Pure, dependency-free helper shared by DSH and agy settlement hooks.
 */
const INCOMPLETE_DEV_VERIFICATION_RE = /(?:正在运行|正在执行|正在测试|running\s+\d*\s*(?:target\s+)?(?:test|verification)s?|in\s+progress|运行中)[^\n。！？!?]{0,80}[…\.\s]*$/iu
const COMPLETED_DEV_VERIFICATION_RE = /(?:已通过|全部通过|测试通过|验证通过|已完成|已结束|通过\s*\d+|passed|succeeded|all\s+pass|completed|finished|0\s+fail)/iu
const DEV_VERIFICATION_WARNING_BODY = 'dev 分片完成改动但未检测到命令验证（或收尾呈未完成测试状态），已阻断自动标 done，请由主代理补跑验证后再关闭任务。'

/**
 * Determine whether a completed `dev` turn lacks verification evidence.
 * Returns `{ missing: false, warning: null }` or `{ missing: true, warning }`
 * with the channel-neutral warning body (callers prepend their own prefix).
 */
export function detectDevVerificationMissing({ wroteFiles, ranCommand, text } = {}) {
  const tailText = typeof text === 'string' ? text.slice(-300).trim() : ''
  const incompleteMatch = tailText !== '' ? INCOMPLETE_DEV_VERIFICATION_RE.exec(tailText) : null
  const incompleteClaim = incompleteMatch !== null && !COMPLETED_DEV_VERIFICATION_RE.test(incompleteMatch[0])
  if ((wroteFiles && !ranCommand) || incompleteClaim) {
    return { missing: true, warning: DEV_VERIFICATION_WARNING_BODY }
  }
  return { missing: false, warning: null }
}
