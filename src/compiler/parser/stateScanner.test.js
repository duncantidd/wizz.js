const assert = require('node:assert/strict');
const test = require('node:test');
const { performance } = require('node:perf_hooks');
const { scanState, createLexicalWalker, lexicalModesBefore } = require('./stateScanner');

test('scans let and const declarations with their initial values', () => {
	const script = [
		'let count = 0;',
		"const label = 'Total';",
		'let user = {',
		"  name: 'John',",
		'  active: true',
		'};'
	].join('\n');

	assert.deepEqual(scanState(script), [
		{
			type: 'VariableDeclaration',
			kind: 'let',
			name: 'count',
			initialValue: '0',
			isReactive: true
		},
		{
			type: 'VariableDeclaration',
			kind: 'const',
			name: 'label',
			initialValue: "'Total'",
			isReactive: false
		},
		{
			type: 'VariableDeclaration',
			kind: 'let',
			name: 'user',
			initialValue: "{\n  name: 'John',\n  active: true\n}",
			isReactive: true
		}
	]);
});

test('scans named function declarations after variables', () => {
	const script = `
		function increment() {
			return count + 1;
		}
		let count = 0;
		function reset ( ) {}
	`;

	assert.deepEqual(scanState(script), [
		{
			type: 'VariableDeclaration',
			kind: 'let',
			name: 'count',
			initialValue: '0',
			isReactive: true
		},
		{
			type: 'FunctionDeclaration',
			name: 'increment'
		},
		{
			type: 'FunctionDeclaration',
			name: 'reset'
		}
	]);
});

test('returns no declarations for empty or non-string script content', () => {
	assert.deepEqual(scanState(), []);
	assert.deepEqual(scanState(''), []);
	assert.deepEqual(scanState(null), []);
	assert.deepEqual(scanState({}), []);
});

// --- Persistent state markers (milestone 17) ---

test('marks persist() initializers as persistent with their storage key and default', () => {
	const script = "let theme = persist('theme', 'light');";
	assert.deepEqual(scanState(script), [
		{
			type: 'VariableDeclaration',
			kind: 'let',
			name: 'theme',
			initialValue: "persist('theme', 'light')",
			isReactive: true,
			isPersistent: true,
			storageKey: 'theme',
			defaultValue: "'light'",
			initialValueStart: 12,
			initialValueEnd: 37
		}
	]);
});

test('parses defaults with commas, nested calls, and comment noise', () => {
	const script = "let cfg = persist('cfg', { a: 1, b: 'x,y' });";
	const [declaration] = scanState(script);
	assert.equal(declaration.storageKey, 'cfg');
	assert.equal(declaration.defaultValue, "{ a: 1, b: 'x,y' }");

	const [call] = scanState("let n = persist('n', clamp(1, 2, 3));");
	assert.equal(call.defaultValue, 'clamp(1, 2, 3)');

	const [commented] = scanState("let k = persist('k', /* half */ 42 /* done */);");
	assert.equal(commented.defaultValue, '/* half */ 42 /* done */');

	const [number] = scanState('let v = persist("v", 0);');
	assert.equal(number.storageKey, 'v');
	assert.equal(number.defaultValue, '0');
});

test('cooks escape sequences in the storage key', () => {
	const [declaration] = scanState("let a = persist('it\\'s', 1);");
	assert.equal(declaration.storageKey, "it's");

	const [newline] = scanState('let b = persist("a\\nb", 1);');
	assert.equal(newline.storageKey, 'a\nb');
});

test('records spans that survive duplicate look-alike text elsewhere in the script', () => {
	// The same marker text appears in a comment BEFORE the declaration; the
	// recorded span must point at the real initializer, not the comment.
	const script = [
		"// persist('theme', 'light') is the marker syntax",
		"let theme = persist('theme', 'light');"
	].join('\n');
	const [declaration] = scanState(script);
	assert.equal(declaration.isPersistent, true);
	const span = script.slice(declaration.initialValueStart, declaration.initialValueEnd);
	assert.equal(span, "persist('theme', 'light')");
});

test('rejects persist() on a const declaration', () => {
	assert.throws(
		() => scanState("const c = persist('k', 1);"),
		/persist\(\) requires a reactive 'let' declaration; 'c' is const at \d+:\d+\./
	);
});

test('rejects persist() with a missing default', () => {
	assert.throws(
		() => scanState("let a = persist('k');"),
		/persist\(\) requires a storage key and a default value at \d+:\d+\./
	);
});

