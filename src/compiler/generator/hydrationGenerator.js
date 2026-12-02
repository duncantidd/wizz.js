// src/compiler/generator/hydrationGenerator.js
const { CodeBuilder } = require('./codeBuilder');
const { CODES, compilerDiagnostic } = require('../diagnostics.js');
const { buildComponentPropsSource, eventListenerParts } = require('./templateParts');
const { createListEmitter, collectionRoot, listDropSource, itemComponentParts, hasSlotContent } = require('./listScopes');
const { analyzeBlocks, eachHasComponents, itemSliceKeySource, composeOrdinalSource, isEventAttribute, isReactiveIf, makerName, ifRecheckSource } = require('./blockScopes');
const { attributeWriteSource, attributeValueSource, isBooleanAttribute } = require('./attributePolicy');

/**
 * Generates the hydrateCreate() adoption walk for hydratable components.
 * The emitted function attaches to the server-rendered DOM in the same
 * pre-order the create() walk builds it, verifies each position against the
 * template AST, collects event listeners for deferred attachment, and reports
 * any mismatch once before falling back to a full client render.
 *
 * The walk relies on three invariants of the server target:
 * - adjacency markers (`<!-- -->`) separate text-like siblings and bracket
 *   block boundaries; they are stripped per element before positions are
 *   compared, leaving childNodes aligned one-to-one with the template AST;
 * - `data-wizz-id` attributes appear on the same elements the analyzer
 *   stamped, and are verified from the AST attribute, never from a counter;
 * - text content is rendered from the same expressions this walk re-evaluates
 *   against the seeded reactive bindings.
 *
 * Milestone 14 extends adoption to the full template surface: `{#if}` blocks
 * are adopted by re-evaluating the test against the seeded state (the same
 * expression the server evaluated at render time, so both targets select the
 * same branch unless the author's script is nondeterministic), `{#each}`
 * lists are adopted per item with their records map rebuilt and the list
 * anchor created (an empty text node cannot survive HTML serialization), and
 * imported component tags are adopted through the child module's hydrateRoot
 * export, which remounts inside the child's own root on mismatch so a nested
 * fallback never fails the parent.
 *
 * Reactive `{#if}` blocks (a test with reactive dependencies) are adopted
 * into the same block machinery create() builds: the delivered branch becomes
 * the block's initial scope record (see blockScopes.js), the block anchor is
 * created after the adopted run (like a list anchor, it cannot survive HTML
 * serialization), and a later change of branch calls the branch makers the
 * create generator emitted at factory scope. Listeners inside a branch or an
 * each item are still deferred until the walk passes, then attach through
 * `__wizzOn` into the owning scope's disposers.
 *
 * Milestone 15 extends adoption to the delivered head run: when the page
 * renders head markup, the walk locates the `<!--wizz:head-start-->` /
 * `<!--wizz:head-end-->` run in document.head, verifies this component's
 * slice (nodes tagged with its owner path) positionally against what
 * createHeadNodes() would build, claims it, and consumes the run by removing
 * the markers once every delivered head node was claimed by some component.
 * Unclaimed leftovers or verification failures fall back to a fresh mount,
 * which strips the stale delivery first — a nested (self-adopted) component
 * only ever strips its own slice so its failure never breaks the parent.
 * @param {Object} templateAST - The analyzed template AST.
 * @param {Array<{name: string}>} componentImports - The component's imports;
 *   rendered tags adopt the matching child hydratable module.
 * @param {Object|null} headBlock - The extracted HeadBlock node, or null.
 * @param {Object|null} styleBlock - The payload's style record, or null. It
 *   activates the run machinery for styled-only components: their delivered
 *   stylesheet carries no delivery tag (styles dedup by scope at apply time,
 *   never through slice verification), but the marker run must still be
 *   located and consumed so markers cannot strand in document.head.
 * @param {Object} [options] - Generation options; `options.filePath` is
 *   accepted for symmetry with the other generators (head locations are
 *   compared from the delivered markup, not re-derived).
 * @param {Map<Object, string>} [updateTargets] - update() target variables by
 *   AST node (`collectUpdateTargets().names`); the walk assigns each one from
 *   the node it adopts, matching create().
 * @returns {string} The hydration section source for the factory closure.
 */
