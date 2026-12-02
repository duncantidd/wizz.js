const { CODES, compilerDiagnostic } = require('../diagnostics.js');

/**
 * Rewrites persistent state initializers out of a raw component script.
 *
 * stateScanner records, for every `persist(key, default)` declaration, the
 * exact span of the raw initializer inside the script it scanned. Because
 * that script is the same string the generators paste, splicing by offset
 * cannot be fooled by look-alike `persist(...)` text in comments or strings
 * elsewhere. The replacement is caller-chosen: the client target reads the
 * persisted value through the runtime helper, the server target renders the
 * plain default (the server has no storage).
 *
 * @param {string} rawScript - The component script with imports and props removed.
 * @param {Array<Object>} declarations - The scanned declarations (persistent
 *   ones carry initialValueStart/initialValueEnd).
 * @param {(declaration: Object) => string} buildReplacement - Produces the
 *   replacement expression for a persistent declaration.
 * @returns {string} The script with every persistent initializer replaced.
 * @throws {SyntaxError} When a recorded span no longer points at a persist
 *   marker — the offsets are a compiler invariant, so drift is a bug, not
 *   silently mangled output.
 */
function rewritePersistInitializers(rawScript, declarations, buildReplacement) {
  if (!rawScript || typeof rawScript !== 'string') return rawScript;

  const rewrites = (declarations || [])
    .filter((declaration) => declaration.isPersistent)
    .map((declaration) => ({
      start: declaration.initialValueStart,
      end: declaration.initialValueEnd,
      replacement: buildReplacement(declaration)
    }));
  if (rewrites.length === 0) return rawScript;

  // One forward pass (issue #103): splicing each rewrite into the whole
  // script cost O(rewrites × script length). Spans are checked back to
  // front, the order the splice used, so the same drift is reported first.
  // Spans never overlap (a nested marker is WIZZ-P051), so each one reads
  // the original script exactly as the back-to-front splice read it; an
  // overlap could only be a compiler bug and is reported as drift.
  rewrites.sort((left, right) => left.start - right.start);
  for (let index = rewrites.length - 1; index >= 0; index -= 1) {
    const rewrite = rewrites[index];
    const next = rewrites[index + 1];
    const span = rawScript.slice(rewrite.start, rewrite.end);
    if ((next !== undefined && rewrite.end > next.start) || !/^persist\s*\(/.test(span.trimStart())) {
      throw compilerDiagnostic(CODES.generator.persistSpanDrift,
        `Persistent initializer span no longer points at a persist() marker (compiler bug): ${JSON.stringify(span.slice(0, 40))}.`
      );
    }
  }
  const chunks = [];
  let cursor = 0;
  for (const rewrite of rewrites) {
    chunks.push(rawScript.slice(cursor, rewrite.start), rewrite.replacement);
    cursor = rewrite.end;
  }
  chunks.push(rawScript.slice(cursor));
  return chunks.join('');
}

module.exports = { rewritePersistInitializers };
