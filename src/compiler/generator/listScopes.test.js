const assert = require('node:assert/strict');
const test = require('node:test');
const { assignNodeIds } = require('../analyzer/idAssigner');
const { analyzeDependencies } = require('../analyzer/dependencyAnalyzer');
const { parseComponent } = require('../parser');
const { CodeBuilder } = require('./codeBuilder');
const {
  createListEmitter,
  describeList,
  collectionRoot,
  listDropSource,
  itemComponentParts,
  itemComponentMountLines,
  removeRecordSource
} = require('./listScopes');

const firstEach = (source) => assignNodeIds(analyzeDependencies(parseComponent(source))).template
  .children.find((node) => node.type === 'Element').children[0];

test('describeList validates the item root and reports what items own', () => {
  const shape = describeList(firstEach('<script>let xs = []; function go() {}</script><ul>{#each xs as x}\n  <li>{#if x}<b on:click={go}>a</b>{/if}</li>\n{/each}</ul>'));
  assert.equal(shape.itemRoot.name, 'li', 'whitespace around the root is ignored');
  assert.deepEqual([shape.hasListeners, shape.hasComponents, shape.hasBlocks, shape.ownsScope], [true, false, true, true]);
  const plain = describeList(firstEach('<script>let xs = [];</script><ul>{#each xs as x}<li>{x}</li>{/each}</ul>'));
  assert.equal(plain.ownsScope, false);
  for (const body of ['<li>a</li><li>b</li>', '{#if xs}<li>a</li>{/if}', 'text', '']) {
    assert.throws(() => describeList(firstEach(`<script>let xs = [];</script><ul>{#each xs as x}${body}{/each}</ul>`)), (error) => error.code === 'WIZZ-G003', body);
  }
});

test('collectionRoot names the identifier a member path depends on', () => {
  assert.equal(collectionRoot({ collection: 'items' }), 'items');
  assert.equal(collectionRoot({ collection: 'store.lists.items' }), 'store');
});

test('listDropSource releases records only when they own something or sit in a branch', () => {
  const shape = (ownsScope, hasComponents = false) => ({ ownsScope, hasComponents });
  assert.equal(listDropSource('__wizzRecords_1', 'p', shape(false), false), null);
  assert.equal(listDropSource('__wizzRecords_1', 'p', shape(true), false),
    '(__wizzDetach) => { __wizzRecords_1.forEach((__wizzRecord) => { for (const __wizzDropItem of __wizzRecord.drop) __wizzDropItem(); }); __wizzRecords_1.clear(); }');
  assert.equal(listDropSource('__wizzRecords_1', 'p', shape(false), true),
    '(__wizzDetach) => { __wizzRecords_1.forEach((__wizzRecord) => { if (__wizzDetach) p.removeChild(__wizzRecord.node); }); __wizzRecords_1.clear(); }');
  // A destroyed fresh child already removed its own root.
  assert.match(listDropSource('__wizzRecords_1', 'p', shape(true, true), true), /if \(__wizzDetach && __wizzRecord\.node\.parentNode === p\) p\.removeChild/);
});

test('removeRecordSource runs disposers first only when a child may have removed the root', () => {
  assert.equal(removeRecordSource('p', false, false), 'p.removeChild(__wizzRecord.node);');
  assert.match(removeRecordSource('p', true, false), /^p\.removeChild\(__wizzRecord\.node\); for/);
  assert.match(removeRecordSource('p', true, true), /^for .*; if \(__wizzRecord\.node\.parentNode === p\) p\.removeChild/);
});

test('item component parts refuse prototype prop names and on:, and accept children', () => {
  const tag = (attributes, children = []) => ({ type: 'Element', name: 'Row', componentId: 2, attributes, children });
  assert.throws(() => itemComponentParts(tag([{ name: '__proto__', value: 'x', dynamic: true }])), (error) => error.code === 'WIZZ-G007');
  // Children are slot content (WIZZ-G008 retired); the parts are unchanged.
  assert.equal(itemComponentParts(tag([], [{ type: 'Text', value: 'x' }])).propsSource, '{}');
  assert.throws(() => itemComponentParts(tag([{ name: 'on:click', value: 'go' }])), (error) => error.code === 'WIZZ-G011');
  assert.throws(() => itemComponentParts({ ...tag([]), componentId: null }), (error) => error.code === 'WIZZ-G009');
  const parts = itemComponentParts(tag([{ name: 'item', value: 'x', dynamic: true }, { name: 'label', value: 'a' }]));
  assert.equal(parts.propsSource, '{ "item": x, "label": "a" }');
  assert.equal(parts.setPropsSource, 'if (__wizzChild_2 && __wizzChild_2.setProps) __wizzChild_2.setProps({ "item": x });');
  assert.equal(itemComponentParts(tag([{ name: 'label', value: 'a' }])).setPropsSource, null);
  // Only a root component repoints the record.
  assert.equal(itemComponentMountLines(tag([]), 'ph', parts, false).some((line) => line.includes('__wizzRecord.node')), false);
  assert.equal(itemComponentMountLines(tag([]), 'ph', parts, true).some((line) => line.includes('__wizzRecord.node = ph.previousSibling')), true);
});

test('the emitter numbers every nested name from one counter, so names never collide', () => {
  let id = 10;
  const lists = createListEmitter({ importedComponents: new Set(), handlerSources: new WeakMap(), nextId: () => ++id });
  const builder = new CodeBuilder();
  const each = firstEach('<script>let xs = [];</script><ul>{#each xs as x}<li>{#if x.a}<b>{x.b}</b>{/if}{#each x.ys as y}<i>{#if y}{y}{/if}</i>{/each}</li>{/each}</ul>');
  const list = lists.emitListFunctions(builder, each, { id: 1, parentSource: 'p', anchorSource: 'a' });
  const source = builder.generate();
  assert.deepEqual([list.recordsName, list.createName, list.updateName], ['__wizzRecords_1', '__wizzCreateItem_1', '__wizzUpdateList_1']);
  // Every numbered name is declared once: makers repeat only their fixed
  // locals (__wizzLists, __wizzDrop, ...), which carry no number.
  const numbered = [...source.matchAll(/(?:const|let|function) (__wizz[A-Za-z]+_[\d_]+)\b/g)].map((match) => match[1]);
  assert.equal(new Set(numbered).size, numbered.length, numbered.join(','));
  // The generated code parses.
  assert.doesNotThrow(() => new Function('p', 'a', '__wizzIfBlock', '__wizzOn', source));
});

test('a nested list reads the outer item and its rows defer child mounts to the outer item', () => {
  let id = 0;
  const lists = createListEmitter({ importedComponents: new Set(['Row']), handlerSources: new WeakMap(), nextId: () => ++id });
  const builder = new CodeBuilder();
  const each = firstEach('<script>\nimport Row from "./Row.wizz";\nlet xs = [];\n</script><ul>{#each xs as x}<li>{#each x.ys as y}<Row y={y} />{/each}</li>{/each}</ul>');
  lists.emitListFunctions(builder, each, { id: 100, parentSource: 'p', anchorSource: 'a' });
  const source = builder.generate();
  // The outer item takes the mounts array because a row deep inside it has a child.
  assert.match(source, /function __wizzCreateItem_100\(x, __wizzMounts\) \{/);
  assert.match(source, /__wizzUpdateList_\d+\(x\.ys, __wizzMounts\);/);
  assert.match(source, /x = __wizzItem;\n\s+__wizzUpdateList_\d+\(x\.ys\);/);
});