function generateHydrationFunction(templateAST, componentImports = [], headBlock = null, options = {}, styleBlock = null, updateTargets = new Map()) {
  const builder = new CodeBuilder();
  let referenceCounter = 0;
  const nextReference = () => `__wizzNode_${++referenceCounter}`;
  const blocks = analyzeBlocks(templateAST);
  const handlerSources = options.handlerSources ?? new WeakMap();
  // Update-target variables captured by the branch being emitted; null
  // outside reactive branches. `branchDepth` counts all enclosing {#if}
  // blocks (reactive or constant) so component adoption knows whether a tag's
  // ref can be null when its branch was not delivered.
  let branchTargets = null;
  let branchDepth = 0;
  // True while a slot adopter is emitted: target captures are queued for its
  // commit instead of assigned, so an adoption the child discards (its walk
  // fails, or it never reaches the slot again) leaves no target of this
  // component bound to the discarded nodes.
  let deferTargets = false;

  const rootNode = templateAST.children.find(node => node.type === 'Element');
  if (!rootNode) {
    throw compilerDiagnostic(CODES.generator.missingRootElement, 'Component template must contain a root element.');
  }

  const importedNames = new Set(componentImports.map((component) => component.name));

  // Head machinery activates when this component owns head markup, owns a
  // style block (styles ride the same delivery run), or when a nested
  // component's head must be threaded through this module during adoption.
  // Must mirror componentGenerator's headActive condition.
  const headActive = headBlock != null || styleBlock != null || componentTagsExist(templateAST, importedNames);

  builder.add('// --- Hydration ---');
  builder.add('function __wizzNodeTag(node) {');
  builder.add("  return typeof node.tagName === 'string' ? node.tagName.toLowerCase() : null;");
  builder.add('}');
  builder.add('function __wizzStripComments(node) {');
  builder.add('  for (let __wizzI = node.childNodes.length - 1; __wizzI >= 0; __wizzI--) {');
  builder.add('    if (node.childNodes[__wizzI].nodeType === 8) node.removeChild(node.childNodes[__wizzI]);');
  builder.add('  }');
  builder.add('}');
  builder.add('function __wizzDescribe(node) {');
  builder.add("  if (!node) return 'nothing';");
  builder.add("  if (node.nodeType === 8) return 'a comment';");
  builder.add("  if (node.nodeType === 3) return 'text ' + JSON.stringify(node.nodeValue);");
  builder.add("  return '<' + (__wizzNodeTag(node) ?? 'unknown') + '>';");
  builder.add('}');

  // Prototype-safe lookup of a nested component's state slice. Serialized
  // state is author-influenced data, so every level is guarded with
  // hasOwnProperty before access.
  if (componentTagsExist(templateAST, importedNames)) {
    builder.add('function __wizzReadSlice(__wizzState, key) {');
    builder.add("  if (!__wizzState || typeof __wizzState !== 'object' || Array.isArray(__wizzState)) return {};");
    builder.add('  const __wizz = __wizzState.__wizz;');
    builder.add("  if (!__wizz || typeof __wizz !== 'object' || !Object.prototype.hasOwnProperty.call(__wizz, 'components')) return {};");
    builder.add('  const __wizzSlices = __wizz.components;');
    builder.add("  if (!__wizz.components || typeof __wizz.components !== 'object' || !Object.prototype.hasOwnProperty.call(__wizz.components, key)) return {};");
    builder.add('  const __wizzSlice = __wizzSlices[key];');
    builder.add("  return (__wizzSlice && typeof __wizzSlice === 'object' && !Array.isArray(__wizzSlice)) ? __wizzSlice : {};");
    builder.add('}');
  }

  builder.add(headActive
    ? 'function __wizzHydrateCreate(__wizzHost, __wizzState, __wizzAdoptSelf, __wizzOwnerPath) {'
    : 'function __wizzHydrateCreate(__wizzHost, __wizzState, __wizzAdoptSelf) {');
  if (headActive) {
    // Identity of the head slice this walk adopts: pages own the root run;
    // nested components receive their scoped owner path from the parent.
    builder.add("  const __wizzHeadOwner = __wizzOwnerPath || 'r';");
  }
  builder.add('  const __wizzProblems = [];');
  builder.add('  const __wizzPendingListeners = [];');
  builder.add('  const __wizzChildren = [];');
  builder.add('  const __wizzLists = [];');
  // Children of adopted each items: like the static tags below, they are
  // adopted only once the whole walk has passed.
  const itemAdoptions = eachComponentsExist(templateAST);
  if (itemAdoptions) builder.add('  const __wizzPendingAdoptions = [];');

  // Component-tag refs are declared at hydrateCreate scope up front: the
  // adoption block after the walk references them at function scope, but a
  // tag inside an if-branch is visited inside that branch, where an inline
  // `let` would be out of scope by then.
  const componentRefs = new Map();
  // A component tag at the template root (milestone 25 step 4) is adopted
  // on the root node itself, so it needs no ref of its own.
  const rootIsComponent = importedNames.has(rootNode.name);
  const preAllocateRefs = (node) => {
    if (node === rootNode && rootIsComponent) {
      (node.children || []).forEach(preAllocateRefs);
      return;
    }
    if (node.type === 'Element') {
      // Slot content tags (a component tag's children) are adopted by the
      // slot adopter, at this function's scope like any other tag.
      if (importedNames.has(node.name)) componentRefs.set(node, nextReference());
      (node.children || []).forEach(preAllocateRefs);
      return;
    }
    if (node.type === 'IfBlock') {
      (node.consequent || []).forEach(preAllocateRefs);
      (node.alternate || []).forEach(preAllocateRefs);
    }
    if (node.type === 'Slot') (node.children || []).forEach(preAllocateRefs);
    // Component tags inside each bodies belong to their item records, which
    // hold their own per-row references; none is allocated here.
  };
  (templateAST.children || []).forEach(preAllocateRefs);
  for (const componentRef of componentRefs.values()) {
    builder.add(`  let ${componentRef} = null;`);
  }
  // Reactive if blocks get their adopted scope record and branch key at
  // function scope for the same reason: component adoption after the walk
  // registers a branch's children in its scope.
  for (const id of blocks.ifIds.values()) {
    builder.add(`  const __wizzIfScope_${id} = { lists: [], drop: [], mounts: [], nodes: [] };`);
    builder.add(`  let __wizzIfKey_${id} = 0;`);
  }
  // This component's own <wizz:slot>: the scope it adopted (the parent's
  // content or the fallback), and the parent's commit, run once the walk
  // passes.
  if (blocks.slots) {
    builder.add('  let __wizzOwnSlot = null;');
    builder.add('  let __wizzOwnSlotCommit = null;');
  }

  // --- Delivered head adoption ---
  // Pages (!adoptSelf) locate the marker-delimited run the dev server
  // injected before </head>; self-adopted nested components find their slice
  // by owner path anywhere in document.head (the run markers belong to the
  // page and may already be consumed).
  if (headActive) {
    builder.add('  let __wizzHeadNodes = null;');
    builder.add('  let __wizzRun = null;');
    builder.add('  let __wizzOwn = null;');
    builder.add('  if (!__wizzAdoptSelf) {').indent();
    builder.add('    __wizzRun = __wizzFindHeadRun();');
    builder.add('    if (__wizzRun) {');
    builder.add("      __wizzOwn = __wizzRun.nodes.filter((node) => node.getAttribute && node.getAttribute('data-wizz-head-id') === __wizzHeadOwner);");
    builder.add('    }');
    builder.dedent().add('  } else {').indent();
    builder.add("    __wizzOwn = Array.prototype.slice.call(document.head.childNodes).filter((node) => node.getAttribute && node.getAttribute('data-wizz-head-id') === __wizzHeadOwner);");
    builder.dedent().add('  }');
    if (headBlock) {
      // Verify this component's slice positionally against compile-time
      // expectations derived from the head block, then claim it. The
      // expectations are data, not created nodes: hydration must not build
      // throwaway DOM just to compare it. A page with an absent run (no head
      // markers at all) leaves __wizzOwn null and falls back to a fresh
      // apply in mountInstance; a nested component whose slice is missing
      // fails verification and remounts fresh inside its own root, which
      // never breaks the parent walk.
      builder.add('  if (__wizzOwn) {').indent();
      builder.add('    const __wizzExpected = [');
      headBlock.children.forEach((child, index) => {
        const parts = [`tag: ${JSON.stringify(child.name)}`];
        if (child.name === 'title') {
          const segments = [];
          let pendingText = '';
          for (const grandChild of child.children || []) {
            if (grandChild.type === 'Text') {
              pendingText += grandChild.value;
              continue;
            }
            if (grandChild.type === 'Expression') {
              if (pendingText !== '') {
                segments.push(JSON.stringify(pendingText));
                pendingText = '';
              }
              segments.push(`String(${grandChild.value})`);
              continue;
            }
            throw compilerDiagnostic(CODES.generator.titleDisallowedChild, `<${grandChild.name}> is not allowed inside <title> at ${grandChild.loc?.start?.line ?? '?'}:${grandChild.loc?.start?.column ?? '?'}.`);
          }
          if (pendingText !== '') segments.push(JSON.stringify(pendingText));
          parts.push(`text: ${segments.length === 0 ? "''" : segments.join(' + ')}`);
        } else {
          parts.push("text: ''");
        }
        const attrs = [];
        const flags = [];
        for (const attribute of child.attributes || []) {
          if (attribute.name.startsWith('on:')) continue;
          if (attribute.dynamic && isBooleanAttribute(attribute.name)) {
            // Presence is the only representation for boolean attributes.
            flags.push(`[${JSON.stringify(attribute.name)}, ${attributeValueSource(attribute.name, attribute.value)}]`);
            continue;
          }
          // A null expected value means the attribute must be absent
          // (null/undefined dynamic values are not rendered).
          attrs.push(`[${JSON.stringify(attribute.name)}, ${attribute.dynamic
            ? attributeValueSource(attribute.name, attribute.value)
            : JSON.stringify(attribute.value === null ? '' : attribute.value)}]`);
        }
        parts.push(`attrs: [${attrs.join(', ')}]`);
        if (flags.length > 0) parts.push(`flags: [${flags.join(', ')}]`);
        builder.add(`      { ${parts.join(', ')} }${index < headBlock.children.length - 1 ? ',' : ''}`);
      });
      builder.add('    ];');
      builder.add('    if (__wizzOwn.length !== __wizzExpected.length) {');
      builder.add("      __wizzProblems.push('expected ' + __wizzExpected.length + ' head nodes, found ' + __wizzOwn.length);");
      builder.add('    } else {').indent();
      builder.add('      let __wizzHeadOk = true;');
      builder.add('      for (let __wizzI = 0; __wizzI < __wizzExpected.length; __wizzI++) {').indent();
      builder.add('        const __wizzGot = __wizzOwn[__wizzI];');
      builder.add('        const __wizzWant = __wizzExpected[__wizzI];');
      builder.add("        if (__wizzNodeTag(__wizzGot) !== __wizzExpected[__wizzI].tag) {");
      builder.add("          __wizzProblems.push('expected head node ' + __wizzI + ' to be <' + __wizzExpected[__wizzI].tag + '>, found ' + __wizzDescribe(__wizzGot));");
      builder.add('          __wizzHeadOk = false;');
      builder.add('          break;');
      builder.add('        }');
      // Title text and empty void elements compare through textContent.
      builder.add("        if ((__wizzGot.textContent || '') !== __wizzExpected[__wizzI].text) {");
      builder.add("          __wizzProblems.push('head node ' + __wizzI + ' text mismatch');");
      builder.add('          __wizzHeadOk = false;');
      builder.add('          break;');
      builder.add('        }');
      builder.add('        for (let __wizzA = 0; __wizzA < __wizzExpected[__wizzI].attrs.length; __wizzA++) {').indent();
      builder.add('          const __wizzPair = __wizzExpected[__wizzI].attrs[__wizzA];');
      builder.add("          if (__wizzGot.getAttribute(__wizzPair[0]) !== __wizzPair[1]) {");
      builder.add("            __wizzProblems.push('head node ' + __wizzI + ' attribute ' + __wizzPair[0] + ' mismatch');");
      builder.add('            __wizzHeadOk = false;');
      builder.add('            break;');
      builder.add('          }');
      builder.dedent().add('        }');
      builder.add('        if (!__wizzHeadOk) break;');
      builder.add('        for (let __wizzF = 0; __wizzF < (__wizzExpected[__wizzI].flags || []).length; __wizzF++) {').indent();
      builder.add('          const __wizzFlag = __wizzExpected[__wizzI].flags[__wizzF];');
      builder.add("          if ((__wizzGot.getAttribute(__wizzFlag[0]) !== null) !== (__wizzFlag[1] !== null)) {");
      builder.add("            __wizzProblems.push('head node ' + __wizzI + ' attribute ' + __wizzFlag[0] + ' mismatch');");
      builder.add('            __wizzHeadOk = false;');
      builder.add('            break;');
      builder.add('          }');
      builder.dedent().add('        }');
      builder.add('        if (!__wizzHeadOk) break;');
      builder.dedent().add('      }');
      builder.add('      if (__wizzHeadOk) {');
      builder.add('        __wizzClaimHead(__wizzOwn);');
      builder.add('        __wizzHeadNodes = __wizzOwn;');
      builder.add('      }');
      builder.dedent().add('    }');
      builder.dedent().add('  }');
    }
  }

  // The mount point's first element is adopted as the component root; a
  // self-adopted root (nested hydration) is the given node itself, which is
  // already in the parent's DOM at the component's position.
  builder.add('  const __wizzRoot = __wizzAdoptSelf ? __wizzHost : __wizzHost.firstElementChild;');
  builder.add('  if (!__wizzRoot) {');
  builder.add(`    __wizzProblems.push('expected root <${rootNode.name}>, found nothing');`);
  if (rootIsComponent) {
    // The root is the child's root element, whose tag only the child knows:
    // the child verifies it, and everything under it, in its hydrateRoot().
    // A mismatch there remounts inside that same root, which stays this
    // component's root too.
    builder.add('  }');
  } else {
    builder.add(`  } else if (__wizzNodeTag(__wizzRoot) !== '${rootNode.name.toLowerCase()}') {`);
    builder.add(`    __wizzProblems.push('expected root <${rootNode.name}>, found ' + __wizzDescribe(__wizzRoot));`);
    builder.add('  }');
  }

  const expectedTextLiteral = (value) => JSON.stringify(JSON.stringify(value));

  function emitDataWizzIdCheck(ref, elementNode) {
    const idAttribute = (elementNode.attributes || []).find(attribute => attribute.name === 'data-wizz-id');
    if (!idAttribute) return;
    builder.add(`  if (__wizzProblems.length === 0 && ${ref}.getAttribute('data-wizz-id') !== ${JSON.stringify(idAttribute.value)}) {`);
    builder.add(`    __wizzProblems.push('expected data-wizz-id="${idAttribute.value}" on <${elementNode.name}>, found ' + JSON.stringify(${ref}.getAttribute('data-wizz-id')));`);
    builder.add('  }');
  }

  // `sc` names the scope record that owns what is being adopted (null for the
  // component scope); `top` marks a branch's own top-level nodes, which the
  // scope removes when the branch is replaced.
  const listsOf = (sc) => (sc ? `${sc}.lists` : '__wizzLists');
  const dropOf = (sc) => (sc ? `${sc}.drop` : '__wizzDrop');

  function emitListenerCollection(ref, elementNode, sc) {
    for (const attribute of elementNode.attributes || []) {
      if (!isEventAttribute(attribute)) continue;
      builder.add('  if (__wizzProblems.length === 0) {');
      // A fourth entry routes the listener into its scope's disposers.
      builder.add(`    __wizzPendingListeners.push([${ref}, ${JSON.stringify(attribute.name.slice(3))}, ${handlerSources.get(attribute) ?? attribute.value}${sc ? `, ${sc}.drop` : ''}]);`);
      builder.add('  }');
    }
  }

  function emitTextChild(child, parentRef, cursorRef, sc, top) {
    const ref = nextReference();
    builder.add('  if (__wizzProblems.length === 0) {');
    builder.add(`    const ${ref} = ${parentRef}.childNodes[${cursorRef}];`);
    builder.add(`    if (!${ref} || ${ref}.nodeType !== 3 || ${ref}.nodeValue !== ${JSON.stringify(child.value)}) {`);
    builder.add(`      __wizzProblems.push('expected text ' + ${expectedTextLiteral(child.value)} + ' at index ' + ${cursorRef} + ' of <' + __wizzNodeTag(${parentRef}) + '>, found ' + __wizzDescribe(${ref}));`);
    builder.add('    }');
    if (top) builder.add(`    ${sc}.nodes.push(${ref});`);
    builder.add(`    ${cursorRef} += 1;`);
    builder.add('  }');
  }

  // Hands a verified node to update(). A failed walk abandons this closure for a
  // fresh mount, so a target captured before the failure is never read.
  function emitTargetCapture(ref, templateNode) {
    if (!updateTargets.has(templateNode)) return;
    builder.add(deferTargets
      ? `    __wizzSlotTargets.push(() => { ${updateTargets.get(templateNode)} = ${ref}; });`
      : `    ${updateTargets.get(templateNode)} = ${ref};`);
    if (branchTargets) branchTargets.push(updateTargets.get(templateNode));
  }

  function emitExpressionChild(child, parentRef, cursorRef, sc, top) {
    const ref = nextReference();
    builder.add('  if (__wizzProblems.length === 0) {');
    builder.add(`    const ${ref} = ${parentRef}.childNodes[${cursorRef}];`);
    // The delivered markup escaped this expression's output; the browser's
    // parser has decoded it again, so compare against the raw runtime value.
    builder.add(`    if (!${ref} || ${ref}.nodeType !== 3 || ${ref}.nodeValue !== String(${child.value})) {`);
    builder.add(`      __wizzProblems.push('expected expression text at index ' + ${cursorRef} + ' of <' + __wizzNodeTag(${parentRef}) + '>, found ' + __wizzDescribe(${ref}));`);
    builder.add('    }');
    emitTargetCapture(ref, child);
    if (top) builder.add(`    ${sc}.nodes.push(${ref});`);
    builder.add(`    ${cursorRef} += 1;`);
    builder.add('  }');
  }

  function emitElementChild(elementNode, parentRef, cursorRef, sc, top) {
    const ref = nextReference();
    builder.add(`  let ${ref} = null;`);
    builder.add('  if (__wizzProblems.length === 0) {');
    builder.add(`    ${ref} = ${parentRef}.childNodes[${cursorRef}];`);
    builder.add(`    if (__wizzNodeTag(${ref}) !== '${elementNode.name.toLowerCase()}') {`);
    builder.add(`      __wizzProblems.push('expected <${elementNode.name}> at index ' + ${cursorRef} + ' of <' + __wizzNodeTag(${parentRef}) + '>, found ' + __wizzDescribe(${ref}));`);
    builder.add('    }');
    emitTargetCapture(ref, elementNode);
    if (top) builder.add(`    ${sc}.nodes.push(${ref});`);
    builder.add(`    ${cursorRef} += 1;`);
    builder.add('  }');
    emitDataWizzIdCheck(ref, elementNode);
    emitListenerCollection(ref, elementNode, sc);
    walkChildren(elementNode, ref, sc);
  }

  // A component tag creates no element of its own: its rendered root occupies
  // exactly one child position. Only the presence of an element is verified
  // here — tag verification is the child's own first check, and structural
  // problems inside the child remount inside the child's root without
  // failing this parent. Adoption itself runs after the whole walk passes.
  function emitComponentChild(componentNode, parentRef, cursorRef) {
    if (componentNode.componentId == null) {
      throw compilerDiagnostic(CODES.generator.missingComponentId, `Component <${componentNode.name}> is missing its componentId; run the analyzer before generation.`);
    }
    // The ref was pre-allocated at function scope (see componentRefs above);
    // here it is only assigned at the tag's child position.
    const ref = componentRefs.get(componentNode);
    builder.add('  if (__wizzProblems.length === 0) {');
    builder.add(`    ${ref} = ${parentRef}.childNodes[${cursorRef}];`);
    builder.add(`    if (!${ref} || ${ref}.nodeType !== 1) {`);
    builder.add(`      __wizzProblems.push('expected <${componentNode.name}> at index ' + ${cursorRef} + ' of <' + __wizzNodeTag(${parentRef}) + '>, found ' + __wizzDescribe(${ref}));`);
    builder.add('    }');
    builder.add(`    ${cursorRef} += 1;`);
    builder.add('  }');
    return ref;
  }

  function emitIfBlock(node, parentRef, cursorRef, emitFlattenedChild, sc, top) {
    // The server selected its branch by evaluating this same test against the
    // render-time state; re-evaluating it against the seeded state selects
    // the same branch, so the flattened positions align. (A nondeterministic
    // author script can diverge here; the walk then falls back cleanly.)
    if (!isReactiveIf(node)) {
      // No reactive dependency: the branch never changes, so its content is
      // adopted straight into the enclosing scope.
      branchDepth += 1;
      builder.add('  if (__wizzProblems.length === 0) {').indent();
      builder.add(`    if (${node.test}) {`).indent();
      (node.consequent || []).forEach(child => emitFlattenedChild(child, sc, top));
      builder.dedent();
      if (node.alternate) {
        builder.add('    } else {').indent();
        (node.alternate || []).forEach(child => emitFlattenedChild(child, sc, top));
        builder.dedent();
      }
      builder.add('    }');
      builder.dedent().add('  }');
      branchDepth -= 1;
      return;
    }

    const id = blocks.ifIds.get(node);
    const scopeName = `__wizzIfScope_${id}`;
    const keyName = `__wizzIfKey_${id}`;
    // The delivered branch is adopted into the block's scope record, which
    // the block then owns exactly as if a maker had built it.
    const emitBranch = (children) => {
      const outerTargets = branchTargets;
      branchTargets = [];
      branchDepth += 1;
      children.forEach(child => emitFlattenedChild(child, scopeName, true));
      branchDepth -= 1;
      if (branchTargets.length > 0) {
        builder.add(`    if (__wizzProblems.length === 0) ${scopeName}.drop.push(() => { ${branchTargets.join(' = ')} = null; });`);
      }
      branchTargets = outerTargets;
    };
    builder.add('  if (__wizzProblems.length === 0) {').indent();
    builder.add(`    if (${node.test}) {`).indent();
    builder.add(`    ${keyName} = 1;`);
    emitBranch(node.consequent || []);
    builder.dedent();
    if (node.alternate) {
      builder.add('    } else {').indent();
      emitBranch(node.alternate);
      builder.dedent();
    }
    builder.add('    }');
    builder.dedent().add('  }');

    // The anchor occupies a real child position after the adopted run, so the
    // cursor moves past it (the same accounting as a list anchor).
    const anchorName = `__wizzIfAnchor_${id}`;
    const blockName = `__wizzIf_${id}`;
    const makers = `[${node.alternate ? makerName(id, 0) : 'null'}, ${makerName(id, 1)}]`;
    builder.add('  if (__wizzProblems.length === 0) {');
    builder.add(`    const ${anchorName} = document.createTextNode('');`);
    builder.add(`    ${parentRef}.insertBefore(${anchorName}, ${parentRef}.childNodes[${cursorRef}] || null);`);
    builder.add(`    ${cursorRef} += 1;`);
    if (top) builder.add(`    ${sc}.nodes.push(${anchorName});`);
    builder.add(`    const ${blockName} = __wizzIfBlock(${parentRef}, ${anchorName}, () => (${node.test}), ${makers}, ${keyName}, ${scopeName});`);
    builder.add(`    ${listsOf(sc)}.push((__wizzChanged) => ${blockName}.sync(__wizzChanged, ${ifRecheckSource(node)}));`);
    builder.add(`    ${dropOf(sc)}.push(${blockName}.drop);`);
    builder.add('  }');
  }

  // Items the client adds after adoption are built by the shared list
  // emitter (listScopes.js), exactly as create() builds them; ids share this
  // walk's counter so nested names never collide.
  const lists = createListEmitter({ importedComponents: importedNames, handlerSources, nextId: () => ++referenceCounter });
  const isComponentTag = (node) => node.type === 'Element' && importedNames.has(node.name);

  function emitEachBlock(node, parentRef, cursorRef, sc, top) {
    const listId = ++referenceCounter;
    const list = emitListMachinery(listId, node, null);
    builder.add('  if (__wizzProblems.length === 0) {');
    builder.add(`    ${cursorRef} += __wizzHydrateList_${listId}(${parentRef}, ${cursorRef});`);
    builder.add(`    ${listsOf(sc)}.push((__wizzChanged) => { if (__wizzChanged.${collectionRoot(node)}) ${list.updateName}(${node.collection}); });`);
    if (top) builder.add(`    ${sc}.nodes.push(__wizzAnchor_${listId});`);
    const drop = listDropSource(list.recordsName, parentRef, list.shape, top);
    if (drop) builder.add(`    ${dropOf(sc)}.push(${drop});`);
    builder.add('  }');
  }

  /**
   * Emits the per-list adoption machinery for one EachBlock: the create and
   * update functions for later items (from the shared emitter), the item
   * adoption function, and the list adoption function. Item roots are
   * verified and adopted positionally, the records map is rebuilt with the
   * same record shape create() builds, and the list anchor (an empty text
   * node that cannot survive HTML serialization) is created after the
   * adopted run. Lists nested in items emit this inside the outer item's
   * adoption function, so every row owns its own inner list.
   * @param {number} listId - The list's id.
   * @param {Object} node - The EachBlock.
   * @param {string|null} outerOrdinal - Source of the enclosing item's
   *   position (null for a list outside any item).
   */
  function emitListMachinery(listId, node, outerOrdinal) {
    const anchorRef = `__wizzAnchor_${listId}`;
    builder.indent();
    builder.add(`let ${anchorRef} = null;`);
    const list = lists.emitListFunctions(builder, node, { id: listId, parentSource: `${anchorRef}.parentNode`, anchorSource: anchorRef });
    emitItemAdoption(listId, node, list.shape, outerOrdinal);

    const itemVar = node.item;
    const keylessIndex = `__wizzIndex_${listId}`;
    builder.add(`function __wizzHydrateList_${listId}(__wizzParent, __wizzStart) {`).indent()
      .add(`const __wizzItems = ${node.collection};`)
      .add('let __wizzIndex = __wizzStart;')
      .add(`__wizzItems.forEach((${itemVar}${node.key ? '' : `, ${keylessIndex}`}) => {`).indent()
      .add('if (__wizzProblems.length > 0) return;')
      .add(node.key ? `const __wizzKey = ${itemVar}.${node.key};` : `const __wizzKey = ${keylessIndex};`)
      .add(`if (${list.recordsName}.has(__wizzKey)) __wizzProblems.push('Each block keys must be unique.');`)
      // The ordinal (the item's position in the delivered run) keys its
      // children's state slices the way the server keyed them.
      .add(`const __wizzRecord = __wizzHydrateListItem_${listId}(${itemVar}, __wizzParent, __wizzIndex${list.shape.hasComponents ? ', __wizzIndex - __wizzStart' : ''});`)
      .add('if (__wizzRecord) {').indent()
      .add(`${list.recordsName}.set(__wizzKey, __wizzRecord);`)
      .add('__wizzIndex += 1;')
      .dedent().add('}')
      .dedent().add('});')
      // The anchor must exist for future positional updates but cannot
      // survive HTML serialization, so hydration creates it after the run.
      .add(`${anchorRef} = document.createTextNode('');`)
      .add(`__wizzParent.insertBefore(${anchorRef}, __wizzParent.childNodes[__wizzIndex] || null);`)
      // The created anchor occupies a real child position of the parent (and
      // shifts any following siblings), so the consumed count includes it.
      .add('return __wizzIndex - __wizzStart + 1;')
      .dedent().add('}');
    builder.dedent();
    return list;
  }

  /**
   * Emits `__wizzHydrateListItem_<id>(item, parent, index[, ordinal])`, which
   * adopts one delivered item and returns its record, or pushes a problem and
   * returns null. The walk mirrors listScopes' create walk node for node:
   * `scope.updates` collects the record's (or a branch's) update statements,
   * `scope.drop` and `scope.nodes` name the owning scope's disposers and
   * top-level nodes, and `scope.ordinal` is the item's composed position.
   */
  function emitItemAdoption(listId, node, shape, outerOrdinal) {
    const itemRoot = shape.itemRoot;
    const ordinalParam = shape.hasComponents ? `__wizzOrdinal_${listId}` : null;
    const scope = {
      updates: [],
      drop: '__wizzDrop',
      nodes: null,
      ordinal: ordinalParam ? composeOrdinalSource(outerOrdinal, ordinalParam) : null
    };
    // Author expressions run in this scope, so its parameters and locals
    // carry the reserved `__wizz` prefix.
    builder.add(`function __wizzHydrateListItem_${listId}(${node.item}, __wizzParent, __wizzIndex${ordinalParam ? `, ${ordinalParam}` : ''}) {`).indent();
    const rootRef = `__wizzNode_${++referenceCounter}`;
    builder.add(`const ${rootRef} = __wizzParent.childNodes[__wizzIndex];`);
    // A component's rendered root occupies the item's position; its tag is
    // the child's own first check, as for a component tag anywhere else.
    builder.add(isComponentTag(itemRoot)
      ? `if (!${rootRef} || ${rootRef}.nodeType !== 1) {`
      : `if (!${rootRef} || ${rootRef}.nodeType !== 1 || __wizzNodeTag(${rootRef}) !== '${itemRoot.name.toLowerCase()}') {`).indent()
      .add(`__wizzProblems.push('expected <${itemRoot.name}> at index ' + __wizzIndex + ' of <' + __wizzNodeTag(__wizzParent) + '>, found ' + __wizzDescribe(${rootRef}));`)
      .add('return null;')
      .dedent().add('}');
    if (shape.ownsScope) builder.add('const __wizzDrop = [];');
    if (isComponentTag(itemRoot)) adoptItemComponent(itemRoot, rootRef, scope);
    else adoptItemElement(itemRoot, rootRef, scope);
    builder.add('return {').indent()
      .add(`node: ${rootRef},`);
    lists.emitRecordMembers(builder, node, shape, scope.updates);
    builder.dedent().add('};')
      .dedent().add('}');
  }

  // A verified element inside an item: its writes join the scope's updates,
  // its listeners wait in the pending queue (attached only once the whole
  // walk passes), and its children are adopted against a cursor, because
  // nested blocks make their positions dynamic.
  function adoptItemElement(elementNode, ref, scope) {
    for (const attribute of elementNode.attributes || []) {
      if (attribute.dynamic) {
        scope.updates.push(attributeWriteSource(ref, attribute.name, attribute.value, { bind: attribute.bind }));
      } else if (isEventAttribute(attribute)) {
        const { eventName, handler } = eventListenerParts(attribute, handlerSources);
        builder.add(`__wizzPendingListeners.push([${ref}, ${JSON.stringify(eventName)}, ${handler}, ${scope.drop}]);`);
      }
    }
    // Markers bracket blocks and split text runs; they are stripped first so
    // the remaining childNodes align with the flattened template children.
    builder.add(`__wizzStripComments(${ref});`);
    const cursorRef = `__wizzCursor_${++referenceCounter}`;
    builder.add(`let ${cursorRef} = 0;`);
    (elementNode.children || []).forEach((child) => adoptItemChild(child, ref, cursorRef, scope, false));
    builder.add(`if (${cursorRef} !== ${ref}.childNodes.length) {`).indent()
      .add(`__wizzProblems.push('expected ' + ${cursorRef} + ' child nodes in <' + __wizzNodeTag(${ref}) + '>, found ' + ${ref}.childNodes.length);`)
      .add('return null;')
      .dedent().add('}');
  }

  // A component inside an item is adopted through its hydratable module once
  // the whole walk passes, with the slice and head owner the server gave its
  // row; a mismatch inside it remounts inside its own root.
  function adoptItemComponent(componentNode, ref, scope) {
    const parts = itemComponentParts(componentNode);
    const keySource = itemSliceKeySource(componentNode, scope.ordinal);
    // Slot content inside an item: the shared emitter builds the slot object
    // (its fresh maker closes over the item), and the adopter below verifies
    // the delivered content when the child reaches its <wizz:slot>.
    const slotName = hasSlotContent(componentNode)
      ? lists.emitItemSlot(builder, componentNode, scope, (holder) => emitItemSlotAdopter(componentNode, scope, holder))
      : null;
    builder.add(`let ${parts.childVar} = null;`)
      .add('__wizzPendingAdoptions.push(() => {').indent()
      .add(`${parts.childVar} = __wizzHydrate_${componentNode.name}.hydrateRoot(${ref}, ${parts.propsSource}, __wizzReadSlice(__wizzState, ${keySource}), __wizzHeadOwner + "/" + ${keySource}${slotName ? `, ${slotName}` : ''});`)
      .add(`${scope.drop}.push(() => ${parts.childVar}.destroy());`)
      .dedent().add('});');
    if (parts.setPropsSource) scope.updates.push(parts.setPropsSource);
  }

  /**
   * Emits the adopter for slot content passed to a child inside an item. The
   * child calls `adopt(parent, start)` at its <wizz:slot> during its own
   * walk: the content is verified with the item walk (its own problems,
   * listeners, and adoptions, so a failure leaves nothing behind) and the
   * result is `{ scope, count, commit }`, or null. The child runs `commit`
   * only once its whole walk passed; it attaches the listeners, adopts the
   * content's children, and records the scope in the holder the item's
   * update reads.
   * @returns {string} The adopter's name.
   */
  function emitItemSlotAdopter(componentNode, scope, holder) {
    const name = `__wizzItemSlotAdopt_${++referenceCounter}`;
    const cursorRef = `__wizzCursor_${++referenceCounter}`;
    builder.add(`function ${name}(__wizzParent, __wizzStart) {`).indent()
      .add('const __wizzProblems = [];')
      .add('const __wizzPendingListeners = [];')
      .add('const __wizzPendingAdoptions = [];')
      .add('const __wizzSlotScope = { lists: [], drop: [], mounts: [], nodes: [] };')
      .add(`let ${cursorRef} = __wizzStart;`);
    const branch = { updates: [], drop: '__wizzSlotScope.drop', nodes: '__wizzSlotScope.nodes', ordinal: scope.ordinal };
    componentNode.children.forEach((child) => adoptItemChild(child, '__wizzParent', cursorRef, branch, true));
    lists.emitScopeUpdater(builder, '__wizzSlotScope.lists', branch.updates);
    builder.add(`return { scope: __wizzSlotScope, count: ${cursorRef} - __wizzStart, commit() {`).indent()
      .add('for (const __wizzPending of __wizzPendingListeners) __wizzPending[3].push(__wizzOn(__wizzPending[0], __wizzPending[1], __wizzPending[2]));')
      .add('for (const __wizzAdopt of __wizzPendingAdoptions) __wizzAdopt();')
      .add(`${holder} = __wizzSlotScope;`)
      .add(`__wizzSlotScope.drop.push(() => { if (${holder} === __wizzSlotScope) ${holder} = null; });`)
      .dedent().add('} };')
      .dedent().add('}');
    return name;
  }

  /**
   * Emits the adopter for slot content passed to a child outside any item,
   * at this function's scope. It verifies the content with this component's
   * own walk (into a scope record, with its own problems and pending queues),
   * capturing update targets as a branch does. `commit` attaches the
   * listeners, adopts the content's children, and records the scope in the
   * factory-scope holder (`__wizzSlotScope_<componentId>`) that the create
   * path's maker also fills.
   */
  function emitSlotAdopter(componentNode) {
    const id = componentNode.componentId;
    const cursorRef = nextReference();
    builder.add(`  function __wizzSlotAdopt_${id}(__wizzParent, __wizzStart) {`).indent()
      .add('  const __wizzProblems = [];')
      .add('  const __wizzPendingListeners = [];')
      .add('  const __wizzPendingAdoptions = [];')
      .add('  const __wizzSlotScope = { lists: [], drop: [], mounts: [], nodes: [] };')
      .add('  const __wizzSlotTargets = [];')
      .add(`  let ${cursorRef} = __wizzStart;`);
    // A <wizz:slot> forwarded inside this content (`<Panel><wizz:slot />
    // </Panel>`) commits with this content, never with the whole walk: if
    // the child that holds it remounts, the stale adoption must not commit.
    if (blocks.slots) builder.add('  let __wizzOwnSlotCommit = null;');
    const outerAdoptions = componentAdoptions;
    const outerTargets = branchTargets;
    componentAdoptions = [];
    branchTargets = [];
    branchDepth += 1;
    deferTargets = true;
    componentNode.children.forEach((child) => emitChild(child, '__wizzParent', cursorRef, '__wizzSlotScope', true));
    deferTargets = false;
    branchDepth -= 1;
    const slotAdoptions = componentAdoptions;
    const slotTargets = branchTargets;
    componentAdoptions = outerAdoptions;
    branchTargets = outerTargets;
    if (slotTargets.length > 0) builder.add(`  __wizzSlotScope.drop.push(() => { ${slotTargets.join(' = ')} = null; });`);
    builder.add('  if (__wizzProblems.length > 0) return null;')
      .add(`  return { scope: __wizzSlotScope, count: ${cursorRef} - __wizzStart, commit() {`).indent()
      .add('  for (const __wizzCapture of __wizzSlotTargets) __wizzCapture();');
    slotAdoptions.forEach(emitComponentAdoption);
    if (blocks.slots) builder.add('  if (__wizzOwnSlotCommit) __wizzOwnSlotCommit();');
    builder.add('  for (const __wizzPending of __wizzPendingListeners) __wizzPending[3].push(__wizzOn(__wizzPending[0], __wizzPending[1], __wizzPending[2]));')
      .add('  for (const __wizzAdopt of __wizzPendingAdoptions) __wizzAdopt();')
      .add(`  __wizzSlotScope_${id} = __wizzSlotScope;`)
      .add(`  __wizzSlotScope.drop.push(() => { if (__wizzSlotScope_${id} === __wizzSlotScope) __wizzSlotScope_${id} = null; });`)
      .dedent().add('  } };')
      .dedent().add('  }');
  }

  /**
   * Adopts this component's own <wizz:slot>. With parent content, the
   * parent's adopter verifies it (a null result is this walk's mismatch, so
   * this component remounts inside its root with the parent's maker); its
   * commit waits until the walk passes. Without, the fallback is adopted
   * like a branch. Either way the scope becomes this component's to drop,
   * and an anchor is created after the run, as for a block.
   */
  function emitOwnSlot(node, parentRef, cursorRef, sc, top) {
    builder.add('  if (__wizzProblems.length === 0) {').indent()
      .add('  if (__wizzSlot) {').indent()
      .add(`  const __wizzSlotAdoption = __wizzSlot.adopt ? __wizzSlot.adopt(${parentRef}, ${cursorRef}) : null;`)
      .add(`  if (!__wizzSlotAdoption) __wizzProblems.push('the slot content in <' + __wizzNodeTag(${parentRef}) + '> did not match');`)
      .add('  else {').indent()
      .add('  __wizzOwnSlot = __wizzSlotAdoption.scope;')
      .add(`  ${cursorRef} += __wizzSlotAdoption.count;`)
      .add('  __wizzOwnSlotCommit = __wizzSlotAdoption.commit;')
      .dedent().add('  }')
      .dedent().add('  } else {').indent()
      .add('  __wizzOwnSlot = { lists: [], drop: [], mounts: [], nodes: [] };');
    const fallback = hasSlotContent(node);
    if (fallback) {
      const outerTargets = branchTargets;
      branchTargets = [];
      branchDepth += 1;
      node.children.forEach((child) => emitChild(child, parentRef, cursorRef, '__wizzOwnSlot', true));
      branchDepth -= 1;
      if (branchTargets.length > 0) builder.add(`  if (__wizzProblems.length === 0) __wizzOwnSlot.drop.push(() => { ${branchTargets.join(' = ')} = null; });`);
      branchTargets = outerTargets;
    }
    builder.dedent().add('  }')
      .dedent().add('  }');
    const anchorName = `__wizzSlotAnchor_${++referenceCounter}`;
    builder.add('  if (__wizzProblems.length === 0) {')
      .add(`    const ${anchorName} = document.createTextNode('');`)
      .add(`    ${parentRef}.insertBefore(${anchorName}, ${parentRef}.childNodes[${cursorRef}] || null);`)
      .add(`    ${cursorRef} += 1;`);
    if (top) builder.add(`    ${sc}.nodes.push(${anchorName});`);
    if (fallback) builder.add(`    ${listsOf(sc)}.push((__wizzChanged) => { if (!__wizzSlot && __wizzOwnSlot) for (const __wizzSlotUpdate of __wizzOwnSlot.lists) __wizzSlotUpdate(__wizzChanged); });`);
    builder.add(`    ${dropOf(sc)}.push((__wizzDetach) => { if (__wizzOwnSlot) __wizzDropScope(__wizzOwnSlot, __wizzDetach ? ${parentRef} : null); });`)
      .add('  }');
  }

  function adoptItemChild(child, parentRef, cursorRef, scope, top) {
    const found = (ref) => `' at index ' + ${cursorRef} + ' of <' + __wizzNodeTag(${parentRef}) + '>, found ' + __wizzDescribe(${ref})`;
    if (child.type === 'Text' || child.type === 'Expression') {
      const ref = `__wizzNode_${++referenceCounter}`;
      // The delivered markup escaped expression output; the browser's parser
      // decoded it again, so the comparison is against the raw runtime value.
      const expected = child.type === 'Text' ? JSON.stringify(child.value) : `String(${child.value})`;
      builder.add(`const ${ref} = ${parentRef}.childNodes[${cursorRef}];`)
        .add(`if (!${ref} || ${ref}.nodeType !== 3 || ${ref}.nodeValue !== ${expected}) {`).indent()
        .add(`__wizzProblems.push('expected ${child.type === 'Text' ? 'text' : 'expression text'}' + ${found(ref)});`)
        .add('return null;')
        .dedent().add('}');
      if (child.type === 'Expression') scope.updates.push(`${ref}.nodeValue = String(${child.value});`);
      if (top) builder.add(`${scope.nodes}.push(${ref});`);
      builder.add(`${cursorRef} += 1;`);
      return;
    }
    if (child.type === 'Element') {
      const ref = `__wizzNode_${++referenceCounter}`;
      const tagCheck = isComponentTag(child) ? '' : ` || __wizzNodeTag(${ref}) !== '${child.name.toLowerCase()}'`;
      builder.add(`const ${ref} = ${parentRef}.childNodes[${cursorRef}];`)
        .add(`if (!${ref} || ${ref}.nodeType !== 1${tagCheck}) {`).indent()
        .add(`__wizzProblems.push('expected <${child.name}>' + ${found(ref)});`)
        .add('return null;')
        .dedent().add('}');
      // An adopted child leaves its root in place on destroy, so a branch
      // tracks every top-level root, component or not, for removal.
      if (top) builder.add(`${scope.nodes}.push(${ref});`);
      builder.add(`${cursorRef} += 1;`);
      if (isComponentTag(child)) adoptItemComponent(child, ref, scope);
      else adoptItemElement(child, ref, scope);
      return;
    }
    if (child.type === 'IfBlock') {
      adoptItemIf(child, parentRef, cursorRef, scope, top);
      return;
    }
    if (child.type === 'EachBlock') {
      adoptNestedList(child, parentRef, cursorRef, scope, top);
      return;
    }
    // The parser produces no other node type inside an element.
    throw compilerDiagnostic(CODES.generator.hydrationEachUnsupportedNode, `Hydration does not support ${child.type} nodes inside each blocks.`);
  }

  // An if block inside an item: the delivered branch (selected by the same
  // test the server evaluated, with the same item) is adopted into a scope
  // record that the block then owns as if one of its makers had built it.
  // The makers are emitted here, inside the item, so a later change of
  // branch closes over this item's variable.
  function adoptItemIf(node, parentRef, cursorRef, scope, top) {
    const id = ++referenceCounter;
    const scopeName = `__wizzItemIfScope_${id}`;
    const keyName = `__wizzItemIfKey_${id}`;
    const anchorName = `__wizzItemIfAnchor_${id}`;
    const blockName = `__wizzItemIf_${id}`;
    const makers = lists.emitItemMakers(builder, node, id);
    builder.add(`const ${scopeName} = { lists: [], drop: [], mounts: [], nodes: [] };`)
      .add(`let ${keyName} = 0;`);
    const adoptBranch = (children) => {
      const branch = { updates: [], drop: `${scopeName}.drop`, nodes: `${scopeName}.nodes`, ordinal: scope.ordinal };
      children.forEach((child) => adoptItemChild(child, parentRef, cursorRef, branch, true));
      lists.emitScopeUpdater(builder, `${scopeName}.lists`, branch.updates);
    };
    builder.add(`if (${node.test}) {`).indent()
      .add(`${keyName} = 1;`);
    adoptBranch(node.consequent || []);
    builder.dedent();
    if (node.alternate) {
      builder.add('} else {').indent();
      adoptBranch(node.alternate);
      builder.dedent();
    }
    builder.add('}');
    // The anchor occupies a real child position after the adopted run, so
    // the cursor moves past it.
    builder.add(`const ${anchorName} = document.createTextNode('');`)
      .add(`${parentRef}.insertBefore(${anchorName}, ${parentRef}.childNodes[${cursorRef}] || null);`)
      .add(`${cursorRef} += 1;`);
    if (top) builder.add(`${scope.nodes}.push(${anchorName});`);
    builder.add(`const ${blockName} = __wizzIfBlock(${parentRef}, ${anchorName}, () => (${node.test}), ${makers}, ${keyName}, ${scopeName});`)
      .add(`${scope.drop}.push(${blockName}.drop);`);
    scope.updates.push(`${blockName}.sync(null, true, null);`);
  }

  // A list inside an item: its machinery is emitted inside the item, so each
  // row owns its records, and its rows are adopted from the cursor.
  function adoptNestedList(node, parentRef, cursorRef, scope, top) {
    const listId = ++referenceCounter;
    const list = emitListMachinery(listId, node, scope.ordinal);
    builder.add(`${cursorRef} += __wizzHydrateList_${listId}(${parentRef}, ${cursorRef});`)
      .add('if (__wizzProblems.length > 0) return null;');
    if (top) builder.add(`${scope.nodes}.push(__wizzAnchor_${listId});`);
    const drop = listDropSource(list.recordsName, parentRef, list.shape, top);
    if (drop) builder.add(`${scope.drop}.push(${drop});`);
    scope.updates.push(`${list.updateName}(${node.collection});`);
  }

  function walkChildren(elementNode, parentRef, sc = null) {
    const children = elementNode.children || [];
    // Hydration markers are stripped before anything else so the remaining
    // childNodes align one-to-one with the flattened template children.
    builder.add('  if (__wizzProblems.length === 0) {');
    builder.add(`    __wizzStripComments(${parentRef});`);
    builder.add('  }');
    const cursorRef = nextReference();
    builder.add(`  let ${cursorRef} = 0;`);

    children.forEach((child) => emitChild(child, parentRef, cursorRef, sc, false));

    // Every template position was consumed: the flattened child count must
    // match exactly, including the empty run an untaken branch leaves behind.
    builder.add('  if (__wizzProblems.length === 0) {');
    builder.add(`    if (${cursorRef} !== ${parentRef}.childNodes.length) {`);
    builder.add(`      __wizzProblems.push('expected ' + ${cursorRef} + ' child nodes in <' + __wizzNodeTag(${parentRef}) + '>, found ' + ${parentRef}.childNodes.length);`);
    builder.add('    }');
    builder.add('  }');
  }

  // Emits the adoption of one flattened child at the cursor: the shared step
  // of walkChildren, branch adoption, slot fallbacks, and slot adopters.
  function emitChild(child, parentRef, cursorRef, childScope, top) {
      if (child.type === 'Text') {
        emitTextChild(child, parentRef, cursorRef, childScope, top);
        return;
      }
      if (child.type === 'Expression') {
        emitExpressionChild(child, parentRef, cursorRef, childScope, top);
        return;
      }
      if (child.type === 'Element') {
        if (importedNames.has(child.name)) {
          const ref = emitComponentChild(child, parentRef, cursorRef);
          // A self-adopted child leaves its root in place on destroy (the
          // root belongs to this tree), so a branch tracks the root of a tag
          // at its top level and removes it with the branch's other nodes.
          if (top) builder.add(`  if (__wizzProblems.length === 0) ${childScope}.nodes.push(${ref});`);
          componentAdoptions.push({ node: child, ref, sc: childScope, conditional: branchDepth > 0 });
          return;
        }
        emitElementChild(child, parentRef, cursorRef, childScope, top);
        return;
      }
      if (child.type === 'IfBlock') {
        emitIfBlock(child, parentRef, cursorRef, (branchChild, branchScope, branchTop) => emitChild(branchChild, parentRef, cursorRef, branchScope, branchTop), childScope, top);
        return;
      }
      if (child.type === 'EachBlock') {
        emitEachBlock(child, parentRef, cursorRef, childScope, top);
        return;
      }
      if (child.type === 'Slot') {
        emitOwnSlot(child, parentRef, cursorRef, childScope, top);
        return;
      }
      throw compilerDiagnostic(CODES.generator.hydrationUnsupportedNode, `Hydration does not support ${child.type} nodes.`);
  }

  // Emits the adoption of one component tag through its hydratable module.
  // Slot content goes along as `{ make, adopt }`: the create path's maker
  // for a fresh mount, and the adopter for the delivered content.
  function emitComponentAdoption(adoption) {
    const componentNode = adoption.node;
    const idLiteral = JSON.stringify(String(componentNode.componentId));
    const headOwnerArg = headActive ? `, __wizzHeadOwner + ${JSON.stringify(`/${componentNode.componentId}`)}` : '';
    const slotted = hasSlotContent(componentNode);
    const slotArg = slotted ? `, { make: __wizzSlotMake_${componentNode.componentId}, adopt: __wizzSlotAdopt_${componentNode.componentId} }` : '';
    const childName = `__wizzChild_${componentNode.componentId}`;
    const hasReactiveProps = (componentNode.attributes || []).some((attribute) => attribute.dynamic && attribute.dependencies?.length > 0);
    // A tag in any conditional branch has a ref only when its branch was the
    // one delivered; an untaken branch leaves ref null (and a reactive branch
    // mounts its children later when the branch is created).
    builder.add(adoption.conditional
      ? `  if (__wizzProblems.length === 0 && ${adoption.ref}) {`
      : '  if (__wizzProblems.length === 0) {').indent();
    builder.add(`    const __wizzSlice_${componentNode.componentId} = __wizzReadSlice(__wizzState, ${idLiteral});`);
    builder.add(`    const ${childName} = __wizzHydrate_${componentNode.name}.hydrateRoot(${adoption.ref}, ${buildComponentPropsSource(componentNode)}, __wizzSlice_${componentNode.componentId}${headOwnerArg}${slotArg});`);
    if (adoption.sc) {
      // Owned by the branch scope rather than the component-wide list, so
      // replacing the branch destroys the child.
      builder.add(hasReactiveProps
        ? `    ${adoption.sc}.drop.push(() => { ${childName}.destroy(); __wizzComponent_${componentNode.componentId} = null; });`
        : `    ${adoption.sc}.drop.push(() => ${childName}.destroy());`);
    } else {
      builder.add(`    __wizzChildren.push(${childName});`);
    }
    if (hasReactiveProps) {
      builder.add(`    __wizzComponent_${componentNode.componentId} = ${childName};`);
    }
    if (slotted) {
      // The slot content's nested blocks run on this component's updates.
      const holder = `__wizzSlotScope_${componentNode.componentId}`;
      builder.add(`    ${listsOf(adoption.sc)}.push((__wizzChanged) => { if (${holder}) for (const __wizzSlotUpdate of ${holder}.lists) __wizzSlotUpdate(__wizzChanged); });`);
    }
    builder.dedent().add('  }');
  }

  let componentAdoptions = [];
  // Slot adopters for every tag outside an {#each} that passes slot content
  // (tags inside items get theirs inside the item's adoption function).
  (function collectSlotted(node, insideEach) {
    if (node.type === 'Element' && !insideEach && importedNames.has(node.name) && hasSlotContent(node)) emitSlotAdopter(node);
    if (node.type === 'IfBlock') {
      (node.consequent || []).forEach((child) => collectSlotted(child, insideEach));
      (node.alternate || []).forEach((child) => collectSlotted(child, insideEach));
      return;
    }
    (node.children || []).forEach((child) => collectSlotted(child, insideEach || node.type === 'EachBlock'));
  })(rootNode, false);
  if (rootIsComponent) {
    if (rootNode.componentId == null) {
      throw compilerDiagnostic(CODES.generator.missingComponentId, `Component <${rootNode.name}> is missing its componentId; run the analyzer before generation.`);
    }
    // Adopted like any other tag once the walk passes, on the root node.
    componentAdoptions.push({ node: rootNode, ref: '__wizzRoot', sc: null, conditional: false });
  } else {
    emitTargetCapture('__wizzRoot', rootNode);
    emitDataWizzIdCheck('__wizzRoot', rootNode);
    emitListenerCollection('__wizzRoot', rootNode);
    walkChildren(rootNode, '__wizzRoot');
  }

  // Component adoption runs only after the whole walk passes: a mismatching
  // parent falls back to a full client render, which mounts its own children.
  componentAdoptions.forEach(emitComponentAdoption);
  if (itemAdoptions) {
    builder.add('  if (__wizzProblems.length === 0) for (const __wizzAdopt of __wizzPendingAdoptions) __wizzAdopt();');
  }
  // The parent's content in this component's slot adopts its own listeners
  // and children once this walk has passed.
  if (blocks.slots) builder.add('  if (__wizzProblems.length === 0 && __wizzOwnSlotCommit) __wizzOwnSlotCommit();');

  // Consume the run only after every claim succeeded: any node still tagged
  // with a delivery owner was not adopted by any component, so the delivery
  // does not match the client tree. Claimed titles have been moved to the
  // front of document.head by __wizzClaimHead; they carry no delivery tag
  // anymore, so leftovers are position-independent. Delivered styles carry no
  // delivery tag by design (they are adopted by scope at apply time), so the
  // check treats an absent attribute as claimed — the loose `!= null` covers
  // both the DOM's null and the test shims' undefined.
  if (headActive) {
    builder.add('  if (__wizzProblems.length === 0 && __wizzRun) {').indent();
    builder.add("    const __wizzLeftover = __wizzRun.nodes.filter((node) => node.getAttribute && node.getAttribute('data-wizz-head-id') != null);");
    builder.add('    if (__wizzLeftover.length > 0) {');
    builder.add("      __wizzProblems.push(__wizzLeftover.length + ' delivered head nodes were never claimed');");
    builder.add('    } else {');
    builder.add('      __wizzRun.startMarker.parentNode.removeChild(__wizzRun.startMarker);');
    builder.add('      __wizzRun.endMarker.parentNode.removeChild(__wizzRun.endMarker);');
    builder.add('    }');
    builder.dedent().add('  }');
  }

  builder.add('  if (__wizzProblems.length > 0) {').indent();
  // Under quietConsole (wizz build --compact) the fallback below still runs;
  // only the development message goes.
  if (options.quietConsole !== true) {
    builder.add("    console.warn('[wizz] hydration mismatch: ' + __wizzProblems.join('; ') + '. Falling back to client rendering.');");
  }
  if (headActive) {
    // A failed adoption must leave no head fragments behind: the fresh mount
    // re-applies this component's head, so adopted slices are released and
    // unclaimed delivery remains are stripped — the whole run for a page,
    // only the component's own slice for a nested remount.
    builder.add('    if (__wizzHeadNodes) __wizzReleaseHead(__wizzHeadNodes);');
    builder.add('    if (!__wizzAdoptSelf) {');
    builder.add('      if (__wizzRun) __wizzStripHeadRun();');
    builder.add('    } else {');
    builder.add('      __wizzStripOwnedHeadSlice(__wizzHeadOwner);');
    builder.add('    }');
  }
  builder.add('    while (__wizzHost.childNodes.length > 0) __wizzHost.removeChild(__wizzHost.childNodes[0]);');
  builder.add('    return null;');
  builder.dedent().add('  }');
  builder.add(blocks.scopedListeners
    ? '  __wizzPendingListeners.forEach((pending) => { if (pending[3]) pending[3].push(__wizzOn(pending[0], pending[1], pending[2])); else __wizzListen(pending[0], pending[1], pending[2]); });'
    : '  __wizzPendingListeners.forEach((pending) => __wizzListen(pending[0], pending[1], pending[2]));');
  builder.add(headActive
    ? '  return { node: __wizzRoot, __wizzChildren, __wizzLists, __wizzOwnHead: __wizzHeadNodes };'
    : '  return { node: __wizzRoot, __wizzChildren, __wizzLists };');
  builder.dedent().add('}');

  return builder.generate();
}