test('rejects persist() with a non-string key', () => {
	assert.throws(
		() => scanState("let a = persist(123, 'x');"),
		/persist\(\) requires a string-literal storage key at \d+:\d+\./
	);
	assert.throws(
		() => scanState("let a = persist(key, 'x');"),
		/persist\(\) requires a string-literal storage key at \d+:\d+\./
	);
});

test('rejects persist() with too many arguments', () => {
	assert.throws(
		() => scanState("let a = persist('k', 'x', 'y');"),
		/persist\(\) takes exactly two arguments at \d+:\d+\./
	);
});

test('rejects persist() with no arguments', () => {
	assert.throws(
		() => scanState('let a = persist();'),
		/persist\(\) requires a storage key and a default value at \d+:\d+\./
	);
});

test('rejects unclosed and trailing-statements persist() markers', () => {
	// The scanner's variable regex needs a terminating semicolon, so an
	// unclosed marker only reaches validation when the semicolon sits outside
	// the unbalanced parentheses.
	assert.throws(
		() => scanState("let a = persist('k', 'x';"),
		/persist\(\) initializer is missing its closing parenthesis at \d+:\d+\./
	);
	assert.throws(
		() => scanState("let a = persist('k', 'x') + 1;"),
		/persist\(\) takes no statements after its closing parenthesis at \d+:\d+\./
	);
});

test('rejects template-literal interpolation inside a persist() default', () => {
	assert.throws(
		() => scanState('let a = persist(\'k\', `x${1}`);'),
		/persist\(\) default expressions do not support template-literal interpolation at \d+:\d+\./
	);
});

test('rejects unsupported escapes in a persist() key', () => {
	assert.throws(
		() => scanState("let a = persist('k\\x41', 1);"),
		/persist\(\) requires a string-literal storage key at \d+:\d+\./
	);
});

test('rejects persist() markers inside function bodies and blocks', () => {
	// The generators hoist state references to the component's mount scope,
	// so a marker inside a callback used to emit machinery that read and
	// wrote a variable existing only in the callback's own scope — the first
	// template evaluation died with "rawClicks is not defined". Any component
	// this rejects never worked, so the located error replaces the runtime
	// failure.
	assert.throws(
		() => scanState([
			'onMount(() => {',
			"  let rawClicks = persist('count', 0);",
			'});'
		].join('\n')),
		/persist\(\) must initialize a top-level let declaration; 'rawClicks' is declared inside a block or function body at 2:\d+\./
	);
	assert.throws(
		() => scanState("{ let theme = persist('theme', 'light'); }"),
		/persist\(\) must initialize a top-level let declaration; 'theme' is declared inside a block or function body at 1:\d+\./
	);
});

test('top-level markers stay recognized after plain nested declarations', () => {
	const [nested, count] = scanState([
		'function setup() { let local = 1; return local; }',
		"let count = persist('count', 0);"
	].join('\n'));
	assert.equal(nested.isPersistent, undefined);
	assert.equal(count.isPersistent, true);
	assert.equal(count.storageKey, 'count');
});

test('an author-defined persist binding disables marker recognition entirely', () => {
	// The marker owns the name only because the framework does; an author who
	// binds it themselves gets their own function back, compiled exactly as
	// components were before the marker syntax existed.
	const functionDefined = scanState([
		'function persist(key, initial) { return initial; }',
		"let theme = persist('theme', 'light');"
	].join('\n'));
	const themeFromFunction = functionDefined.find(declaration => declaration.name === 'theme');
	assert.equal(themeFromFunction.isPersistent, undefined);
	assert.equal(themeFromFunction.isReactive, true);

	const variableDefined = scanState([
		'let persist = (key, initial) => initial;',
		"let theme = persist('theme', 'light');"
	].join('\n'));
	const themeFromVariable = variableDefined.find(declaration => declaration.name === 'theme');
	assert.equal(themeFromVariable.isPersistent, undefined);
});

test('rejects persist() nested inside another persist() default', () => {
	// The splicer replaces only the outer initializer span, so an inner call
	// would survive verbatim and die with "persist is not defined" at
	// runtime.
	assert.throws(
		() => scanState("let a = persist('a', persist('b', 1));"),
		/persist\(\) cannot be nested inside another persist\(\) default at \d+:\d+\./
	);
	// Look-alike text inside a string default is not a nested marker.
	const [decl] = scanState('let a = persist(\'a\', "call persist(b, 2) here");');
	assert.equal(decl.isPersistent, true);
	assert.equal(decl.defaultValue, '"call persist(b, 2) here"');
});

