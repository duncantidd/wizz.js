// src/compiler/generator/listScopes.js
//
// List scopes: the client-side code for `{#each}` blocks and everything
// nested inside their items.
//
// Both client targets build list items from this one emitter: create()
// (domGenerator) for every list, and the hydration walk for items the client
// adds after adoption. An item is a record:
//
//   { node, drop?, update(item) }
//
//   - `node`   the item's root, which the list moves and removes.
//   - `drop`   disposers for what the item owns: listeners, child component
//              instances, and the `{#if}` blocks and `{#each}` lists nested
//              inside it. Present when the item owns any of those.
//   - `update` rebinds the item variable and re-renders the item: text,
//              attributes, child props, nested blocks and nested lists.
//
// Blocks nested inside an item belong to the item, not to the component:
//
//   - A nested `{#if}` runs on the shared __wizzIfBlock helper with branch
//     makers declared inside the item's create function, so they close over
//     the item variable. Its test is re-evaluated on every item update,
//     whatever its dependencies: the item may have changed under it.
//   - A nested `{#each}` gets its own records map, create and update
//     functions inside the item, so every row owns its own inner list. Its
//     collection is re-read on every item update.
//
// Items re-render when their list updates, which top-level lists do when
// their collection is assigned (the existing row contract), so nested blocks
// follow the same rule. Branch scopes inside items have the record shape in
// blockScopes.js; their `lists` updaters ignore the changed set.
//
// The `__wizz` prefix keeps every generated local clear of author names: an
// item variable and the expressions that read it share these scopes.
const { CODES, compilerDiagnostic } = require('../diagnostics.js');
const { attributeWriteSource } = require('./attributePolicy');
const { eachHasListeners, eachHasComponents, eachHasBlocks, isEventAttribute } = require('./blockScopes');
const { eventListenerParts, buildComponentPropsSource } = require('./templateParts');

/**
 * Validates an each block's body and describes what its items own.
 * @param {Object} eachNode - The EachBlock.
 * @returns {{itemRoot: Object, hasListeners: boolean, hasComponents: boolean,
 *   hasBlocks: boolean, ownsScope: boolean}} `ownsScope` reports that records
 *   carry a `drop` array; `hasComponents` that items defer child mounts.
 */
function describeList(eachNode) {
  const contentNodes = eachNode.children.filter((child) => child.type !== 'Text' || child.value.trim() !== '');
  if (contentNodes.length !== 1 || contentNodes[0].type !== 'Element') {
    throw compilerDiagnostic(CODES.generator.eachRootCount, 'Each blocks must contain exactly one root element.');
  }
  const hasListeners = eachHasListeners(eachNode);
  const hasComponents = eachHasComponents(eachNode);
  const hasBlocks = eachHasBlocks(eachNode);
  return {
    itemRoot: contentNodes[0],
    hasListeners,
    hasComponents,
    hasBlocks,
    ownsScope: hasListeners || hasComponents || hasBlocks
  };
}

/**
 * The changed-set flag that re-renders a top-level list: the root identifier
 * of its collection path (`todos` for `todos`, `store` for `store.items`).
 */
const collectionRoot = (eachNode) => eachNode.collection.split('.')[0];

/**
 * Reports whether a component tag passes slot content, or a <wizz:slot> has
 * fallback content: any child that is not formatting whitespace.
 * Whitespace-only content counts as none, so the child shows its fallback.
 */
const hasSlotContent = (node) => (node.children || []).some((child) => child.type !== 'Text' || child.value.trim() !== '');

/**
 * Validates a component tag rendered inside an each item and returns what the
 * list generators emit for it. The child instance lives in a variable local
 * to the item (or to the item's branch), not in a factory-scope reference:
 * every row has its own. update() hands it every dynamic prop through
 * setProps(), whose Object.is check skips unchanged values, so a row whose
 * props did not change does not re-render. A child that declares no props has
 * no setProps() (the parent compiles without seeing the child), so the call
 * is guarded: undeclared attributes are ignored, as the component-tag
 * contract says.
 * @param {Object} node - The component tag.
 * @returns {{propsSource: string, childVar: string, setPropsSource: string|null}}
 */
