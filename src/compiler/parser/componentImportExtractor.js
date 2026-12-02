const { CODES, compilerDiagnostic } = require('../diagnostics.js');
const { tokenizeScript } = require('../scriptLexer.js');

// Recognizes a default `.wizz` import alone on its line. The regex alone
// cannot tell code from text, so every match is confirmed against the
// script lexer before it is lifted (issue #128).
const IMPORT_PATTERN = /^\s*import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+(['"])([^'"]+\.wizz)\2\s*;?\s*$/gm;

/**
 * Lifts default `.wizz` component imports out of a component script.
 *
 * A line shaped like an import counts only when its `import` keyword is a
 * real code token. Lines inside a template literal, a string, or a comment
 * stay in the script as they are. Before issue #128 a code sample such as
 * a template literal holding `import TopNav from "./TopNav.wizz";` was
 * hoisted into the generated module as a real import: it loaded an
 * unintended module, or, beside a real import of the same name, failed in
 * the browser with "Identifier 'TopNav' has already been declared".
 *
 * Code-context imports nested in a block (or a `${}` interpolation) are
 * still lifted, exactly as before. That is invalid JavaScript, but lifting
 * it has always produced a working module, and syntax 1.x promises that a
 * component that compiled keeps compiling with the same meaning. (Conservative
 * assumption: tightening this is a syntax decision, not part of the fix.)
 *
 * @param {string} scriptContent - The raw component script.
 * @returns {{ imports: Array<{ name: string, source: string }>, script: string }}
 *   The imports in source order and the script with their statements removed.
 * @throws {SyntaxError} WIZZ-P068 when two imports bind the same name: the
 *   generated module would declare it twice and fail to load.
 */
function extractComponentImports(scriptContent) {
  if (!scriptContent || typeof scriptContent !== 'string') {
    return { imports: [], script: scriptContent || '' };
  }

  // Tokenizing costs a pass over the script, so it runs only when some line
  // looks like a component import.
  IMPORT_PATTERN.lastIndex = 0;
  if (!IMPORT_PATTERN.test(scriptContent)) return { imports: [], script: scriptContent };
  IMPORT_PATTERN.lastIndex = 0;

  // Offsets of every `import` keyword the lexer reads as code. Template text,
  // strings, comments, and regex literals are single tokens, so a keyword
  // inside them never starts an identifier token of its own.
  const codeImportOffsets = new Set();
  for (const token of tokenizeScript(scriptContent)) {
    if (token.type === 'identifier' && token.value === 'import') codeImportOffsets.add(token.start);
  }

  const imports = [];
  const seenNames = new Map();
  const script = scriptContent.replace(IMPORT_PATTERN, (statement, name, quote, source, offset) => {
    // `^\s*` can start the match on an earlier blank line, so the keyword's
    // own offset is what the lexer is asked about.
    const keywordOffset = offset + (statement.length - statement.trimStart().length);
    if (!codeImportOffsets.has(keywordOffset)) return statement;

    if (seenNames.has(name)) {
      throw compilerDiagnostic(CODES.parser.duplicateComponentImport,
        `Component '${name}' is imported more than once${sourceLocation(scriptContent, keywordOffset)}; `
        + `the first import is${sourceLocation(scriptContent, seenNames.get(name))}.`
      );
    }
    seenNames.set(name, keywordOffset);
    imports.push({ name, source });
    return '';
  });

  return { imports, script };
}

/**
 * Renders a script offset as a ` at line:col` suffix, the convention the
 * other script-level parser diagnostics use.
 * @param {string} source - The script text.
 * @param {number} offset - Character offset into the script.
 * @returns {string}
 */
function sourceLocation(source, offset) {
  let line = 1;
  let lastNewline = -1;
  for (let index = 0; index < offset; index += 1) {
    if (source[index] === '\n') {
      line += 1;
      lastNewline = index;
    }
  }
  return ` at ${line}:${offset - lastNewline}`;
}

module.exports = { extractComponentImports };