/**
 * Reports whether the template renders any imported component tag, including
 * inside each bodies. IfBlock.children aliases its consequent, so walking
 * consequent plus alternate covers every branch exactly once. Must agree with
 * componentGenerator's renderedImportNames, which gates the same head
 * machinery and the child hydration imports.
 */
function componentTagsExist(templateAST, importedNames) {
  const scan = (node) => {
    if (node.type === 'Element') {
      if (importedNames.has(node.name)) return true;
      return (node.children || []).some(scan);
    }
    if (node.type === 'IfBlock') {
      return (node.consequent || []).some(scan) || (node.alternate || []).some(scan);
    }
    // Each bodies, and a <wizz:slot>'s fallback content, render tags too.
    if (node.type === 'EachBlock' || node.type === 'Slot') return (node.children || []).some(scan);
    return false;
  };
  return (templateAST.children || []).some(scan);
}

/** Reports whether any each block in the template renders a component tag. */
function eachComponentsExist(templateAST) {
  const scan = (node) => {
    if (node.type === 'EachBlock') return eachHasComponents(node);
    if (node.type === 'IfBlock') {
      return (node.consequent || []).some(scan) || (node.alternate || []).some(scan);
    }
    return (node.children || []).some(scan);
  };
  return (templateAST.children || []).some(scan);
}

module.exports = { generateHydrationFunction };
