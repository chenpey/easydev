/**
 * Shared design-output settlement orchestrator for DSH and agy channels.
 *
 * Stateless beyond delegating anchor checks and atomic disk writes to
 * `design-output.js`; keeps byte accounting, warning deduplication, and
 * oversized salvage routing aligned across both runners.
 */
import {
  DESIGN_HARD_CAP_BYTES,
  computeDesignSectionBytes,
  designSizeTierWarning,
  renderOversizedDesignDraft,
  verifyDesignManifestAnchors,
  writeDesignFileAtomically,
} from './design-output.js'

export function settleDesignMarkdown({
  markdown,
  structured = null,
  outputTarget,
  allowOverwrite = false,
  baseWarnings = [],
  sectionBytes = null,
  hardCapBytes = DESIGN_HARD_CAP_BYTES,
}) {
  const normalizedMarkdown = markdown.replace(/\r\n/gu, '\n')
  const bytes = Buffer.byteLength(normalizedMarkdown, 'utf8')
  const resolvedSectionBytes = sectionBytes ?? computeDesignSectionBytes(normalizedMarkdown)
  const topSections = Array.isArray(resolvedSectionBytes?.sections)
    ? resolvedSectionBytes.sections.slice(0, 3)
    : []

  const warnings = []
  const seenWarnings = new Set()
  const addWarning = msg => {
    if (typeof msg === 'string' && msg !== '' && !seenWarnings.has(msg)) {
      seenWarnings.add(msg)
      warnings.push(msg)
    }
  }

  for (const msg of Array.isArray(baseWarnings) ? baseWarnings : []) {
    addWarning(msg)
  }
  const anchorCheck = verifyDesignManifestAnchors(outputTarget.workspaceReal, { markdown: normalizedMarkdown, structured })
  for (const msg of [...anchorCheck.blocking, ...anchorCheck.warnings]) {
    addWarning(msg)
  }
  const tierWarning = designSizeTierWarning(bytes, resolvedSectionBytes, { hardCapBytes })
  if (tierWarning) {
    addWarning(tierWarning)
  }

  const oversized = Number.isFinite(hardCapBytes) && hardCapBytes > 0 && bytes > hardCapBytes
  const content = oversized
    ? renderOversizedDesignDraft(normalizedMarkdown, { bytes, hardCapBytes, sectionBytes: resolvedSectionBytes })
    : normalizedMarkdown
  const writeRes = writeDesignFileAtomically({
    workspaceReal: outputTarget.workspaceReal,
    targetReal: outputTarget.targetReal,
    outputPath: outputTarget.outputPath,
    content,
    allowOverwrite,
    archiveExisting: outputTarget.archiveExisting === true,
  })

  if (writeRes.ok) {
    return {
      outcome: oversized ? 'oversized_draft' : 'written',
      oversized,
      ownsOutputPath: true,
      writeRes,
      warnings,
      bytes,
      hardCapBytes,
      sectionBytes: resolvedSectionBytes,
      topSections,
    }
  }
  return {
    outcome: 'write_failed',
    oversized,
    ownsOutputPath: false,
    writeRes,
    warnings,
    bytes,
    hardCapBytes,
    sectionBytes: resolvedSectionBytes,
    topSections,
  }
}