test('regex literals do not corrupt the top-level check', () => {
	// The mode walk must treat a regex literal as a literal: its quote- and
	// comment-like contents would otherwise leave phantom modes open and a
	// top-level marker would be misread as nested.
	const theme = scanState([
		'const pattern = /persist\\(/;',
		"const comment = /'/;",
		"let theme = persist('theme', 'light');"
	].join('\n')).find(declaration => declaration.name === 'theme');
	assert.equal(theme.isPersistent, true);
	assert.equal(theme.storageKey, 'theme');
});

test('leaves plain declarations byte-shaped exactly as before', () => {
	assert.deepEqual(scanState('let count = 0;'), [
		{
			type: 'VariableDeclaration',
			kind: 'let',
			name: 'count',
			initialValue: '0',
			isReactive: true
		}
	]);
});

test('ignores declaration-shaped text inside string literals', () => {
	// A docs-style component whose script carries code samples as strings:
	// the sample's `let` declarations must not become phantom reactive state
	// (the generators would emit machinery referencing a variable that only
	// exists inside a quote, dying with a ReferenceError on first execution).
	const script = [
		'const sample = "let clicks = 0; let other = 2;";',
		"const template = 'let theme = persist(\\'theme\\', \\'light\\');';",
		'let real = 1;'
	].join('\n');

	assert.deepEqual(scanState(script), [
		{
			type: 'VariableDeclaration',
			kind: 'const',
			name: 'sample',
			initialValue: '"let clicks = 0; let other = 2;"',
			isReactive: false
		},
		{
			type: 'VariableDeclaration',
			kind: 'const',
			name: 'template',
			initialValue: "'let theme = persist(\\'theme\\', \\'light\\');'",
			isReactive: false
		},
		{
			type: 'VariableDeclaration',
			kind: 'let',
			name: 'real',
			initialValue: '1',
			isReactive: true
		}
	]);
});

test('ignores declaration-shaped text inside comments, template literals, and regex patterns', () => {
	const script = [
		'// let commented = 1;',
		'/* let blocked = 2; */',
		'const doc = `use let faked = 3; carefully`;',
		'const matcher = /let patterned = 4;/;',
		'let real = 5;'
	].join('\n');

	const names = scanState(script).map(declaration => declaration.name);
	assert.deepEqual(names, ['doc', 'matcher', 'real']);
	const real = scanState(script).find(declaration => declaration.name === 'real');
	assert.equal(real.isReactive, true);
});

test('ignores function declarations shaped as text inside strings', () => {
	const script = [
		'const sample = "function fake() { return 1; }";',
		'function real() {}'
	].join('\n');

	assert.deepEqual(scanState(script), [
		{
			type: 'VariableDeclaration',
			kind: 'const',
			name: 'sample',
			initialValue: '"function fake() { return 1; }"',
			isReactive: false
		},
		{
			type: 'FunctionDeclaration',
			name: 'real'
		}
	]);
});

test('a persist marker inside a string is not recognized as state', () => {
	const script = [
		'const sample = "let theme = persist(\'theme\', \'light\');";',
		'let count = 0;'
	].join('\n');

	const declarations = scanState(script);
	assert.equal(declarations.length, 2);
	assert.equal(declarations[0].isPersistent, undefined);
	assert.equal(declarations[1].isPersistent, undefined);
});

test('an author-defined persist binding shaped as text does not disable marker recognition', () => {
	const script = [
		'const docs = "function persist(key, value) { return value; }";',
		"let theme = persist('theme', 'light');"
	].join('\n');

	const [docs, theme] = scanState(script);
	assert.equal(docs.isPersistent, undefined);
	assert.equal(theme.isPersistent, true);
	assert.equal(theme.storageKey, 'theme');
});

test('initializer values containing semicolons inside strings keep their full value', () => {
	// The plain-text scan stopped at the FIRST semicolon, truncating the
	// initializer mid-string; the lexical walk finds the statement's true end.
	const script = 'let greeting = "hello; world";';
	const [declaration] = scanState(script);
	assert.equal(declaration.initialValue, '"hello; world"');
});

test('a persist() default containing a semicolon inside its string parses', () => {
	const script = "let theme = persist('theme', 'a; b');";
	const [declaration] = scanState(script);
	assert.equal(declaration.isPersistent, true);
	assert.equal(declaration.storageKey, 'theme');
	assert.equal(declaration.defaultValue, "'a; b'");
	const span = script.slice(declaration.initialValueStart, declaration.initialValueEnd);
	assert.equal(span, "persist('theme', 'a; b')");
});

