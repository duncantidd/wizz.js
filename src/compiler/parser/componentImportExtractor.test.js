const assert = require('node:assert/strict');
const test = require('node:test');
const { extractComponentImports } = require('./componentImportExtractor');

test('extracts default .wizz imports while preserving component logic', () => {
  const result = extractComponentImports(`
    import Counter from './components/Counter.wizz';
    import Card from "./Card.wizz";
    let count = 0;
  `);

  assert.deepEqual(result.imports, [
    { name: 'Counter', source: './components/Counter.wizz' },
    { name: 'Card', source: './Card.wizz' }
  ]);
  assert.match(result.script, /let count = 0;/);
  assert.doesNotMatch(result.script, /import/);
});

test('leaves unsupported JavaScript imports in the component script', () => {
  const result = extractComponentImports("import { helper } from './helper.js';");

  assert.deepEqual(result.imports, []);
  assert.equal(result.script, "import { helper } from './helper.js';");
});

// Issue #128: the line regex hoisted import-shaped lines found inside
// template literals, strings, and comments. Only code-context imports are
// lifted now; everything else stays in the script byte for byte.

const ISSUE_SAMPLE = [
  '  import TopNav from "../../components/TopNav.wizz";',
  '',
  '  const sample = `<script>',
  '  import TopNav from "./components/TopNav.wizz";',
  '<\\/script>`;'
].join('\n');

test('an import inside a template literal is left in the script (issue #128 repro)', () => {
  const result = extractComponentImports(ISSUE_SAMPLE);
  assert.deepEqual(result.imports, [{ name: 'TopNav', source: '../../components/TopNav.wizz' }]);
  assert.ok(result.script.includes('const sample = `<script>\n  import TopNav from "./components/TopNav.wizz";\n<\\/script>`;'));
  assert.ok(!result.script.includes('../../components/TopNav.wizz'));
});

test('import-shaped text in comments and strings is not lifted', () => {
  const script = [
    '// import LineComment from "./LineComment.wizz";',
    '/*',
    'import BlockComment from "./BlockComment.wizz";',
    '*/',
    "const single = 'a\\",
    "import Continued from './Continued.wizz';",
    "';",
    'import Real from "./Real.wizz";'
  ].join('\n');
  const result = extractComponentImports(script);
  assert.deepEqual(result.imports, [{ name: 'Real', source: './Real.wizz' }]);
  for (const name of ['LineComment', 'BlockComment', 'Continued']) {
    assert.ok(result.script.includes(`import ${name} from`), name);
  }
  assert.ok(!result.script.includes('import Real'));
});

test('template literals with escaped backticks and nested interpolations stay closed', () => {
  const script = [
    'const a = `escaped \\` tick',
    'import InA from "./InA.wizz";',
    '`;',
    'const b = `${ `inner ${ "}" } \\`` }',
    'import InB from "./InB.wizz";',
    '`;',
    'import After from "./After.wizz";'
  ].join('\n');
  const result = extractComponentImports(script);
  assert.deepEqual(result.imports.map(entry => entry.name), ['After']);
  assert.ok(result.script.includes('import InA from'));
  assert.ok(result.script.includes('import InB from'));
});

test('a // inside a string does not start a comment that hides the next import', () => {
  const script = "const url = 'https://example.com';\nimport Card from './Card.wizz';";
  assert.deepEqual(extractComponentImports(script).imports, [{ name: 'Card', source: './Card.wizz' }]);
});

test('an import after a multi-line template literal is lifted', () => {
  const script = [
    'const page = `',
    '  line one',
    '  line two',
    '`;',
    'import Footer from "./Footer.wizz";',
    'let after = 1;'
  ].join('\n');
  const result = extractComponentImports(script);
  assert.deepEqual(result.imports, [{ name: 'Footer', source: './Footer.wizz' }]);
  assert.ok(result.script.includes('let after = 1;'));
});

test('CRLF line endings are handled in code and inside templates', () => {
  const script = [
    'import Nav from "./Nav.wizz";',
    'const sample = `',
    'import Nav from "./Other.wizz";',
    '`;',
    'import Card from "./Card.wizz";'
  ].join('\r\n');
  const result = extractComponentImports(script);
  assert.deepEqual(result.imports, [
    { name: 'Nav', source: './Nav.wizz' },
    { name: 'Card', source: './Card.wizz' }
  ]);
  assert.ok(result.script.includes('import Nav from "./Other.wizz";'));
});

test('an import preceded by blank lines is checked at its keyword', () => {
  // `^\s*` can start a match on an earlier blank line; the keyword's own
  // offset decides, so a real import after blank lines is still lifted.
  const result = extractComponentImports('let a = 1;\n\n\n   import Card from "./Card.wizz";\nlet b = 2;');
  assert.deepEqual(result.imports, [{ name: 'Card', source: './Card.wizz' }]);
  assert.ok(!result.script.includes('import'));
});

test('a code-context import nested in a block is still lifted, as before', () => {
  // Conservative: this always compiled to a working module, and syntax 1.x
  // keeps it compiling with the same meaning.
  const result = extractComponentImports('if (ready) {\n  import Late from "./Late.wizz";\n}');
  assert.deepEqual(result.imports, [{ name: 'Late', source: './Late.wizz' }]);
});

test('a script with no import-shaped line is returned untouched', () => {
  const script = 'const text = `no imports here`;\nlet n = 1;';
  const result = extractComponentImports(script);
  assert.deepEqual(result.imports, []);
  assert.equal(result.script, script);
});

test('a component name imported twice is WIZZ-P068 at the second import', () => {
  assert.throws(
    () => extractComponentImports('import Card from "./Card.wizz";\nlet x = 1;\n  import Card from "./Other.wizz";'),
    (error) => error.code === 'WIZZ-P068'
      && error.message === "Component 'Card' is imported more than once at 3:3; the first import is at 1:1."
  );
  // The same name from the same source is still a redeclaration.
  assert.throws(
    () => extractComponentImports('import Card from "./Card.wizz";\nimport Card from "./Card.wizz";'),
    (error) => error.code === 'WIZZ-P068'
  );
});

test('a quoted duplicate name is not a duplicate import', () => {
  // The issue's own shape: the real import and a sample in a template.
  assert.doesNotThrow(() => extractComponentImports(ISSUE_SAMPLE));
  assert.doesNotThrow(() => extractComponentImports('import Card from "./Card.wizz";\n// import Card from "./Card.wizz";'));
});

test('the shared pattern carries no state between calls', () => {
  // IMPORT_PATTERN is a module-level /g regex; a stale lastIndex from one
  // call must not make the next call miss its first import.
  extractComponentImports('let a = 1;\nimport A from "./A.wizz";');
  assert.deepEqual(extractComponentImports('import B from "./B.wizz";').imports, [{ name: 'B', source: './B.wizz' }]);
  // Nor after a call that threw part-way through its replace.
  assert.throws(() => extractComponentImports('import C from "./C.wizz";\nimport C from "./C.wizz";\nimport D from "./D.wizz";'));
  assert.deepEqual(extractComponentImports('import E from "./E.wizz";').imports, [{ name: 'E', source: './E.wizz' }]);
});