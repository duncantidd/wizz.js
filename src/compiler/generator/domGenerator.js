// src/compiler/generator/domGenerator.js
const { CodeBuilder } = require('./codeBuilder');
const { CODES, compilerDiagnostic } = require('../diagnostics.js');
const { attributeWriteSource } = require('./attributePolicy');
const { analyzeBlocks, isEventAttribute, isReactiveIf, makerName, ifRecheckSource } = require('./blockScopes');
const { eventListenerParts, buildComponentPropsSource } = require('./templateParts');
const { createListEmitter, collectionRoot, listDropSource, itemComponentParts, itemComponentMountLines, removeRecordSource, hasSlotContent } = require('./listScopes');

/**
 * Collects the factory-scope reference variable names for component tags that
 * carry reactive props. The generated create() assigns the mounted instance
 * and the generated update() reads it to deliver prop updates.
 * @param {Object} templateAST - The analyzed template AST.
 * @param {Array<{name: string}>} componentImports - The component's imports.
 * @returns {string[]} Reference variable names in template order.
 */
function collectComponentRefNames(templateAST, componentImports = []) {
  const importedComponents = new Set(componentImports.map((component) => component.name));
  const refNames = [];

  function walk(node) {
    // Components inside an each item belong to their record (one instance
    // per row) and receive setProps() from the record's update().
    if (node.type === 'EachBlock') return;
    if (node.type === 'Element' && importedComponents.has(node.name)
      && (node.attributes || []).some((attribute) => attribute.dynamic && attribute.dependencies?.length > 0)) {
      refNames.push(`__wizzComponent_${node.componentId}`);
    }
    if (node.type === 'IfBlock') {
      // The parser's `children` alias repoints to the alternate at {:else},
      // so both branches are walked explicitly.
      (node.consequent || []).forEach(walk);
      (node.alternate || []).forEach(walk);
      return;
    }
    (node.children || []).forEach(walk);
    (node.alternate || []).forEach(walk);
  }

  walk(templateAST);
  return refNames;
}

/**
 * Generates the create() lifecycle function for a component, followed by one
 * branch-maker function per branch of every reactive `{#if}` block.
 *
 * Makers sit beside create() at factory scope and take `(parent, anchor)`,
 * so the hydration walk can call the same ones when an adopted block later
 * changes branch. Each returns the scope record described in blockScopes.js.
 * Inside a maker (and inside an each item) listeners attach through
 * `__wizzOn` and are owned by the enclosing scope's `__wizzDrop` array rather
 * than the component-wide `__wizzListeners`, so a replaced branch or a
 * removed item takes its listeners with it.
 * @param {Object} templateAST - The enriched template AST.
 * @param {Array} [componentImports] - Imported component descriptors.
 * @param {WeakMap<Object, string>} [handlerSources] - Instrumented `on:`
 *   handler sources keyed by attribute; absent entries emit the raw value.
 * @param {Map<Object, string>} [updateTargets] - update() target variables by
 *   AST node (`collectUpdateTargets().names`); create() assigns each one.
 * @returns {string} The generated JavaScript string.
 */