function itemComponentParts(node) {
  if (node.componentId == null) {
    throw compilerDiagnostic(CODES.generator.missingComponentId, `Component <${node.name}> is missing its componentId; run the analyzer before generation.`);
  }
  // Validates prop names (no `__proto__`) and rejects `on:` before any of
  // the names below are spliced into an object literal.
  const propsSource = buildComponentPropsSource(node);
  const childVar = `__wizzChild_${node.componentId}`;
  const dynamic = (node.attributes || []).filter((attribute) => attribute.dynamic);
  const setPropsSource = dynamic.length === 0
    ? null
    : `if (${childVar} && ${childVar}.setProps) ${childVar}.setProps({ ${dynamic.map((attribute) => `${JSON.stringify(attribute.name)}: ${attribute.value}`).join(', ')} });`;
  return { propsSource, childVar, setPropsSource };
}

/**
 * Lines of the deferred mount for a component inside an each item. The
 * placeholder holds the tag's position until the item is attached; the child
 * then inserts its root before it, the placeholder leaves, and the owning
 * scope's `drop` array takes ownership of the instance. A component that is
 * the item's root becomes the record's node, so keyed moves and removals act
 * on the child's own root. mountComponent inserts the root synchronously
 * before its anchor, so the anchor's previous sibling is that root.
 * @param {Object} node - The component tag.
 * @param {string} placeholderVar - The placeholder text node variable.
 * @param {ReturnType<typeof itemComponentParts>} parts - From itemComponentParts.
 * @param {boolean} isRoot - Whether the tag is the item's root.
 * @param {string|null} [slotSource] - The slot object passed as the child's
 *   fourth argument, when the tag has slot content.
 * @returns {string[]} Source lines, unindented.
 */
function itemComponentMountLines(node, placeholderVar, parts, isRoot, slotSource = null) {
  return [
    '__wizzMounts.push(() => {',
    `  const __wizzMountParent = ${placeholderVar}.parentNode;`,
    `  ${parts.childVar} = ${node.name}(__wizzMountParent, ${parts.propsSource}, ${placeholderVar}${slotSource ? `, ${slotSource}` : ''});`,
    ...(isRoot ? [`  __wizzRecord.node = ${placeholderVar}.previousSibling;`] : []),
    `  __wizzMountParent.removeChild(${placeholderVar});`,
    `  __wizzDrop.push(() => ${parts.childVar}.destroy());`,
    '});'
  ];
}

/**
 * Source that drops one removed record. Records with children run their
 * disposers first: a freshly mounted child's destroy() removes its own root,
 * while an adopted (hydrated) child leaves it in place, so the node is
 * removed only if it is still attached to the list's parent.
 * @param {string} parentSource - The list parent expression.
 * @param {boolean} ownsScope - Whether records carry a `drop` array.
 * @param {boolean} hasComponents - Whether items render component tags.
 * @returns {string} Statements for a `__wizzRecord` in scope.
 */
function removeRecordSource(parentSource, ownsScope, hasComponents) {
  if (hasComponents) {
    return `for (const __wizzDropItem of __wizzRecord.drop) __wizzDropItem(); if (__wizzRecord.node.parentNode === ${parentSource}) ${parentSource}.removeChild(__wizzRecord.node);`;
  }
  return ownsScope
    ? `${parentSource}.removeChild(__wizzRecord.node); for (const __wizzDropItem of __wizzRecord.drop) __wizzDropItem();`
    : `${parentSource}.removeChild(__wizzRecord.node);`;
}