test('for-header declarations keep their historical scan shape', () => {
	// A for-loop's `let i = 0` sits in code context (inside the header's
	// brackets) and has always been scanned; the lexical walk ends its
	// initializer at the header's own semicolon, as the plain-text scan did.
	const script = 'for (let i = 0; i < items.length; i += 1) { total += i; }';
	const [declaration] = scanState(script);
	assert.equal(declaration.name, 'i');
	assert.equal(declaration.initialValue, '0');
});

test('a regex initializer containing a semicolon keeps its full value', () => {
	const script = "const pattern = /a;b/;";
	const [declaration] = scanState(script);
	assert.equal(declaration.initialValue, '/a;b/');
});

// Issue #103: the scan answered "is this match code?" with a fresh lexical
// walk from offset 0 per match, so compile time grew with the square of the
// script. A resumable walker answers every question in one forward pass; it
// must report exactly the stack a fresh walk would at every offset.

// Scripts chosen to put walk boundaries in awkward places: escapes whose
// second character is the target, two-character openers (`//`, `/*`, `*/`,
// `${`) straddling it, regex character classes holding `/` and quotes,
// nested template interpolation, CRLF, and Unicode whitespace that decides
// the regex-vs-division heuristic.
const WALKER_SCRIPTS = [
	"let a = 'it\\'s'; let b = \"q\\\"\"; let c = `t\\`${ `in${x}` }`;",
	'let r = /[/"\']/g; let d = x / 2 / y; const s = /a\\/b/;',
	'// line comment with let x = 1;\r\n/* block\r\n let y = 2; */ let z = 3;',
	'function f() { return { a: [1, (2)] }; } let after = 1;',
	'x / 2 /  let y = 1; /re/.test(s);',
	'let t = `${ { a: `${ "}" }` } }`; let u = `\\${notInterp}`;',
	'unterminated = "open string',
	'let tail = 1; \\'
];

test('a resumable walker matches a fresh walk at every offset', () => {
	for (const source of WALKER_SCRIPTS) {
		const walker = createLexicalWalker(source);
		for (let index = 0; index <= source.length; index += 1) {
			const resumed = [...walker.advanceTo(index)];
			assert.deepEqual(resumed, lexicalModesBefore(source, index), `${JSON.stringify(source)} at ${index}`);
		}
	}
});

test('a resumable walker matches a fresh walk at sparse ascending offsets', () => {
	// Real callers jump between regex matches, so the walker often stops past
	// a target (inside an escape or a two-character opener) and the next
	// target is already covered. Every stride exercises a different landing.
	for (const source of WALKER_SCRIPTS) {
		for (let stride = 2; stride <= 7; stride += 1) {
			for (let offset = 0; offset < stride; offset += 1) {
				const walker = createLexicalWalker(source);
				for (let index = offset; index <= source.length; index += stride) {
					assert.deepEqual([...walker.advanceTo(index)], lexicalModesBefore(source, index),
						`${JSON.stringify(source)} at ${index} (stride ${stride})`);
				}
			}
		}
	}
});

test('a resumable walker accepts a repeated offset and refuses to move backwards', () => {
	const walker = createLexicalWalker('let a = "x"; let b = 2;');
	assert.deepEqual([...walker.advanceTo(9)], ['"']);
	assert.deepEqual([...walker.advanceTo(9)], ['"']);
	assert.throws(() => walker.advanceTo(3), RangeError);
	// Past the end of the source is the end-of-source state, not an error.
	assert.deepEqual([...walker.advanceTo(1000)], []);
});

test('Unicode whitespace keeps its meaning in the regex-vs-division heuristic', () => {
	// The walker skips whitespace with an ASCII fast path; above ASCII it must
	// still agree with /\s/. U+00A0 and U+2028 are whitespace, so the `/`
	// after them follows `x` and is division, which leaves `let y` in code. A
	// non-whitespace character above ASCII (U+00E9) is an operand character
	// that is not an identifier character under the heuristic, so the `/`
	// after it opens a regex literal and hides the declaration.
	for (const space of [' ', ' ', '　', '﻿', '\v', '\f']) {
		const names = scanState(`x${space}/ 2; let y = 1; /re/;`).map(declaration => declaration.name);
		assert.deepEqual(names, ['y'], `whitespace U+${space.charCodeAt(0).toString(16)}`);
	}
	assert.deepEqual(scanState('é/ 2; let y = 1; /').map(declaration => declaration.name), []);
});