function generateCreateFunction(templateAST, componentImports = [], handlerSources = new WeakMap(), updateTargets = new Map()) {
  let builder = new CodeBuilder();
  let nodeCounter = 0;
  const { ifIds } = analyzeBlocks(templateAST);
  const makerSources = [];
  // The block scope being emitted: null for the component scope, otherwise
  // the update-target variables the current branch maker assigns.
  let scope = null;
  const importedComponents = new Set(componentImports.map((component) => component.name));
  const lists = createListEmitter({ importedComponents, handlerSources, nextId: () => ++nodeCounter });

  builder.add('function __wizzCreate(__wizzCtx) {')
        .indent()
      .add('const __wizzChildren = [];')
      .add('const __wizzChildMounts = [];')
      .add('const __wizzLists = [];');

  // A map to keep track of which JS variable name corresponds to which AST node
  const nodeVariables = new Map();

  // Attaches a created node. A branch's own top-level nodes go in front of the
  // block anchor and are tracked for removal; everything else is appended.
  function attach(parentVarName, varName, top, track = true) {
    if (!top) {
      builder.add(`${parentVarName}.appendChild(${varName});`);
      return;
    }
    builder.add(`${parentVarName}.insertBefore(${varName}, __wizzAnchor);`);
    if (track) builder.add(`__wizzNodes.push(${varName});`);
  }

  // Emits a factory-scope maker for a branch, a slot's fallback, or slot
  // content passed to a child. With `holder`, the maker also records the
  // scope it built in that factory-scope variable (cleared when the scope
  // drops), so this component's updates can reach slot content that a child
  // created and owns.
  function emitMaker(name, children, holder = null) {
    const outerBuilder = builder;
    const outerScope = scope;
    builder = new CodeBuilder();
    scope = { targets: [] };
    if (holder) builder.add(`let ${holder} = null;`);
    builder.add(`function ${name}(__wizzParent, __wizzAnchor) {`)
      .indent()
      .add('const __wizzLists = [];')
      .add('const __wizzDrop = [];')
      .add('const __wizzChildMounts = [];')
      .add('const __wizzNodes = [];');
    children.forEach((child) => walk(child, '__wizzParent', true));
    if (scope.targets.length > 0) {
      // update() guards its writes on these, so a dropped branch is skipped.
      builder.add(`__wizzDrop.push(() => { ${scope.targets.join(' = ')} = null; });`);
    }
    if (holder) {
      builder.add('const __wizzScope = { lists: __wizzLists, drop: __wizzDrop, mounts: __wizzChildMounts, nodes: __wizzNodes };')
        .add(`${holder} = __wizzScope;`)
        .add(`__wizzDrop.push(() => { if (${holder} === __wizzScope) ${holder} = null; });`)
        .add('return __wizzScope;');
    } else {
      builder.add('return { lists: __wizzLists, drop: __wizzDrop, mounts: __wizzChildMounts, nodes: __wizzNodes };');
    }
    builder.dedent().add('}');
    makerSources.push(builder.generate());
    builder = outerBuilder;
    scope = outerScope;
    return name;
  }

  function walk(node, parentVarName, top = false) {
    if (node.type === 'EachBlock') {
      if (!parentVarName) throw compilerDiagnostic(CODES.generator.eachOutsideElement, 'Each blocks must be nested inside an element.');
      // Items, and the blocks nested inside them, are built by the shared
      // list emitter (listScopes.js), which the hydration walk also uses for
      // items added after adoption.
      const listId = ++nodeCounter;
      const anchorName = `__wizzAnchor_${listId}`;
      builder.add(`const ${anchorName} = document.createTextNode("");`);
      attach(parentVarName, anchorName, top);
      const list = lists.emitListFunctions(builder, node, { id: listId, parentSource: parentVarName, anchorSource: anchorName });
      // Child mounts of the first pass wait for this scope's deferred mounts:
      // the tree is not in the document yet.
      builder.add(`${list.updateName}(${node.collection}${list.shape.hasComponents ? ', __wizzChildMounts' : ''});`)
        .add(`__wizzLists.push((__wizzChanged) => { if (__wizzChanged.${collectionRoot(node)}) ${list.updateName}(${node.collection}); });`);
      const drop = listDropSource(list.recordsName, parentVarName, list.shape, top);
      if (drop) builder.add(`__wizzDrop.push(${drop});`);
      return null;
    }
    if (node.type === 'Slot') {
      // The component's one <wizz:slot>: the parent's content when the
      // parent passed some (`__wizzSlot.make`), otherwise the fallback
      // children, built by a maker of this component. Either way the result
      // is a scope record this component owns: its child mounts wait with
      // this scope's, and the scope drops with it.
      const id = ++nodeCounter;
      const anchorName = `__wizzSlotAnchor_${id}`;
      builder.add(`const ${anchorName} = document.createTextNode("");`);
      attach(parentVarName, anchorName, top);
      const fallback = hasSlotContent(node) ? emitMaker(`__wizzSlotFallback_${id}`, node.children) : null;
      builder.add(`const __wizzOwnSlot = __wizzSlot ? __wizzSlot.make(${parentVarName}, ${anchorName}) : ${fallback ? `${fallback}(${parentVarName}, ${anchorName})` : 'null'};`)
        .add('if (__wizzOwnSlot) __wizzChildMounts.push(...__wizzOwnSlot.mounts);');
      // Parent content updates through the parent; the fallback is this
      // component's own markup and follows its updates.
      if (fallback) builder.add('__wizzLists.push((__wizzChanged) => { if (!__wizzSlot && __wizzOwnSlot) for (const __wizzSlotUpdate of __wizzOwnSlot.lists) __wizzSlotUpdate(__wizzChanged); });');
      builder.add(`__wizzDrop.push((__wizzDetach) => { if (__wizzOwnSlot) __wizzDropScope(__wizzOwnSlot, __wizzDetach ? ${parentVarName} : null); });`);
      return null;
    }
    if (node.type === 'IfBlock') {
      if (isReactiveIf(node)) {
        // The anchor marks the block's position; branch nodes always sit in
        // front of it.
        const id = ifIds.get(node);
        const anchorName = `__wizzIfAnchor_${id}`;
        const blockName = `__wizzIf_${id}`;
        builder.add(`const ${anchorName} = document.createTextNode("");`);
        attach(parentVarName, anchorName, top);
        const consequentMaker = emitMaker(makerName(id, 1), node.consequent || []);
        const alternateMaker = node.alternate ? emitMaker(makerName(id, 0), node.alternate) : 'null';
        builder.add(`const ${blockName} = __wizzIfBlock(${parentVarName}, ${anchorName}, () => (${node.test}), [${alternateMaker}, ${consequentMaker}], -1, null);`)
          // Child mounts are deferred with the rest of this scope's.
          .add(`${blockName}.sync({}, true, __wizzChildMounts);`)
          .add(`__wizzLists.push((__wizzChanged) => ${blockName}.sync(__wizzChanged, ${ifRecheckSource(node)}));`)
          .add(`__wizzDrop.push(${blockName}.drop);`);
        return null;
      }
      // No reactive dependency: the test can never change after mount, so the
      // branch is selected inline and its content belongs to the enclosing scope.
      builder.add(`if (${node.test}) {`).indent();
      node.consequent.forEach((child) => walk(child, parentVarName, top));
      builder.dedent();
      if (node.alternate) {
        builder.add('} else {').indent();
        node.alternate.forEach((child) => walk(child, parentVarName, top));
        builder.dedent();
      }
      builder.add('}');
      return null;
    }
    nodeCounter++;
    const varName = `__wizzNode_${nodeCounter}`;
    nodeVariables.set(node, varName);

    if (node.type === 'Element') {
      if (importedComponents.has(node.name)) {
        // A component tag at the template root (milestone 25 step 4) has no
        // enclosing element here: its placeholder is this component's root
        // until mount, and the child is mounted into whatever node the
        // placeholder was attached to, in its place. The child's root then
        // stands as this component's root.
        const isRoot = !parentVarName;
        const propsSource = buildComponentPropsSource(node);
        const hasReactiveProps = (node.attributes || []).some((attribute) => attribute.dynamic && attribute.dependencies?.length > 0);
        // Children are slot content: this component's markup, built by a
        // factory-scope maker the child calls at its <wizz:slot>. The child
        // owns and drops the scope; this component reaches it through the
        // holder to run its nested blocks on every update of its own.
        let slotArg = '';
        if (hasSlotContent(node)) {
          if (node.componentId == null) {
            throw compilerDiagnostic(CODES.generator.missingComponentId, `Component <${node.name}> is missing its componentId; run the analyzer before generation.`);
          }
          const holder = `__wizzSlotScope_${node.componentId}`;
          slotArg = `, { make: ${emitMaker(`__wizzSlotMake_${node.componentId}`, node.children, holder)} }`;
          builder.add(`__wizzLists.push((__wizzChanged) => { if (${holder}) for (const __wizzSlotUpdate of ${holder}.lists) __wizzSlotUpdate(__wizzChanged); });`);
        }

        // Children mount after this tree is attached, so a placeholder holds
        // the tag's position until the child inserts its root before it. It is
        // removed straight after, leaving the DOM hydration would adopt.
        if (hasReactiveProps && node.componentId == null) {
          throw compilerDiagnostic(CODES.generator.missingComponentId, `Component <${node.name}> is missing its componentId; run the analyzer before generation.`);
        }
        builder.add(`const ${varName} = document.createTextNode("");`);
        // The placeholder is never tracked: the mount below removes it.
        if (!isRoot) attach(parentVarName, varName, top, false);
        builder.add('__wizzChildMounts.push(() => {').indent();
        // The root's host is only known once mountComponent has attached the
        // placeholder; mounts run straight after that, synchronously.
        const hostName = isRoot ? '__wizzRootHost' : parentVarName;
        if (isRoot) builder.add(`const ${hostName} = ${varName}.parentNode;`);
        if (scope) {
          // A child mounted in a branch is owned by that branch's scope, not
          // the component-wide list, so replacing the branch destroys it.
          builder.add(`const __wizzChild = ${node.name}(${hostName}, ${propsSource}, ${varName}${slotArg});`);
          if (hasReactiveProps) {
            builder.add(`__wizzComponent_${node.componentId} = __wizzChild;`)
              .add(`__wizzDrop.push(() => { __wizzChild.destroy(); __wizzComponent_${node.componentId} = null; });`);
          } else {
            builder.add('__wizzDrop.push(() => __wizzChild.destroy());');
          }
        } else if (hasReactiveProps) {
          // The mounted instance is kept in a factory-scope reference so
          // update() can deliver prop changes without remounting.
          const refName = `__wizzComponent_${node.componentId}`;
          builder.add(`${refName} = ${node.name}(${hostName}, ${propsSource}, ${varName}${slotArg});`);
          builder.add(`__wizzChildren.push(${refName});`);
        } else {
          builder.add(`__wizzChildren.push(${node.name}(${hostName}, ${propsSource}, ${varName}${slotArg}));`);
        }
        builder.add(`${hostName}.removeChild(${varName});`)
          .dedent().add('});');
        return isRoot ? varName : null;
      }

      builder.add(`const ${varName} = document.createElement(${JSON.stringify(node.name)});`);

      // Add attributes (including your data-wizz-id)
      if (node.attributes) {
        node.attributes.forEach(attr => {
          if (attr.dynamic) {
            builder.add(attributeWriteSource(varName, attr.name, attr.value, { bind: attr.bind }));
            return;
          }
          if (isEventAttribute(attr)) {
            const { eventName, handler } = eventListenerParts(attr, handlerSources);
            builder.add(scope
              ? `__wizzDrop.push(__wizzOn(${varName}, ${JSON.stringify(eventName)}, ${handler}));`
              : `__wizzListen(${varName}, ${JSON.stringify(eventName)}, ${handler});`);
            return;
          }

          // If it's a boolean attribute like 'hidden', value is null
          if (attr.value === null) {
            builder.add(`${varName}.setAttribute(${JSON.stringify(attr.name)}, "");`);
          } else {
            builder.add(`${varName}.setAttribute(${JSON.stringify(attr.name)}, ${JSON.stringify(attr.value)});`);
          }
        });
      }
    } else if (node.type === 'Text') {
      builder.add(`const ${varName} = document.createTextNode(${JSON.stringify(node.value)});`);
    } else if (node.type === 'Expression') {
      builder.add(`const ${varName} = document.createTextNode(String(${node.value}));`);
    }

    if (updateTargets.has(node)) {
      builder.add(`${updateTargets.get(node)} = ${varName};`);
      if (scope) scope.targets.push(updateTargets.get(node));
    }

    // If this node has a parent, attach it immediately
    if (parentVarName && varName) attach(parentVarName, varName, top);

    // Traverse children
    if (node.children && Array.isArray(node.children)) {
      node.children.forEach(child => {
        walk(child, varName);
      });
    }

    return varName;
  }

  // Components require one top-level element, native or a component tag;
  // formatting text around it is ignored.
  const rootNode = templateAST.children.find(node => node.type === 'Element');
  if (!rootNode) {
    throw compilerDiagnostic(CODES.generator.missingRootElement, 'Component template must contain a root element.');
  }
  const rootVarName = walk(rootNode, null);

    builder.add(`${rootVarName}.__wizzChildComponents = __wizzChildren;`)
      .add(`${rootVarName}.__wizzMountChildren = () => __wizzChildMounts.forEach((mount) => mount());`)
      .add(`${rootVarName}.__wizzListUpdates = __wizzLists;`)
      .add(`return ${rootVarName};`)
        .dedent()
        .add('}');

  return [builder.generate(), ...makerSources].join('\n');
}

module.exports = {
  generateCreateFunction,
  collectComponentRefNames,
  buildComponentPropsSource,
  eventListenerParts,
  itemComponentParts,
  itemComponentMountLines,
  removeRecordSource
};