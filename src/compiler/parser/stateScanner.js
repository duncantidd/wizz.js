const { CODES, compilerDiagnostic } = require('../diagnostics.js');

/**
 * Scans a raw JavaScript string for top-level state and function declarations.
 * @param {string} scriptContent - The raw JS string extracted from the <script> tag.
 * @returns {Array<Object>} An array of state declaration nodes.
 */
function scanState(scriptContent) {
  if (!scriptContent || typeof scriptContent !== 'string') {
    return [];
  }

  const declarations = [];

  // Regex to match: let or const -> space -> identifier -> optional space -> '=' -> value -> ';'
  // The [\s\S]*? ensures we capture multi-line values (like objects or arrays) until the semi-colon.
  const variableRegex = /\b(let|const)\s+([a-zA-Z_$][0-9a-zA-Z_$]*)\s*=\s*([\s\S]*?);/g;

  // Regex to match: function -> space -> identifier -> '('
  const functionRegex = /\bfunction\s+([a-zA-Z_$][0-9a-zA-Z_$]*)\s*\(/g;

  // Both scans complete before any initializer is interpreted: whether the
  // author bound the name `persist` themselves decides how every initializer
  // is read, and that is only known once both scans have run.
  const variableMatches = [];
  const variableAtTopLevel = [];
  const functionMatches = [];
  let match;
  // Each regex reports matches in ascending offset order, so one resumable
  // lexical walk per regex answers every "is this code?" question in a single
  // forward pass (issue #103: a fresh walk from offset 0 per match made the
  // scan quadratic in script size).
  let walker = createLexicalWalker(scriptContent);
  // Every variable match ends at a `;`, so text after the script's last
  // semicolon can never be part of one. Without this bound, each `let`/`const`
  // in a semicolon-free tail made the lazy `[\s\S]*?;` scan to the end of the
  // script before failing: quadratic in the tail. Same matches, same offsets.
  const variableSubject = scriptContent.slice(0, scriptContent.lastIndexOf(';') + 1);
  while ((match = variableRegex.exec(variableSubject)) !== null) {
    // The regexes run over raw text, so a declaration-shaped string inside a
    // string literal, template literal, comment, or regex pattern would be
    // read as real state — and the generators would then emit machinery that
    // references a variable that only exists inside a quote, dying with a
    // ReferenceError on first execution. Only code-context matches are state.
    const modes = walker.advanceTo(match.index);
    if (modesAreTextual(modes)) continue;
    variableMatches.push(match);
    // Recorded now, while the walker stands at this offset: the persist
    // top-level check below needs it after the scan has moved on.
    variableAtTopLevel.push(modes.length === 0);
  }
  walker = createLexicalWalker(scriptContent);
  while ((match = functionRegex.exec(scriptContent)) !== null) {
    if (modesAreTextual(walker.advanceTo(match.index))) continue;
    functionMatches.push(match);
  }

  // The author's own `persist` binding outranks the compile-time marker: when
  // the script declares a function or a let/const of that name, every
  // persist( call is theirs, and neither marker recognition nor marker
  // diagnostics apply — their script copies through verbatim and compiles
  // exactly as it did before the marker syntax existed.
  const authorDefinesPersist = variableMatches.some(candidate => candidate[2] === 'persist')
    || functionMatches.some(candidate => candidate[1] === 'persist');

  // Shared across every findInitializerEnd() call of this scan, so walks that
  // reach the same point answer from one another instead of each rewalking
  // the rest of the script (see createInitializerEndCache).
  const endCache = createInitializerEndCache();

  // 1. Scan for Variables (State and Constants)
  for (let matchIndex = 0; matchIndex < variableMatches.length; matchIndex += 1) {
    match = variableMatches[matchIndex];
    // The match regex stops at the FIRST semicolon after '=', which for a
    // value containing one inside a string (let x = "a; b";) truncates the
    // initializer — and a persist marker whose default holds a semicolon
    // would be rejected as unparseable. The true statement-terminating
    // semicolon comes from a lexical walk instead. The initializer's START
    // is still the regex's: it begins right after '=' (whose trailing
    // whitespace the regex consumed), so its exact span in scriptContent is
    // computable without re-searching. The generators splice persistent
    // markers out by this span, so it is recorded only when one is present;
    // declaration nodes for plain state stay exactly as they were.
    const initializerStart = match.index + match[0].length - match[3].length - 1;
    let initializerEnd = findInitializerEnd(scriptContent, initializerStart, endCache);
    if (initializerEnd === -1) {
      // No statement-terminating semicolon exists in code context (the
      // only semicolon sits inside unbalanced brackets, or the script ends
      // mid-string). Fall back to the plain-text scan's truncated end so
      // downstream validation still reports its diagnostic — an unclosed
      // persist() marker must be rejected, not silently dropped.
      initializerEnd = match.index + match[0].length - 1;
    }

    const declaration = {
      type: 'VariableDeclaration',
      kind: match[1], // 'let' or 'const'
      name: match[2], // e.g., 'count'
      initialValue: scriptContent.slice(initializerStart, initializerEnd).trim(), // e.g., '0' or '{ active: true }'
      isReactive: match[1] === 'let' // Only 'let' variables trigger DOM updates
    };

    const persist = authorDefinesPersist ? null : parsePersistInitializer(declaration.initialValue, scriptContent, initializerStart);
    if (persist !== null) {
      if (declaration.kind === 'const') {
        // A persistent value the author cannot reassign has nothing to write
        // back; the marker only makes sense on reactive state.
        throw compilerDiagnostic(CODES.parser.persistOnConst,
          `persist() requires a reactive 'let' declaration; '${declaration.name}' is const${sourceLocation(scriptContent, initializerStart)}.`
        );
      }
      // The generators hoist every state declaration's references to the
      // component's mount scope, so a marker inside a function body would
      // emit machinery that reads and writes a variable that only exists in
      // the callback's own scope — and the first template evaluation dies
      // with a ReferenceError of the declaration's name. Any component this
      // rejects never worked, so the located error is strictly better than
      // the runtime failure it replaces.
      if (!variableAtTopLevel[matchIndex]) {
        throw compilerDiagnostic(CODES.parser.persistNotTopLevel,
          `persist() must initialize a top-level let declaration; '${declaration.name}' is declared inside a block or function body${sourceLocation(scriptContent, match.index)}.`
        );
      }
      declaration.isPersistent = true;
      declaration.storageKey = persist.key;
      declaration.defaultValue = persist.defaultValue;
      declaration.initialValueStart = initializerStart;
      declaration.initialValueEnd = initializerEnd;
    }

    declarations.push(declaration);
  }

  // 2. Scan for Functions (Methods/Event Handlers)
  for (match of functionMatches) {
    declarations.push({
      type: 'FunctionDeclaration',
      name: match[1] // e.g., 'handleClick'
    });
  }

  return declarations;
}

/**
 * Parses a `persist(key, default)` initializer into its storage key and the
 * raw default expression. `persist` is a compile-time marker, not a runtime
 * function: the generators replace the whole initializer span, so the marker
 * must parse strictly here or the component cannot compile.
 *
 * Accepts exactly two arguments: a string-literal key and any expression as
 * the default. Splitting runs over a small quote/comment/bracket-aware walk,
 * so defaults containing commas, strings, calls, or nested objects parse
 * correctly. Template-literal interpolation inside a default is rejected —
 * the escape hatch would need a full expression parser for no real gain.
 *
 * @param {string} initialValue - The trimmed initializer text.
 * @param {string} scriptContent - The script the initializer came from (for locations).
 * @param {number} offset - Offset of the initializer's first character in scriptContent.
 * @returns {{ key: string, defaultValue: string }|null} Null when the
 *   initializer is not a persist marker.
 * @throws {SyntaxError} When the initializer starts with `persist(` but is
 *   not a well-formed two-argument marker.
 */
function parsePersistInitializer(initialValue, scriptContent, offset) {
  if (!/^persist\s*\(/.test(initialValue)) return null;

  const at = locationAt(scriptContent, offset);
  const walk = walkPersistArguments(initialValue);
  if (walk.error !== null) {
    throw compilerDiagnostic(CODES.parser.persistCallUnparseable, `${walk.error}${at(walk.errorOffset)}.`);
  }
  if (!/^[\s]*$/.test(initialValue.slice(walk.closeIndex + 1))) {
    throw compilerDiagnostic(CODES.parser.persistTrailingStatements,
      `persist() takes no statements after its closing parenthesis${at(walk.closeIndex + 1)}.`
    );
  }

  const parts = walk.parts.map((part) => initialValue.slice(part.start, part.end).trim());
  if (parts.length < 2) {
    throw compilerDiagnostic(CODES.parser.persistMissingArguments, `persist() requires a storage key and a default value${at(0)}.`);
  }
  if (parts.length > 2) {
    throw compilerDiagnostic(CODES.parser.persistExtraArguments, `persist() takes exactly two arguments${at(0)}.`);
  }

  const key = parsePersistKey(parts[0]);
  if (key === null) {
    throw compilerDiagnostic(CODES.parser.persistKeyNotStringLiteral,
      `persist() requires a string-literal storage key${at(walk.parts[0].start)}.`
    );
  }

  // A persist() call inside the default expression would survive the splice
  // verbatim — the marker has no runtime function — and die with a
  // ReferenceError on first read; reject it while the location is precise.
  // Offsets run over the untrimmed part span so they map onto the script
  // through the initializer's start without trim-shift arithmetic.
  const nestedCall = findPersistCallInCode(initialValue.slice(walk.parts[1].start, walk.parts[1].end));
  if (nestedCall !== -1) {
    throw compilerDiagnostic(CODES.parser.persistNested,
      `persist() cannot be nested inside another persist() default${at(walk.parts[1].start + nestedCall)}.`
    );
  }

  return { key, defaultValue: parts[1] };
}

/**
 * Walks the argument list of a `persist(...)` call, splitting at top-level
 * commas. One depth counter covers all bracket kinds (a closer that would
 * take the depth negative is a mismatch); string, template, and comment
 * states are tracked so punctuation inside them is never structure.
 * `${` interpolation inside a template default is rejected rather than
 * modelled — it would need a full expression parser to bound correctly.
 *
 * @param {string} source - The full initializer text.
 * @returns {{ parts: Array<{ start: number, end: number }>, closeIndex: number, error: string, errorOffset: number }}
 *   Parts are half-open spans (untrimmed) between top-level commas.
 */
function walkPersistArguments(source) {
  const failure = (error, errorOffset) => ({ parts: [], closeIndex: -1, error, errorOffset });

  const openIndex = source.indexOf('(');
  // persist's own opening parenthesis is the stack's base entry: a top-level
  // comma is one with only this mode left, and the matching `)` empties the
  // stack and ends the walk.
  const modes = ['round']; // 'round' | 'square' | 'brace' | the open quote character | 'line' | 'block'
  const parts = [];
  let partStart = openIndex + 1;
  let index = openIndex + 1;

  while (index < source.length) {
    const character = source[index];

    if (modes.length > 0) {
      const mode = modes[modes.length - 1];
      if (mode === 'line') {
        if (character === '\n') modes.pop();
        index += 1;
        continue;
      }
      if (mode === 'block') {
        if (character === '*' && source[index + 1] === '/') {
          index += 2;
          modes.pop();
          continue;
        }
        index += 1;
        continue;
      }
      if (mode === '\'' || mode === '"') {
        if (character === '\\') {
          index += 2;
          continue;
        }
        if (character === mode) modes.pop();
        index += 1;
        continue;
      }
      if (mode === '`') {
        if (character === '\\') {
          index += 2;
          continue;
        }
        if (character === mode) {
          modes.pop();
          index += 1;
          continue;
        }
        if (character === '$' && source[index + 1] === '{') {
          return failure('persist() default expressions do not support template-literal interpolation', index);
        }
        index += 1;
        continue;
      }
    }

    // Code context.
    if (character === '/' && source[index + 1] === '/') {
      modes.push('line');
      index += 2;
      continue;
    }
    if (character === '/' && source[index + 1] === '*') {
      modes.push('block');
      index += 2;
      continue;
    }
    if (character === '\'' || character === '"' || character === '`') {
      // The mode is the quote character itself, so the closing quote pops it
      // by simple equality.
      modes.push(character);
      index += 1;
      continue;
    }
    if (character === '(' || character === '[' || character === '{') {
      modes.push(character === '(' ? 'round' : character === '[' ? 'square' : 'brace');
      index += 1;
      continue;
    }
    if (character === ')' || character === ']' || character === '}') {
      const mode = modes.pop();
      const expected = character === ')' ? 'round' : character === ']' ? 'square' : 'brace';
      if (mode !== expected) {
        return failure('persist() initializer has mismatched brackets', index);
      }
      if (modes.length === 0) {
        parts.push({ start: partStart, end: index });
        return { parts, closeIndex: index, error: null, errorOffset: -1 };
      }
      index += 1;
      continue;
    }
    if (character === ',' && modes.length === 1) {
      parts.push({ start: partStart, end: index });
      partStart = index + 1;
    }
    index += 1;
  }

  return failure('persist() initializer is missing its closing parenthesis', source.length - 1);
}

/**
 * Returns the offset of the first `persist(` call in code context — not
 * inside a string, template literal, comment, or regex literal — or -1.
 * Bracket modes are irrelevant (a call inside a block is still a call);
 * look-alike text inside quotes or comments never matches. Walks the whole
 * source, so callers pass the exact span they care about.
 *
 * @param {string} source - The text to scan (a script, or one persist argument).
 * @returns {number} Offset of the call's first character, or -1.
 */
function findPersistCallInCode(source) {
  const callRegex = /\bpersist\s*\(/g;
  const walker = createLexicalWalker(source);
  let match;
  while ((match = callRegex.exec(source)) !== null) {
    if (!modesAreTextual(walker.advanceTo(match.index))) return match.index;
  }
  return -1;
}

/**
 * Walks source[0..index) with the same lexical rules walkPersistArguments
 * uses — strings, template literals (interpolation braces included), line
 * and block comments, bracket nesting — plus regex-literal handling, and
 * returns the stack of open modes at that position. An empty stack means the
 * position sits at the script's top level; a stack of only bracket modes is
 * code inside a block or call; any string/comment/template mode means the
 * position is inside quoted text, not code at all.
 *
 * Regex literals are the one construct this walk needs lookahead for: a `/`
 * opens a literal unless the previous significant character continues an
 * expression (identifier character, closing bracket, quote, dot, or another
 * operator's tail). Without this, a regex literal containing quotes or
 * comment starters would corrupt the mode stack for everything after it.
 * While a literal is open it is tracked as a 'regex' mode, so indexes inside
 * the pattern are reported as textual and a declaration look-alike in a
 * pattern is never state.
 * Division after prefix operators (`x++ /2/`) is the accepted residual
 * ambiguity — real lexers face the same choice, and a script that writes it
 * while also declaring a persist() marker is not a realistic component.
 *
 * @param {string} source - The text to walk.
 * @param {number} index - Exclusive end of the walked range.
 * @returns {string[]} The open-mode stack at the position.
 */
function lexicalModesBefore(source, index) {
  return createLexicalWalker(source).advanceTo(index);
}

/**
 * A resumable form of lexicalModesBefore (issue #103). The walk is
 * deterministic and only moves forward, so a caller that asks about offsets
 * in ascending order can continue from where the previous question stopped
 * instead of rewalking from offset 0 — m questions about a script of length
 * n cost O(n + m) rather than O(m × n).
 *
 * advanceTo(index) returns exactly the stack lexicalModesBefore(source, index)
 * would. The walk can step past `index` (an escape or a two-character opener
 * consumes two characters); the stopped position is then the first step
 * boundary at or beyond `index`. Every step boundary before it lies below
 * `index`, so it is also the first boundary at or beyond any later target it
 * already covers, and the state matches a fresh walk to that target. A
 * target below the current position is a caller bug and throws rather than
 * silently returning a later state.
 *
 * The returned array is the walker's live stack: read it before the next
 * advanceTo() call, or copy it.
 *
 * @param {string} source - The text to walk.
 * @returns {{ advanceTo: (index: number) => string[] }}
 */
function createLexicalWalker(source) {
  const modes = [];
  let previous = ''; // Last significant code-context character seen.
  let regexInClass = false; // Inside `[...]` of the innermost open regex.
  let i = 0;
  let lastTarget = 0;

  function advanceTo(index) {
    if (index < lastTarget) {
      throw new RangeError(`Lexical walker cannot move backwards (from ${lastTarget} to ${index}).`);
    }
    lastTarget = index;
    // Past the end of the source no character can change a mode, so the walk
    // stops there: a target beyond the end reports the end-of-source stack.
    const end = Math.min(index, source.length);
    while (i < end) {
      const character = source[i];
      const mode = modes[modes.length - 1];
      if (mode === 'line') {
        if (character === '\n') modes.pop();
        i += 1;
        continue;
      }
      if (mode === 'block') {
        if (character === '*' && source[i + 1] === '/') {
          modes.pop();
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (mode === 'regex') {
        if (character === '\\') {
          i += 2;
          continue;
        }
        if (character === '[') regexInClass = true;
        else if (character === ']') regexInClass = false;
        else if (character === '/' && !regexInClass) {
          modes.pop();
          previous = 'x'; // A regex literal reads like an expression operand.
        }
        i += 1;
        continue;
      }
      if (mode === '\'' || mode === '"') {
        if (character === '\\') {
          i += 2;
          continue;
        }
        if (character === mode) {
          modes.pop();
          previous = mode;
        }
        i += 1;
        continue;
      }
      if (mode === '`') {
        if (character === '\\') {
          i += 2;
          continue;
        }
        if (character === '`') {
          modes.pop();
          previous = '`';
          i += 1;
          continue;
        }
        if (character === '$' && source[i + 1] === '{') {
          modes.push('brace');
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      // Code context.
      if (character === '/' && source[i + 1] === '/') {
        modes.push('line');
        i += 2;
        continue;
      }
      if (character === '/' && source[i + 1] === '*') {
        modes.push('block');
        i += 2;
        continue;
      }
      if (character === '/') {
        const continuesExpression = /[A-Za-z0-9_$)\]}'"`./]/.test(previous);
        if (!continuesExpression) {
          // A regex literal: track it as an open mode instead of skipping past
          // it, so an index landing inside the literal (a declaration-shaped
          // look-alike in a pattern) is reported as textual. Character classes
          // are tracked because `/` inside `[...]` needs no escape.
          modes.push('regex');
          regexInClass = false;
          i += 1;
          continue;
        }
        previous = '/';
        i += 1;
        continue;
      }
      if (character === '\'' || character === '"' || character === '`') {
        modes.push(character);
        i += 1;
        continue;
      }
      if (character === '(' || character === '[' || character === '{') {
        modes.push(character === '(' ? 'round' : character === '[' ? 'square' : 'brace');
        previous = character;
        i += 1;
        continue;
      }
      if (character === ')' || character === ']' || character === '}') {
        modes.pop();
        previous = character;
        i += 1;
        continue;
      }
      if (!isWhitespace(character)) previous = character;
      i += 1;
    }
    return modes;
  }

  return { advanceTo };
}

/**
 * Exactly `/\s/.test(character)` for one character, without a regex call on
 * the common ASCII path (the regex was ~14% of parse time in issue #103's
 * profile). ASCII whitespace under \s is TAB, LF, VT, FF, CR, and SPACE;
 * anything above ASCII defers to the regex so Unicode spaces (NBSP, U+2028,
 * the BOM, …) keep their exact meaning.
 *
 * @param {string} character - A single UTF-16 code unit.
 * @returns {boolean}
 */
function isWhitespace(character) {
  const code = character.charCodeAt(0);
  if (code < 128) return code === 32 || (code >= 9 && code <= 13);
  return /\s/.test(character);
}

/**
 * Whether a mode stack places its position inside quoted text (a string,
 * template literal, comment, or regex literal) rather than code.
 * @param {string[]} modes - A stack from lexicalModesBefore or a walker.
 * @returns {boolean}
 */
function modesAreTextual(modes) {
  return modes.some(mode =>
    mode === '\'' || mode === '"' || mode === '`' || mode === 'line' || mode === 'block' || mode === 'regex'
  );
}

/**
 * Finds a variable initializer's statement-terminating semicolon with a
 * single forward lexical walk from its first character. String, template
 * (interpolation braces included), comment, and regex-literal states are
 * tracked, so a semicolon inside any of them is never the terminator; a
 * semicolon inside brackets is likewise skipped (a `for (let i = 0; …)`
 * header ends its first declaration at the header's own semicolon, exactly
 * as the plain-text scan always did).
 *
 * The walk starts at the initializer, so its `/`-vs-division decision uses
 * the same previous-significant-character heuristic as lexicalModesBefore —
 * the caller passes a start whose preceding token is '=', so a leading `/`
 * opens a regex literal.
 *
 * With a cache (one per scan, from createInitializerEndCache), the walk
 * stops as soon as it reaches a point another walk of the same scan already
 * resolved, and records the points it resolves itself. The result is
 * identical with or without the cache.
 *
 * @param {string} source - The full script text.
 * @param {number} start - Offset of the initializer's first character.
 * @param {{ results: Int32Array|null }} [cache] - Shared resolved points.
 * @returns {number} Offset of the terminating semicolon, or -1 when the
 *   script ends without one (parity with the plain-text scan, which also
 *   required a semicolon).
 */
function findInitializerEnd(source, start, cache) {
  const modes = [];
  let regexInClass = false;
  let previous = '='; // An initializer follows '=', so a leading '/' is a regex.
  let i = start;
  let results = null;
  const pending = [];
  if (cache) {
    if (cache.results === null) cache.results = new Int32Array(2 * (source.length + 1));
    results = cache.results;
  }
  const settle = (end) => {
    for (const key of pending) results[key] = end + 2;
    return end;
  };
  while (i < source.length) {
    if (results !== null && modes.length === 0) {
      // With no mode open, the rest of the walk depends only on the
      // position and on whether `previous` continues an expression, so that
      // pair keys the shared result.
      const key = 2 * i + (CONTINUES_EXPRESSION.test(previous) ? 1 : 0);
      const known = results[key];
      if (known !== 0) return settle(known - 2);
      pending.push(key);
    }
    const character = source[i];
    const mode = modes.length > 0 ? modes[modes.length - 1] : null;
    if (mode === 'line') {
      if (character === '\n') modes.pop();
      i += 1;
      continue;
    }
    if (mode === 'block') {
      if (character === '*' && source[i + 1] === '/') {
        modes.pop();
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === '\'' || mode === '"') {
      if (character === '\\') {
        i += 2;
        continue;
      }
      if (character === mode) {
        modes.pop();
        previous = mode; // A closed string reads like an expression operand.
      }
      i += 1;
      continue;
    }
    if (mode === '`') {
      if (character === '\\') {
        i += 2;
        continue;
      }
      if (character === '`') {
        modes.pop();
        previous = '`'; // A closed template reads like an expression operand.
        i += 1;
        continue;
      }
      if (character === '$' && source[i + 1] === '{') {
        modes.push('brace');
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === 'regex') {
      if (character === '\\') {
        i += 2;
        continue;
      }
      if (character === '[') regexInClass = true;
      else if (character === ']') regexInClass = false;
      else if (character === '/' && !regexInClass) {
        modes.pop();
        previous = 'x'; // A regex literal reads like an expression operand.
      }
      i += 1;
      continue;
    }
    // Code context.
    if (character === '/' && source[i + 1] === '/') {
      modes.push('line');
      i += 2;
      continue;
    }
    if (character === '/' && source[i + 1] === '*') {
      modes.push('block');
      i += 2;
      continue;
    }
    if (character === '/') {
      const continuesExpression = /[A-Za-z0-9_$)\]}'"`./]/.test(previous);
      if (!continuesExpression) {
        modes.push('regex');
        regexInClass = false;
        i += 1;
        continue;
      }
      previous = '/';
      i += 1;
      continue;
    }
    if (character === '\'' || character === '"' || character === '`') {
      modes.push(character);
      i += 1;
      continue;
    }
    if (character === '(' || character === '[' || character === '{') {
      modes.push(character === '(' ? 'round' : character === '[' ? 'square' : 'brace');
      previous = character;
      i += 1;
      continue;
    }
    if (character === ')' || character === ']' || character === '}') {
      modes.pop();
      previous = character;
      i += 1;
      continue;
    }
    if (character === ';' && modes.length === 0) return settle(i);
    if (!isWhitespace(character)) previous = character;
    i += 1;
  }
  return settle(-1);
}

// The previous-significant-character test both lexical walks use to decide
// whether a `/` is division (it continues an expression) or opens a regex.
const CONTINUES_EXPRESSION = /[A-Za-z0-9_$)\]}'"`./]/;

/**
 * Creates the shared state for one scan's findInitializerEnd() calls.
 *
 * Every variable match starts its own walk to the terminating semicolon. In
 * a script of semicolon-free handlers (`const f = () => { … }` per line), no
 * top-level `;` follows, so every walk used to run to the end of the script:
 * quadratic again after issue #103's first fix.
 *
 * The walks resynchronize, which makes them shareable. A walk that pops a
 * closer with no mode open stays at no mode open, so once any walk stands at
 * offset `i` with no mode open, what follows depends only on `i` and on
 * whether `previous` continues an expression (the only thing `previous` is
 * ever used for). Each walk records every such (offset, flag) pair it passes
 * through, and the answer it finds; a later walk that reaches a recorded pair
 * stops there with that answer. Pairs are recorded once, so all walks
 * together cost about the script's length plus each initializer's own span.
 *
 * Results are stored as `end + 2` in a typed array (0 means unknown, 1 means
 * no semicolon, -1), allocated on first use: 8 bytes per script character.
 *
 * @returns {{ results: Int32Array|null }}
 */
function createInitializerEndCache() {
  return { results: null };
}

const ESCAPE_MAP = new Map([
  ['n', '\n'],
  ['t', '\t'],
  ['r', '\r'],
  ['b', '\b'],
  ['f', '\f'],
  ['v', '\v'],
  ['0', '\0']
]);

/**
 * Cooks a JS string literal into its storage-key value. Only plain
 * characters and the common backslash escapes are supported; anything
 * exotic (\x, \u, octal) returns null so the caller reports a diagnostic
 * rather than guessing at the author's intent for a persistent key.
 *
 * @param {string} literal - The trimmed argument text.
 * @returns {string|null} The cooked key, or null when the literal is not a
 *   supported string.
 */
function parsePersistKey(literal) {
  const quote = literal[0];
  if (quote !== '\'' && quote !== '"') return null;
  if (literal[literal.length - 1] !== quote) return null;

  let key = '';
  for (let index = 1; index < literal.length - 1; index += 1) {
    const character = literal[index];
    if (character !== '\\') {
      key += character;
      continue;
    }
    const escape = literal[index + 1];
    if (escape === '\\') {
      key += '\\';
      index += 1;
      continue;
    }
    if (escape === quote) {
      key += quote;
      index += 1;
      continue;
    }
    if (ESCAPE_MAP.has(escape)) {
      key += ESCAPE_MAP.get(escape);
      index += 1;
      continue;
    }
    return null;
  }
  return key;
}

/**
 * Builds a located ` at line:col` suffix for offsets inside the initializer.
 * The scanner's initializer span starts at the first non-whitespace character
 * after `=`, so offsets within the trimmed text map linearly onto the script.
 *
 * @param {string} scriptContent - The enclosing script (for locations).
 * @param {number} scriptOffset - Offset of the initializer's first character in the script.
 * @returns {(at: number) => string} A suffix builder for offsets within the initializer.
 */
function locationAt(scriptContent, scriptOffset) {
  return (at) => sourceLocation(scriptContent, scriptOffset + at);
}

/**
 * Renders a script offset as a ` at line:col` suffix (same convention as the
 * prop extractor's located diagnostics).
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

// createLexicalWalker and lexicalModesBefore are exported for the walker
// equivalence tests in stateScanner.test.js; the parser uses only scanState.
module.exports = { scanState, createLexicalWalker, lexicalModesBefore };