/**
 * Source of the disposer that releases a list's live records when its owning
 * scope drops: their listeners, children, and nested blocks always, and
 * their nodes when the list sits directly in a replaced branch (`top`).
 * Deeper lists leave the DOM with the element that holds them, and a list
 * whose records own nothing needs no disposer at all (null).
 * @param {string} recordsName - The records map variable.
 * @param {string} parentSource - The list parent expression.
 * @param {ReturnType<typeof describeList>} shape - From describeList.
 * @param {boolean} top - Whether the list sits directly in a branch.
 * @returns {string|null} An arrow function source, or null.
 */
function listDropSource(recordsName, parentSource, shape, top) {
  if (!shape.ownsScope && !top) return null;
  const parts = [];
  if (shape.ownsScope) parts.push('for (const __wizzDropItem of __wizzRecord.drop) __wizzDropItem();');
  if (top) {
    parts.push(shape.hasComponents
      ? `if (__wizzDetach && __wizzRecord.node.parentNode === ${parentSource}) ${parentSource}.removeChild(__wizzRecord.node);`
      : `if (__wizzDetach) ${parentSource}.removeChild(__wizzRecord.node);`);
  }
  return `(__wizzDetach) => { ${recordsName}.forEach((__wizzRecord) => { ${parts.join(' ')} }); ${recordsName}.clear(); }`;
}

/**
 * Creates the list emitter for one generated function.
 * @param {Object} options
 * @param {Set<string>} options.importedComponents - Imported component names.
 * @param {WeakMap<Object, string>} options.handlerSources - Instrumented `on:`
 *   handler sources keyed by attribute.
 * @param {() => number} options.nextId - Hands out ids unique within the
 *   generated function, so nested names never collide.
 */
