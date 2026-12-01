const assert = require('node:assert/strict');
const test = require('node:test');
const { eventListenerParts, buildComponentPropsSource } = require('./templateParts');
const domGenerator = require('./domGenerator');

test('eventListenerParts validates the event name and handler and prefers the instrumented source', () => {
  const attribute = { name: 'on:click', value: 'go' };
  assert.deepEqual(eventListenerParts(attribute, new WeakMap()), { eventName: 'click', handler: 'go' });
  assert.deepEqual(eventListenerParts(attribute, new WeakMap([[attribute, 'wrapped(go)']])), { eventName: 'click', handler: 'wrapped(go)' });
  assert.throws(() => eventListenerParts({ name: 'on:my-event', value: 'go' }, new WeakMap()), (error) => error.code === 'WIZZ-G013');
  assert.throws(() => eventListenerParts({ name: 'on:click', value: '  ' }, new WeakMap()), (error) => error.code === 'WIZZ-G012');
  assert.throws(() => eventListenerParts({ name: 'on:click', value: null }, new WeakMap()), (error) => error.code === 'WIZZ-G012');
});

test('buildComponentPropsSource quotes every prop name and refuses __proto__ and on:', () => {
  const tag = (attributes) => ({ name: 'Card', attributes });
  assert.equal(buildComponentPropsSource(tag([])), '{}');
  assert.equal(
    buildComponentPropsSource(tag([{ name: 'label', value: 'a"b' }, { name: 'open', value: null }, { name: 'item', value: 'x', dynamic: true }])),
    '{ "label": "a\\"b", "open": true, "item": x }'
  );
  // `constructor` is an ordinary quoted key in an object literal; only
  // `__proto__` changes the literal's prototype.
  assert.equal(buildComponentPropsSource(tag([{ name: 'constructor', value: 'c' }])), '{ "constructor": "c" }');
  assert.throws(() => buildComponentPropsSource(tag([{ name: '__proto__', value: 'x' }])), (error) => error.code === 'WIZZ-G007');
  assert.throws(() => buildComponentPropsSource(tag([{ name: 'on:click', value: 'go' }])), (error) => error.code === 'WIZZ-G011');
});

test('domGenerator re-exports the moved helpers unchanged', () => {
  assert.equal(domGenerator.eventListenerParts, eventListenerParts);
  assert.equal(domGenerator.buildComponentPropsSource, buildComponentPropsSource);
});