test('persist top-level checks stay aligned when textual look-alikes are skipped', () => {
	// The top-level verdict is recorded per accepted match during the forward
	// walk. A skipped look-alike between matches must not shift which verdict
	// belongs to which declaration.
	assert.throws(
		() => scanState([
			"let sample = \"let fake = persist('f', 1);\";",
			"function setup() { let inner = persist('k', 1); }"
		].join('\n')),
		/'inner' is declared inside a block or function body at 2:\d+\./
	);
	const declarations = scanState([
		'function setup() { let local = 1; }',
		"let sample = \"let fake = persist('f', 1);\";",
		"let theme = persist('theme', 'dark');"
	].join('\n'));
	assert.deepEqual(declarations.map(declaration => declaration.name), ['local', 'sample', 'theme', 'setup']);
	assert.equal(declarations.find(declaration => declaration.name === 'theme').isPersistent, true);
});

test('a nested persist() after a quoted look-alike is still found', () => {
	assert.throws(
		() => scanState("let a = persist('a', ['persist(', persist('b', 1)]);"),
		/persist\(\) cannot be nested inside another persist\(\) default at 1:35\./
	);
});

test('the state scan is linear in script size', () => {
	// Before issue #103 four times the declarations cost about sixteen times
	// the time. The bound is generous (a linear scan costs about four times)
	// so machine noise cannot fail it, while a quadratic walk always would.
	const scriptOf = (count) => Array.from({ length: count }, (_, index) =>
		`function f${index}(x) { items.push(x); if (x) { items = items; } }\nlet v${index} = "s;" + ${index};`
	).join('\n');
	const fastest = (script) => {
		let best = Infinity;
		for (let run = 0; run < 5; run += 1) {
			const start = performance.now();
			scanState(script);
			best = Math.min(best, performance.now() - start);
		}
		return best;
	};
	const small = scriptOf(2000);
	const large = scriptOf(8000);
	fastest(small);
	const ratio = fastest(large) / Math.max(fastest(small), 0.5);
	assert.ok(ratio < 8, `4× the declarations took ${ratio.toFixed(1)}× the time`);
});

test('the state scan is linear for semicolon-free declaration shapes', () => {
	// Review follow-up to issue #103. Each shape below leaves no top-level
	// `;` after a declaration, so every initializer walk ran to the end of
	// the script (or, with no `;` at all, the declaration regex did): still
	// quadratic after the first fix. The trailing `let ready = true;` makes
	// the walks end at a distant semicolon instead of the end of the script.
	const shapes = {
		'arrow handlers': (index) => `const f${index} = () => { count += 1; }`,
		'arrow handlers with a trailing semicolon': (index) => `const f${index} = () => { count += 1; }`,
		'string semicolons': (index) => `const a${index} = "&amp;"`,
		'no semicolons at all': (index) => `let v${index} = ${index}`
	};
	const fastest = (script) => {
		let best = Infinity;
		for (let run = 0; run < 5; run += 1) {
			const start = performance.now();
			scanState(script);
			best = Math.min(best, performance.now() - start);
		}
		return best;
	};
	for (const [name, line] of Object.entries(shapes)) {
		const tail = name.endsWith('trailing semicolon') ? '\nlet ready = true;' : '';
		const scriptOf = (count) => 'let count = 0\n' + Array.from({ length: count }, (_, index) => line(index)).join('\n') + tail;
		const small = scriptOf(2000);
		const large = scriptOf(8000);
		fastest(small);
		const ratio = fastest(large) / Math.max(fastest(small), 0.5);
		assert.ok(ratio < 8, `${name}: 4× the declarations took ${ratio.toFixed(1)}× the time`);
	}
});

test('semicolon-free declarations keep their historical initializer text', () => {
	// The shared walk must report exactly what a walk of its own would: with
	// no `;` after them, initializers end at the regex's first raw `;`, or,
	// when a top-level `;` follows later, at that distant `;`.
	const declarations = scanState([
		'const f = () => { count += 1; }',
		'const g = () => { count += 2; }',
		'let ready = true;'
	].join('\n'));
	assert.deepEqual(declarations.map(declaration => [declaration.name, declaration.initialValue]), [
		['f', '() => { count += 1; }\nconst g = () => { count += 2; }\nlet ready = true'],
		['g', '() => { count += 2; }\nlet ready = true'],
		['ready', 'true']
	]);
	const unterminated = scanState('const f = () => { count += 1; }\nconst g = () => { count += 2; }');
	assert.deepEqual(unterminated.map(declaration => declaration.initialValue), ['() => { count += 1', '() => { count += 2']);
	assert.deepEqual(scanState('let a = 1\nlet b = 2').map(declaration => declaration.name), []);
});