function createListEmitter({ importedComponents, handlerSources, nextId }) {
  const isComponent = (node) => node.type === 'Element' && importedComponents.has(node.name);

  /**
   * Emits the record literal's tail: the `drop` array and update(). Shared
   * with the hydration walk's adopted records, which collect `updates` the
   * same way.
   */
  function emitRecordMembers(builder, eachNode, shape, updates) {
    if (shape.ownsScope) {
      // Handlers, branch makers, nested lists and deferred child mounts close
      // over the item parameter, so an update rebinds it: a keyed item
      // replaced by a new object must not leave them reading the old one.
      builder.add('drop: __wizzDrop,')
        .add('update(__wizzItem) {').indent()
        .add(`${eachNode.item} = __wizzItem;`);
    } else {
      builder.add(`update(${eachNode.item}) {`).indent();
    }
    updates.forEach((line) => builder.add(line));
    builder.dedent().add('}');
  }

  // Attaches a created node. A branch's own top-level nodes go in front of the
  // block anchor and are tracked for removal; everything else is appended.
  function attach(builder, parentVar, varName, top, track = true) {
    if (!top) {
      builder.add(`${parentVar}.appendChild(${varName});`);
      return;
    }
    builder.add(`${parentVar}.insertBefore(${varName}, __wizzAnchor);`);
    if (track) builder.add(`__wizzNodes.push(${varName});`);
  }

  /**
   * Emits one node of an item (or of a branch inside an item) and returns its
   * variable. `scope.updates` collects the statements the owning update runs;
   * `scope.mounts` names the deferred-mount array in scope (null inside an
   * item without children); `scope.itemRoot` is the item's root node.
   */
  function emitItemNode(builder, node, parentVar, top, scope) {
    if (isComponent(node)) {
      const varName = `__wizzNode_${nextId()}`;
      const parts = itemComponentParts(node);
      builder.add(`const ${varName} = document.createTextNode("");`)
        .add(`let ${parts.childVar} = null;`);
      // The placeholder is never tracked: the mount removes it, and a fresh
      // child's destroy() removes its own root.
      if (parentVar) attach(builder, parentVar, varName, top, false);
      const slotSource = hasSlotContent(node) ? emitItemSlot(builder, node, scope) : null;
      itemComponentMountLines(node, varName, parts, node === scope.itemRoot, slotSource).forEach((line) => builder.add(line));
      if (parts.setPropsSource) scope.updates.push(parts.setPropsSource);
      return varName;
    }
    if (node.type === 'Element') {
      const varName = `__wizzNode_${nextId()}`;
      builder.add(`const ${varName} = document.createElement(${JSON.stringify(node.name)});`);
      for (const attribute of node.attributes || []) {
        if (attribute.dynamic) {
          const write = attributeWriteSource(varName, attribute.name, attribute.value, { bind: attribute.bind });
          builder.add(write);
          scope.updates.push(write);
        } else if (isEventAttribute(attribute)) {
          // The handler expression is evaluated once per item, with the item
          // variable in scope; update() keeps that variable pointing at the
          // item's latest value.
          const { eventName, handler } = eventListenerParts(attribute, handlerSources);
          builder.add(`__wizzDrop.push(__wizzOn(${varName}, ${JSON.stringify(eventName)}, ${handler}));`);
        } else {
          builder.add(attribute.value === null
            ? `${varName}.setAttribute(${JSON.stringify(attribute.name)}, "");`
            : `${varName}.setAttribute(${JSON.stringify(attribute.name)}, ${JSON.stringify(attribute.value)});`);
        }
      }
      if (parentVar) attach(builder, parentVar, varName, top);
      (node.children || []).forEach((child) => emitItemNode(builder, child, varName, false, scope));
      return varName;
    }
    if (node.type === 'Text' || node.type === 'Expression') {
      const varName = `__wizzNode_${nextId()}`;
      if (node.type === 'Text') {
        builder.add(`const ${varName} = document.createTextNode(${JSON.stringify(node.value)});`);
      } else {
        builder.add(`const ${varName} = document.createTextNode(String(${node.value}));`);
        // The text node is written through its own variable, never through a
        // child index: nested blocks shift the positions of their siblings.
        scope.updates.push(`${varName}.nodeValue = String(${node.value});`);
      }
      if (parentVar) attach(builder, parentVar, varName, top);
      return varName;
    }
    if (node.type === 'IfBlock') {
      emitItemIf(builder, node, parentVar, top, scope);
      return null;
    }
    if (node.type === 'EachBlock') {
      emitNestedList(builder, node, parentVar, top, scope);
      return null;
    }
    // The parser produces no other node type inside an element, so this is
    // an internal invariant rather than an author diagnostic.
    throw new TypeError(`Internal: each block bodies cannot contain '${node.type}' nodes.`);
  }

  /**
   * Emits the slot object for slot content passed to a child inside an
   * item: `{ make }`, plus `adopt` when the hydration walk passes
   * `emitAdopter(holder)`, which emits the adopter and returns its name.
   * `make` builds the content with an item-local maker, so it closes over
   * the item variable, and records the scope in a holder that the item's
   * update re-renders through.
   * @returns {string} The slot object's variable.
   */
  function emitItemSlot(builder, node, scope, emitAdopter = null) {
    const id = nextId();
    const holder = `__wizzItemSlotScope_${id}`;
    const slotName = `__wizzItemSlot_${id}`;
    builder.add(`let ${holder} = null;`);
    const maker = emitItemMaker(builder, `__wizzItemSlotMake_${id}`, node.children);
    // The hydration walk's adopter for the delivered content, given the
    // holder its commit fills.
    const adoptName = emitAdopter ? emitAdopter(holder) : null;
    builder.add(`const ${slotName} = {`).indent()
      .add('make(__wizzParent, __wizzAnchor) {').indent()
      .add(`const __wizzScope = ${maker}(__wizzParent, __wizzAnchor);`)
      .add(`${holder} = __wizzScope;`)
      .add(`__wizzScope.drop.push(() => { if (${holder} === __wizzScope) ${holder} = null; });`)
      .add('return __wizzScope;')
      .dedent().add(adoptName ? '},' : '}');
    if (adoptName) builder.add(`adopt: ${adoptName}`);
    builder.dedent().add('};');
    scope.updates.push(`if (${holder}) for (const __wizzSlotUpdate of ${holder}.lists) __wizzSlotUpdate(null);`);
    return slotName;
  }

  /**
   * Emits one branch maker of an if block inside an item. It returns the
   * scope record of blockScopes.js; its `lists` entry re-renders the branch
   * on every item update.
   * @returns {string} The maker's name.
   */
  function emitItemMaker(builder, name, children) {
    builder.add(`function ${name}(__wizzParent, __wizzAnchor) {`).indent()
      .add('const __wizzLists = [];')
      .add('const __wizzDrop = [];')
      .add('const __wizzMounts = [];')
      .add('const __wizzNodes = [];');
    const scope = { updates: [], mounts: '__wizzMounts', itemRoot: null };
    children.forEach((child) => emitItemNode(builder, child, '__wizzParent', true, scope));
    emitScopeUpdater(builder, '__wizzLists', scope.updates);
    builder.add('return { lists: __wizzLists, drop: __wizzDrop, mounts: __wizzMounts, nodes: __wizzNodes };')
      .dedent().add('}');
    return name;
  }

  /** Registers a branch's update statements with its scope's `lists`. */
  function emitScopeUpdater(builder, listsSource, updates) {
    if (updates.length === 0) return;
    builder.add(`${listsSource}.push(() => {`).indent();
    updates.forEach((line) => builder.add(line));
    builder.dedent().add('});');
  }

  /**
   * Emits the makers of an if block inside an item.
   * @returns {string} The makers array source, `[alternate, consequent]`.
   */
  function emitItemMakers(builder, node, id) {
    const consequent = emitItemMaker(builder, `__wizzItemIfMake_${id}_1`, node.consequent || []);
    const alternate = node.alternate ? emitItemMaker(builder, `__wizzItemIfMake_${id}_0`, node.alternate) : 'null';
    return `[${alternate}, ${consequent}]`;
  }

  function emitItemIf(builder, node, parentVar, top, scope) {
    const id = nextId();
    const anchorName = `__wizzItemIfAnchor_${id}`;
    const blockName = `__wizzItemIf_${id}`;
    builder.add(`const ${anchorName} = document.createTextNode("");`);
    attach(builder, parentVar, anchorName, top);
    const makers = emitItemMakers(builder, node, id);
    builder.add(`const ${blockName} = __wizzIfBlock(${parentVar}, ${anchorName}, () => (${node.test}), ${makers}, -1, null);`)
      // Children of the first branch mount with the item's other children.
      .add(`${blockName}.sync(null, true, ${scope.mounts ?? 'null'});`)
      .add(`__wizzDrop.push(${blockName}.drop);`);
    scope.updates.push(`${blockName}.sync(null, true, null);`);
  }

  function emitNestedList(builder, node, parentVar, top, scope) {
    const id = nextId();
    const anchorName = `__wizzAnchor_${id}`;
    builder.add(`const ${anchorName} = document.createTextNode("");`);
    attach(builder, parentVar, anchorName, top);
    const list = emitListFunctions(builder, node, { id, parentSource: parentVar, anchorSource: anchorName });
    // The first pass defers its rows' child mounts to the item's.
    builder.add(`${list.updateName}(${node.collection}${list.shape.hasComponents && scope.mounts ? `, ${scope.mounts}` : ''});`);
    const drop = listDropSource(list.recordsName, parentVar, list.shape, top);
    if (drop) builder.add(`__wizzDrop.push(${drop});`);
    scope.updates.push(`${list.updateName}(${node.collection});`);
  }

  /**
   * Emits a list's records map, item create function, and update function.
   * @param {CodeBuilder} builder
   * @param {Object} eachNode - The EachBlock.
   * @param {{id: number, parentSource: string, anchorSource: string}} where -
   *   Names the list by id and says where its rows go: in front of the anchor
   *   in the parent. Both are read when the update runs.
   * @returns {{shape: ReturnType<typeof describeList>, recordsName: string,
   *   createName: string, updateName: string}}
   */
  function emitListFunctions(builder, eachNode, { id, parentSource, anchorSource }) {
    const shape = describeList(eachNode);
    const recordsName = `__wizzRecords_${id}`;
    const createName = `__wizzCreateItem_${id}`;
    const updateName = `__wizzUpdateList_${id}`;
    const withMounts = shape.hasComponents ? ', __wizzMounts' : '';

    builder.add(`const ${recordsName} = new Map();`)
      .add(`function ${createName}(${eachNode.item}${withMounts}) {`).indent();
    if (shape.ownsScope) builder.add('const __wizzDrop = [];');
    const scope = { updates: [], mounts: shape.hasComponents ? '__wizzMounts' : null, itemRoot: shape.itemRoot };
    const rootName = emitItemNode(builder, shape.itemRoot, null, false, scope);
    // The record is named when a root component's mount must repoint its
    // node at the child's root.
    builder.add(shape.hasComponents ? 'const __wizzRecord = {' : 'return {').indent()
      .add(`node: ${rootName},`);
    emitRecordMembers(builder, eachNode, shape, scope.updates);
    builder.dedent().add('};');
    if (shape.hasComponents) builder.add('return __wizzRecord;');
    builder.dedent().add('}');

    const keylessIndex = `__wizzIndex_${id}`;
    const removeRecord = removeRecordSource(parentSource, shape.ownsScope, shape.hasComponents);
    builder.add(`function ${updateName}(__wizzItems${withMounts}) {`).indent();
    // Without a deferred list, mounts run once this pass placed its records.
    if (shape.hasComponents) builder.add('const __wizzPendingMounts = __wizzMounts || [];');
    builder.add('const __wizzNext = new Map();')
      .add('const __wizzSeen = new Set();')
      .add(`__wizzItems.forEach((${eachNode.item}${eachNode.key ? '' : `, ${keylessIndex}`}) => {`).indent()
      .add(eachNode.key ? `const __wizzKey = ${eachNode.item}.${eachNode.key};` : `const __wizzKey = ${keylessIndex};`)
      .add('if (__wizzSeen.has(__wizzKey)) throw new Error("Each block keys must be unique.");')
      .add('__wizzSeen.add(__wizzKey);')
      .add(`let __wizzRecord = ${recordsName}.get(__wizzKey);`)
      .add(`if (__wizzRecord) __wizzRecord.update(${eachNode.item});`)
      .add(`else __wizzRecord = ${createName}(${eachNode.item}${shape.hasComponents ? ', __wizzPendingMounts' : ''});`)
      .add(`${parentSource}.insertBefore(__wizzRecord.node, ${anchorSource});`)
      .add('__wizzNext.set(__wizzKey, __wizzRecord);')
      .dedent().add('});')
      .add(`${recordsName}.forEach((__wizzRecord, __wizzKey) => { if (!__wizzNext.has(__wizzKey)) ${shape.ownsScope ? `{ ${removeRecord} }` : removeRecord} });`)
      .add(`${recordsName}.clear();`)
      .add(`__wizzNext.forEach((__wizzRecord, __wizzKey) => ${recordsName}.set(__wizzKey, __wizzRecord));`);
    if (shape.hasComponents) builder.add('if (!__wizzMounts) for (const __wizzMount of __wizzPendingMounts) __wizzMount();');
    builder.dedent().add('}');

    return { shape, recordsName, createName, updateName };
  }

  return { emitListFunctions, emitRecordMembers, emitItemMakers, emitScopeUpdater, emitItemSlot };
}

module.exports = {
  createListEmitter,
  describeList,
  hasSlotContent,
  collectionRoot,
  listDropSource,
  itemComponentParts,
  itemComponentMountLines,
  removeRecordSource
};
