const assert = require('node:assert/strict');
const test = require('node:test');
const { scanState } = require('../parser/stateScanner');
const { rewritePersistInitializers } = require('./persistInitializer');

const clientReplacement = (declaration) =>
  `__wizzPersistRead(${JSON.stringify(declaration.storageKey)}, (${declaration.defaultValue}))`;
const serverReplacement = (declaration) => `(${declaration.defaultValue})`;

test('replaces persistent initializers by their recorded spans', () => {
  const rawScript = "let theme = persist('theme', 'light');\nlet count = 0;";
  const declarations = scanState(rawScript);

  const client = rewritePersistInitializers(rawScript, declarations, clientReplacement);
  assert.equal(client, 'let theme = __wizzPersistRead("theme", (\'light\'));\nlet count = 0;');

  const server = rewritePersistInitializers(rawScript, declarations, serverReplacement);
  assert.equal(server, "let theme = ('light');\nlet count = 0;");
});

test('rewrites multiple persistent declarations including later lines', () => {
  const rawScript = "let count = 0;\nlet theme = persist('theme', 'light');\nlet volume = persist('vol', 5);";
  const declarations = scanState(rawScript);

  const server = rewritePersistInitializers(rawScript, declarations, serverReplacement);
  assert.equal(server, 'let count = 0;\nlet theme = (\'light\');\nlet volume = (5);');
});

test('spans defeat look-alike persist text in comments and strings', () => {
  const rawScript = [
    "// persist('decoy', 'decoy') in a comment",
    "const note = \"persist('decoy2', 0)\";",
    "let theme = persist('theme', 'light');"
  ].join('\n');
  const declarations = scanState(rawScript);

  const server = rewritePersistInitializers(rawScript, declarations, serverReplacement);
  assert.equal(
    server,
    [
      "// persist('decoy', 'decoy') in a comment",
      'const note = "persist(\'decoy2\', 0)";',
      "let theme = ('light');"
    ].join('\n')
  );
});

test('returns the script untouched when nothing is persistent', () => {
  const rawScript = 'let count = 0;';
  assert.equal(rewritePersistInitializers(rawScript, scanState(rawScript), serverReplacement), rawScript);
  assert.equal(rewritePersistInitializers(rawScript, [], serverReplacement), rawScript);
  assert.equal(rewritePersistInitializers('', [], serverReplacement), '');
});

test('throws when a recorded span no longer points at a persist marker', () => {
  // Simulates compiler-internal drift: a span from a different script.
  const declarations = scanState("let theme = persist('theme', 'light');");
  assert.throws(
    () => rewritePersistInitializers('let other = 1;', declarations, serverReplacement),
    /Persistent initializer span no longer points at a persist\(\) marker/
  );
});

test('rewrites many markers in one forward pass, in source order', () => {
  // Issue #103: the rewrite is stitched in one pass instead of splicing the
  // whole script per marker. Declarations arrive in any order.
  const lines = Array.from({ length: 300 }, (_, index) => `let p${index} = persist('k${index}', ${index});`);
  const rawScript = lines.join('\n');
  const declarations = scanState(rawScript).reverse();
  const server = rewritePersistInitializers(rawScript, declarations, serverReplacement);
  assert.equal(server, lines.map((_, index) => `let p${index} = (${index});`).join('\n'));
});

test('drift is reported for the last span first, as the back-to-front splice did', () => {
  const rawScript = "let a = persist('a', 1);\nlet b = persist('b', 2);";
  const declarations = scanState(rawScript);
  // Both spans drift; the message quotes the later one.
  assert.throws(
    () => rewritePersistInitializers('x'.repeat(10) + '\n' + 'y'.repeat(40), declarations, serverReplacement),
    (error) => error.code === 'WIZZ-G024' && error.message.includes('"yyy')
  );
});

test('overlapping spans are drift, never a silent splice', () => {
  // Valid scans never produce them (a nested marker is WIZZ-P051); a
  // compiler bug that did would otherwise splice text twice.
  const rawScript = "let a = persist('a', persist('b', 1));";
  const outer = { isPersistent: true, storageKey: 'a', defaultValue: '0', initialValueStart: 8, initialValueEnd: 37 };
  const inner = { isPersistent: true, storageKey: 'b', defaultValue: '1', initialValueStart: 21, initialValueEnd: 36 };
  assert.equal(rawScript.slice(inner.initialValueStart, inner.initialValueEnd), "persist('b', 1)");
  assert.throws(
    () => rewritePersistInitializers(rawScript, [outer, inner], serverReplacement),
    (error) => error.code === 'WIZZ-G024'
  );
});
