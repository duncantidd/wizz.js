// src/compiler/generator/serverGenerator.js
const { CodeBuilder } = require('./codeBuilder');
const { assertAuthorNames } = require('./reservedNames');
const { CODES, compilerDiagnostic } = require('../diagnostics.js');
const { findReactiveMutations } = require('./assignmentInterceptor');
const { rewritePersistInitializers } = require('./persistInitializer');
const { buildComponentPropsSource } = require('./templateParts');
const { scopeCss } = require('../analyzer/cssScanner.js');
const { VERSIONS } = require('../version.js');
const { isBooleanAttribute } = require('./attributePolicy');
const { eachHasComponents, itemSliceKeySource, composeOrdinalSource } = require('./blockScopes');
const { hasSlotContent } = require('./listScopes');

// Server half of the dynamic-attribute policy (see attributePolicy.js): an
// expression yielding the serialized ` name="value"` fragment, or '' when the
// attribute is absent. Boolean attributes render bare when truthy; any other
// attribute is omitted for null/undefined and escaped otherwise. Attribute
// names come from the template parser and are emitted as compile-time
// literals, so only values reach the escaper.
function serverAttributeSource(name, valueSource) {
  if (isBooleanAttribute(name)) return `((${valueSource}) ? ${JSON.stringify(` ${name}`)} : '')`;
  return `((__wizzV) => __wizzV == null ? '' : ${JSON.stringify(` ${name}="`)} + __wizzEscapeAttribute(__wizzV) + '"')(${valueSource})`;
}

// Elements the HTML parser treats as empty. The server target omits their end
// tag, and the renderable gate refuses to give them children because real
// browsers re-parent such content and would break hydration alignment.
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

// Defined flush-left and emitted verbatim via Function.prototype.toString so
// the compile-time escaping applied to static template content and the
// runtime escaping applied to expression output are provably the same
// implementation. The `__wizz` prefix is reserved for the framework; author
// identifiers (props, state, functions) cannot collide with these names.
function __wizzEscapeText(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
function __wizzEscapeAttribute(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
function __wizzSerializeInitialState(state) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('serializeInitialState expects a state object.');
  }
  return '<script type="application/wizz-state">' + JSON.stringify(state).replace(/</g, '\\u003c') + '</script>';
}

/**
 * Reports whether the analyzed template contains only the surface the server
 * target renders: elements, text, interpolations, dynamic attributes,
 * `{#if}` conditionals (the initially-taken branch), `{#each}` lists (the
 * initial collection), and imported component tags whose import the caller
 * has vouched for as server-renderable.
 *
 * Component eligibility cannot be decided inside the compiler — rendering
 * `<Counter>` renders Counter's own template, which the compiler never sees
 * from a single source string. `options.componentServerRenderable` maps an
 * import name to `true` when a server build exists for it. A missing or
 * false entry conservatively rejects the tag, which keeps the milestone 12
 * behavior for callers that pass no options at all.
 *
 * Both targets must agree on the surface, so these rules mirror the browser
 * generator exactly: `{#each}` bodies hold one root element (or component
 * tag), and nested `{#if}`/`{#each}` blocks inside it are gated like any
 * other (listScopes' describeList; event directives are validated and never
 * rendered), component tags take no children and no event
 * directives (buildComponentPropsSource), and event directives on regular
 * elements are validated with identical messages. Only the first root
 * element is rendered by both targets, so root-level nodes are not gated.
 * @param {Object} astPayload - The analyzed handoff payload.
 * @param {Object} [options] - Gate options.
 * @param {Object<string, boolean>} [options.componentServerRenderable] -
 *   Import names vouched for as having server-renderable builds.
 * @param {Object<string, string>} [options.componentIneligibilityReasons] -
 *   Import names mapped to the child's own gate failure, chained into the
 *   thrown diagnostic so the deepest blocking construct is identifiable.
 * @throws {SyntaxError} When the template exceeds the server-renderable surface.
 */
function assertServerRenderable(astPayload, options = {}) {
  const templateAST = astPayload.template;
  const importedNames = new Set((astPayload.imports || []).map((component) => component.name));
  const componentServerRenderable = (options && options.componentServerRenderable) || {};

  // Reactive state names feed the serialized state snapshot and the generated
  // bindings; the `__wizz` prefix and `__proto__` are reserved or unsafe.
  // Declarations carry no source location, so these errors are path-prefixed
  // by the file-aware error augmenter without a code frame.
  for (const declaration of astPayload.script || []) {
    if (declaration.type === 'VariableDeclaration' && declaration.isReactive
      && (declaration.name === '__proto__' || declaration.name.startsWith('__wizz'))) {
      throw compilerDiagnostic(CODES.generator.reactiveNameInServer, `Reactive state name '${declaration.name}' is not allowed in server-rendered components.`);
    }
  }

  const where = (node) => `${node.loc.start.line}:${node.loc.start.column}`;

  const assertEventDirective = (attribute) => {
    const eventName = attribute.name.slice(3);
    const handlerExpression = attribute.value?.trim();
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(eventName)) {
      throw compilerDiagnostic(CODES.generator.invalidEventDirective, `Invalid event directive '${attribute.name}'.`);
    }
    if (!handlerExpression) {
      throw compilerDiagnostic(CODES.generator.eventMissingHandler, `Event directive '${attribute.name}' requires a handler expression.`);
    }
  };

  const assertComponentTag = (node) => {
    if (componentServerRenderable[node.name] !== true) {
      const reason = options && options.componentIneligibilityReasons
        ? options.componentIneligibilityReasons[node.name]
        : undefined;
      const suffix = reason
        ? ` Underlying reason: ${reason}`
        : ' No server-renderable build was provided for this import.';
      throw compilerDiagnostic(CODES.generator.serverUnsupportedComponent, `Server rendering does not support component tags; <${node.name}> cannot be rendered server-side at ${where(node)}.${suffix}`);
    }
    // Children are slot content (milestone 25): the walk gates them like
    // the rest of this template.
    for (const attribute of node.attributes || []) {
      if (attribute.name.startsWith('on:')) {
        throw compilerDiagnostic(CODES.generator.eventOnComponent, `Event directive '${attribute.name}' is not supported on component <${node.name}>; component attributes become props at ${where(node)}.`);
      }
    }
  };

  const assertElement = (node) => {
    if (importedNames.has(node.name)) {
      assertComponentTag(node);
      return;
    }
    if (VOID_ELEMENTS.has(node.name.toLowerCase()) && node.children && node.children.length > 0) {
      throw compilerDiagnostic(CODES.generator.voidWithChildren, `Void element <${node.name}> cannot have children at ${where(node)}.`);
    }
    for (const attribute of node.attributes || []) {
      if (attribute.name.startsWith('on:')) assertEventDirective(attribute);
    }
  };

  // Each bodies mirror the browser target's item shape: one root element or
  // component tag. Everything inside the item, nested `{#if}`/`{#each}`
  // blocks included, is gated by the same walk as the rest of the template:
  // component tags need a vouched server build and take no children or
  // `on:`, and event directives are client-only and validated like any
  // other (the markup never carries them).
  const assertEachBody = (node) => {
    const contentNodes = node.children.filter((child) => child.type !== 'Text' || child.value.trim() !== '');
    if (contentNodes.length !== 1 || contentNodes[0].type !== 'Element') {
      throw compilerDiagnostic(CODES.generator.eachRootCount, `Each blocks must contain exactly one root element at ${where(node)}.`);
    }
    walk(contentNodes[0]);
  };

  const walk = (node) => {
    if (node.type === 'IfBlock') {
      (node.consequent || []).forEach(walk);
      (node.alternate || []).forEach(walk);
      return;
    }
    if (node.type === 'Slot') {
      (node.children || []).forEach(walk);
      return;
    }
    if (node.type === 'EachBlock') {
      assertEachBody(node);
      return;
    }
    if (node.type === 'Element') {
      assertElement(node);
      (node.children || []).forEach(walk);
    }
  };

  // Only the first Element child renders on either target, so only its
  // subtree is gated. A component tag may be that root (milestone 25 step
  // 4): it is gated like any other tag, slot content included.
  const rootNode = (templateAST.children || []).find(node => node.type === 'Element');
  if (!rootNode) {
    throw compilerDiagnostic(CODES.generator.missingRootElement, 'Component template must contain a root element.');
  }
  walk(rootNode);
}

/**
 * Generates the server module for a component: a pure string-rendering target
 * that never touches DOM APIs. Imported component tags render recursively —
 * the module imports the child's server module and embeds its HTML at the tag
 * position, collecting each child's state snapshot under the reserved
 * `__wizz.components` state key (only when the template contains component
 * tags, keeping component-free output byte-identical to milestone
 * 12).
 *
 * A top-level `<wizz:head>` block renders into a separate `head` string
 * returned alongside `{ html, state }` as `{ html, head, state }`: never body
 * markup, always escaped through the same helpers, and always tagged with the
 * owning render's identity (`options.headOwner`, defaulting to the page's
 * `'r'`) so the hydration walk can adopt the delivered run per component.
 * Child component heads bubble up in tree order through the parent's head
 * parts. Head-free, component-free components keep their previous output.
 * @param {Object} astPayload - The final analyzed handoff payload.
 * @param {Object} [options] - Options forwarded to the renderable gate; see
 *   assertServerRenderable. `options.filePath` qualifies title locations in
 *   the emitted `data-wizz-loc` diagnostics.
 * @returns {string} The generated JavaScript module (ESM source).
 */
function generateServerComponent(astPayload, options = {}) {
  assertServerRenderable(astPayload, options);
  assertAuthorNames(astPayload);

  const builder = new CodeBuilder();
  const props = astPayload.props || [];
  const templateAST = astPayload.template;
  const rootNode = templateAST.children.find(node => node.type === 'Element');
  const stateVars = (astPayload.script || [])
    .filter(declaration => declaration.type === 'VariableDeclaration' && declaration.isReactive && !declaration.isProp);
  const componentImports = astPayload.imports || [];
  const importedNames = new Set(componentImports.map((component) => component.name));

  // Prop bindings are parent-owned and read-only, with the same error
  // contract as the browser module.
  if (props.length > 0 && astPayload.rawScript) {
    const propMutations = findReactiveMutations(astPayload.rawScript, props.map((prop) => prop.name));
    if (propMutations.length > 0) {
      const first = propMutations[0];
      throw compilerDiagnostic(CODES.generator.propAssignment, `Props are read-only: '${first.name}' cannot be assigned inside the component at ${first.line}:${first.column}.`);
    }
  }

  // Only imports the template actually renders are emitted, so an unused
  // import that failed the gate can never break module loading.
  const usedImportNames = new Set();
  const collectUsed = (node) => {
    if (node.type === 'Element' && importedNames.has(node.name)) usedImportNames.add(node.name);
    // A component tag's children (slot content) render too.
    (node.children || []).forEach(collectUsed);
    (node.consequent || []).forEach(collectUsed);
    (node.alternate || []).forEach(collectUsed);
  };
  (templateAST.children || []).forEach(collectUsed);
  const hasComponentTags = usedImportNames.size > 0;

  // Head machinery turns on when this component owns head markup, owns a
  // style block (styles hoist through the same head run), or when a child's
  // head/style must bubble through it. Gating on static presence keeps
  // head-free, component-free output byte-identical.
  // A linked stylesheet (extractedStyles) delivers the CSS instead; the client
  // build compiled with the same flag expects no delivered <style>.
  const hasStyleMarkup = astPayload.style != null && options.extractedStyles !== true;
  const hasHeadMarkup = astPayload.head != null || hasStyleMarkup || hasComponentTags;

  builder.add(`// Generated by Wizz ${VERSIONS.compiler} (component syntax ${VERSIONS.syntax}, server output ${VERSIONS.output}). Edits will be overwritten.`);
  builder.add('');
  builder.add('// Server rendering target. renderComponent(props) executes the component\'s trusted');
  builder.add('// top-level script and template to produce an HTML string plus a JSON-safe');
  builder.add('// snapshot of the reactive state. It never touches DOM APIs.');
  builder.add('');

  // Child server modules are imported, not inlined: the build mirrors the
  // source layout into the output directory, so a component's relative
  // specifier resolves identically beside the generated module. The optional
  // moduleQuery decorates those specifiers so a long-lived development
  // server's in-process module cache re-evaluates the whole child graph
  // after a rebuild — queries never propagate through static imports, so
  // without it a cached child module would keep serving stale markup and
  // styles. Production builds omit the option and emit clean specifiers.
  const moduleQuery = typeof options.moduleQuery === 'string' ? options.moduleQuery : '';
  if (moduleQuery !== '' && !/^\?[A-Za-z0-9._%+=-]*$/.test(moduleQuery)) {
    throw new TypeError(`moduleQuery must be a URL query string starting with '?' or empty: ${JSON.stringify(moduleQuery)}`);
  }
  const emittedImports = new Set();
  for (const component of componentImports) {
    if (!usedImportNames.has(component.name) || emittedImports.has(component.name)) continue;
    emittedImports.add(component.name);
    const serverPath = component.source.replace(/\.wizz$/, '.server.js') + moduleQuery;
    builder.add(`import * as __wizzServer_${component.name} from ${JSON.stringify(serverPath)};`);
  }
  if (emittedImports.size > 0) builder.add('');

  // The escaping helpers are emitted from their in-generator definitions so
  // static and dynamic escaping share one implementation.
  builder.add(__wizzEscapeText.toString());
  builder.add('');
  builder.add(__wizzEscapeAttribute.toString());
  builder.add('');
  builder.add(__wizzSerializeInitialState.toString());
  builder.add('export { __wizzSerializeInitialState as serializeInitialState };');
  builder.add('');

  // A <wizz:slot> renders `__wizzOptions.slot()`, the parent's slot content.
  const hasSlot = (function findSlot(node) {
    return node.type === 'Slot'
      || (node.children || []).some(findSlot)
      || (node.consequent || []).some(findSlot)
      || (node.alternate || []).some(findSlot);
  })(templateAST);
  builder.add(hasHeadMarkup || hasSlot
    ? 'export function renderComponent(__wizzProps = {}, __wizzOptions = {}) {'
    : 'export function renderComponent(__wizzProps = {}) {')
        .indent();

  if (hasHeadMarkup) {
    // Identity of this render's head slice: pages own the root run; nested
    // components receive a scoped owner path from their parent's generator.
    builder.add('// Head identity for this render: the page owns the root run; nested');
    builder.add('// components receive a scoped owner path from their parent.');
    builder.add(`const __wizzHeadOwner = (__wizzOptions && typeof __wizzOptions.headOwner === 'string' && __wizzOptions.headOwner) || 'r';`);
    // Scoped-style dedup accumulator, threaded down the render tree through
    // options.styleScopes: the page render creates one array and every child
    // renderComponent receives the same instance, so a component imported by
    // several pages (or rendered several times on one page) injects its style
    // exactly once per document.
    builder.add(`const __wizzStyleScopes = (__wizzOptions && Array.isArray(__wizzOptions.styleScopes) && __wizzOptions.styleScopes) || [];`);
    builder.add('');
  }

  // --- Props: same binding contract as the browser module. ---
  builder.add('// --- Props ---');
  props.forEach(({ name, defaultValue }) => {
    builder.add(defaultValue === null
      ? `let ${name} = __wizzProps.${name};`
      : `let ${name} = __wizzProps.${name} !== undefined ? __wizzProps.${name} : (${defaultValue});`);
  });
  if (props.length > 0) builder.add('');

  // --- Developer logic: trusted execution, verbatim. Reactive assignment
  // --- interception is intentionally not applied; there is no reactive
  // --- update loop server-side.
  builder.add('// --- Developer Logic ---');
  if (astPayload.rawScript) {
    // analyzeDependencies strips import declarations from rawScript when each
    // sits on its own line; a line-packed script leaves them in, and a static
    // import inside renderComponent would be a module-load SyntaxError. Fail
    // at compile time with a clear message instead.
    if (/^\s*import\s*[A-Za-z0-9_$*{']/.test(astPayload.rawScript)) {
      throw compilerDiagnostic(CODES.generator.serverImportLines, 'Import statements must each be on their own line inside the component script.');
    }
    // persist() markers render as their plain defaults: the server has no
    // storage, so persistent state is client-authoritative and the persisted
    // value lands at hydration through the client module's own read.
    const serverScript = rewritePersistInitializers(
      astPayload.rawScript,
      astPayload.script,
      (declaration) => `(${declaration.defaultValue})`
    );
    serverScript.split('\n').forEach(line => builder.add(line));
  }

  // --- Lifecycle hooks are part of the author surface; the server collects
  // --- them as no-ops so hook registrations never throw and never run.
  builder.add('// --- Lifecycle hooks (registered, never invoked server-side) ---');
  builder.add('function onMount(hook) {}');
  builder.add('function onDestroy(hook) {}');
  builder.add('');

  builder.add('// --- Template ---');
  builder.add("const __wizzParts = [];");
  if (hasHeadMarkup) {
    builder.add("const __wizzHeadParts = [];");
  }
  if (hasComponentTags) {
    builder.add('const __wizzChildStates = {};');
  }

  const isTextLike = (node) => node.type === 'Text' || node.type === 'Expression';
  // Position counter of the each item being emitted (null outside items).
  let itemOrdinal = null;
  let eachCounter = 0;
  let listCounter = 0;

  function emitChildren(builder, children) {
    let previousWasTextLike = false;
    children.forEach((child) => {
      // Adjacent text-like children would merge into one DOM text node when
      // the browser parses the delivered markup, breaking the positional
      // childNodes targeting used by reactive updates. An empty comment
      // forces the parser to split them; comments cannot appear in Wizz
      // templates, so the marker is unambiguous.
      if (isTextLike(child) && previousWasTextLike) {
        builder.add("__wizzParts.push('<!-- -->');");
      }
      emitNode(builder, child);
      // An each block renders nothing when its collection is empty, so the
      // text before it stays "previous" for the text after it, across any
      // number of consecutive lists (the whitespace around a formatted
      // `{#each}` is the common case). The marker above then separates them.
      if (child.type !== 'EachBlock') previousWasTextLike = isTextLike(child);
    });
  }

  function emitNode(builder, node) {
    if (node.type === 'Text') {
      builder.add(`__wizzParts.push(${JSON.stringify(__wizzEscapeText(node.value))});`);
      return;
    }
    if (node.type === 'Expression') {
      builder.add(`__wizzParts.push(__wizzEscapeText(String(${node.value})));`);
      return;
    }
    if (node.type === 'Element') {
      if (importedNames.has(node.name)) {
        emitComponentTag(builder, node);
        return;
      }
      emitElement(builder, node);
      return;
    }
    if (node.type === 'Slot') {
      // The parent's content when it passed some, else the fallback. Markers
      // bracket the slot like an if block, so the text runs around it never
      // merge with the text it renders; the hydration walk strips them. The
      // parent's slot() already escaped everything it rendered.
      builder.add(`__wizzParts.push('<!-- -->');`);
      builder.add("if (__wizzOptions && typeof __wizzOptions.slot === 'function') {").indent()
        .add('__wizzParts.push(String(__wizzOptions.slot()));')
        .dedent();
      if (hasSlotContent(node)) {
        builder.add('} else {').indent();
        emitChildren(builder, node.children);
        builder.dedent();
      }
      builder.add('}');
      builder.add(`__wizzParts.push('<!-- -->');`);
      return;
    }
    if (node.type === 'IfBlock') {
      // The server renders the branch the test selects at render time (the
      // client replaces it later if the test changes), evaluated against the
      // render-time state — the same expression the hydration walk
      // re-evaluates against the seeded state, so both targets select the
      // same branch. Markers sit at the block's own boundaries, never inside
      // the branches: an untaken branch emits nothing, so only the block
      // position needs protecting against the browser merging the text runs
      // that surround it, and the hydration walk strips comments before
      // comparing child counts.
      builder.add(`__wizzParts.push('<!-- -->');`);
      builder.add(`if (${node.test}) {`).indent();
      emitChildren(builder, node.consequent || []);
      builder.dedent();
      if (node.alternate) {
        builder.add('} else {').indent();
        emitChildren(builder, node.alternate || []);
        builder.dedent();
      }
      builder.add('}');
      builder.add(`__wizzParts.push('<!-- -->');`);
      return;
    }
    if (node.type === 'EachBlock') {
      // Only the single root of the body renders per item (the gate enforces
      // the same shape the browser target builds). Item roots are elements or
      // component tags (which render one root element), so items never
      // introduce text adjacency (emitChildren separates the text around an
      // empty list).
      const contentNodes = node.children.filter((child) => child.type !== 'Text' || child.value.trim() !== '');
      // The collection is read before the loop binds the item: a nested list
      // may reuse its row's name (`{#each item.cells as item}`), and
      // `for (const item of item.cells)` would read the new binding in its
      // temporal dead zone. The client reads it first too.
      const items = `__wizzItems_${++listCounter}`;
      builder.add(`const ${items} = ${node.collection};`);
      if (!eachHasComponents(node)) {
        builder.add(`for (const ${node.item} of ${items}) {`).indent();
        emitNode(builder, contentNodes[0]);
        builder.dedent().add('}');
      } else {
        // Each row's children get their own state slice and head owner, keyed
        // by the item's position within every enclosing list (see
        // itemSliceKeySource). A nested list's counter is declared inside
        // the outer row, so it restarts for every row.
        const ordinal = `__wizzOrdinal_${++eachCounter}`;
        builder.add(`let ${ordinal} = 0;`)
          .add(`for (const ${node.item} of ${items}) {`).indent();
        const outerOrdinal = itemOrdinal;
        itemOrdinal = composeOrdinalSource(outerOrdinal, ordinal);
        emitNode(builder, contentNodes[0]);
        itemOrdinal = outerOrdinal;
        builder.add(`${ordinal} += 1;`)
          .dedent().add('}');
      }
      return;
    }
    // The renderable gate rejects every other node type before generation.
    throw compilerDiagnostic(CODES.generator.serverUnsupportedNode, `Server rendering does not support ${node.type} nodes at ${node.loc?.start?.line ?? '?'}:${node.loc?.start?.column ?? '?'}.`);
  }

  // Head emission is deliberately separate from emitElement: head nodes carry
  // ownership and location attributes, title text runs coalesce into a single
  // escaped push (title is RCDATA in HTML — an `<!-- -->` adjacency marker
  // would render as visible text), and the accumulation target is
  // __wizzHeadParts, never __wizzParts. The parser has already restricted
  // head children to title/meta/link with no block or expression nodes.
  function emitHeadBlock(builder, headBlock) {
    for (const node of headBlock.children || []) {
      if (node.type === 'Element' && (node.name === 'title' || node.name === 'meta' || node.name === 'link')) {
        emitHeadElement(builder, node);
        continue;
      }
      throw compilerDiagnostic(CODES.generator.serverUnsupportedHeadNode, `Server rendering does not support ${node.type} nodes inside <wizz:head> at ${node.loc?.start?.line ?? '?'}:${node.loc?.start?.column ?? '?'}.`);
    }
  }

  function emitHeadElement(builder, node) {
    const at = `${node.loc?.start?.line ?? '?'}:${node.loc?.start?.column ?? '?'}`;
    const locValue = options.filePath ? `${options.filePath}:${at}` : at;
    // Ownership first: the hydration walk partitions the delivered run by
    // this attribute, and titles also carry their source location for
    // conflict warnings. Both are escaped like any other dynamic attribute.
    // Under quietConsole there is no warning to read the location, so the
    // delivered markup carries none (no build paths in production HTML).
    const locAttribute = options.quietConsole === true ? '' : ` data-wizz-loc="${__wizzEscapeAttribute(locValue)}"`;
    builder.add(`__wizzHeadParts.push(${JSON.stringify(`<${node.name} data-wizz-head-id="`)} + __wizzEscapeAttribute(__wizzHeadOwner) + ${JSON.stringify(`"${locAttribute}`)});`);

    for (const attribute of node.attributes || []) {
      // Event directives are client-only; head nodes never receive handlers.
      if (attribute.name.startsWith('on:')) continue;
      if (attribute.dynamic) {
        builder.add(`__wizzHeadParts.push(${serverAttributeSource(attribute.name, attribute.value)});`);
        continue;
      }
      builder.add(`__wizzHeadParts.push(${JSON.stringify(` ${attribute.name}="${attribute.value === null ? '' : __wizzEscapeAttribute(attribute.value)}"`)});`);
    }
    builder.add(`__wizzHeadParts.push('>');`);

    if (node.name !== 'title') return;

    // Title text runs coalesce into one escaped push so no marker splits them.
    const segments = [];
    let pendingText = '';
    for (const child of node.children || []) {
      if (child.type === 'Text') {
        pendingText += __wizzEscapeText(child.value);
        continue;
      }
      if (child.type === 'Expression') {
        if (pendingText !== '') {
          segments.push(JSON.stringify(pendingText));
          pendingText = '';
        }
        segments.push(`__wizzEscapeText(String(${child.value}))`);
        continue;
      }
      throw compilerDiagnostic(CODES.generator.titleDisallowedChild, `<${child.name}> is not allowed inside <title> at ${at}.`);
    }
    if (pendingText !== '') segments.push(JSON.stringify(pendingText));
    const contentSource = segments.length === 0 ? "''" : segments.join(' + ');
    builder.add(`__wizzHeadParts.push(${contentSource});`);
    builder.add(`__wizzHeadParts.push(${JSON.stringify('</title>')});`);
  }

  // Style emission is separate from emitHeadElement: the style tag carries no
  // data-wizz-head-id delivery tag — hydration verifies and claims head
  // slices positionally, and a runtime-deduplicated style cannot be part of a
  // compile-time expectation list. The client instead finds the delivered
  // style in the document head by its scope attribute and adopts it. CSS is
  // scoped at compile time and escaped for raw-text delivery: entities do not
  // work inside <style>, so `<` becomes the CSS escape `\3c ` (preventing a
  // premature `</style>` termination from string literals in the CSS).
  function emitStyleBlock(builder, style) {
    const at = `${style.loc?.start?.line ?? '?'}:${style.loc?.start?.column ?? '?'}`;
    const locValue = options.filePath ? `${options.filePath}:${at}` : at;
    const scopeLiteral = __wizzEscapeAttribute(style.scope);
    const cssLiteral = scopeCss(style.css, style.scope).replace(/</g, '\\3c ');
    builder.add(`if (__wizzStyleScopes.indexOf(${JSON.stringify(style.scope)}) === -1) {`).indent();
    builder.add(`__wizzStyleScopes.push(${JSON.stringify(style.scope)});`);
    const locAttribute = options.quietConsole === true ? '' : ` data-wizz-loc="${__wizzEscapeAttribute(locValue)}"`;
    builder.add(`__wizzHeadParts.push(${JSON.stringify(`<style data-wizz-style="${scopeLiteral}"${locAttribute}>${cssLiteral}</style>`)});`);
    builder.dedent().add('}');
  }

  function emitComponentTag(builder, node) {
    if (node.componentId == null) {
      throw compilerDiagnostic(CODES.generator.missingComponentId, `Component <${node.name}> is missing its componentId; run the analyzer before generation.`);
    }
    // A tag inside an each item renders once per row, so its key carries the
    // row's position; a tag anywhere else keeps its plain componentId key.
    const keySource = itemOrdinal
      ? itemSliceKeySource(node, itemOrdinal)
      : JSON.stringify(String(node.componentId));
    // The child's head slice gets a scoped owner path so the hydration walk
    // can attribute run nodes to the component that rendered them, and the
    // shared style-scope accumulator so styles inject once per document.
    const ownerSource = itemOrdinal
      ? `__wizzHeadOwner + "/" + ${keySource}`
      : `__wizzHeadOwner + ${JSON.stringify(`/${node.componentId}`)}`;
    // Slot content renders in this component's scope, through a function
    // the child calls at its <wizz:slot>. Components in it keep this
    // component's state keys and head owners: they are this template's tags.
    const slotRender = hasSlotContent(node) ? `__wizzSlotRender_${node.componentId}` : null;
    const optionsArg = hasHeadMarkup
      ? `, { headOwner: ${ownerSource}, styleScopes: __wizzStyleScopes${slotRender ? `, slot: ${slotRender}` : ''} }`
      : '';
    builder.add('{').indent();
    if (slotRender) {
      builder.add(`const ${slotRender} = () => {`).indent()
        .add('const __wizzParts = [];');
      emitChildren(builder, node.children);
      builder.add("return __wizzParts.join('');")
        .dedent().add('};');
    }
    builder.add(`const __wizzChild_${node.componentId} = __wizzServer_${node.name}.renderComponent(${buildComponentPropsSource(node)}${optionsArg});`);
    builder.add(`__wizzChildStates[${keySource}] = __wizzChild_${node.componentId}.state;`);
    if (hasHeadMarkup) {
      builder.add(`if (__wizzChild_${node.componentId}.head) __wizzHeadParts.push(__wizzChild_${node.componentId}.head);`);
    }
    builder.add(`__wizzParts.push(__wizzChild_${node.componentId}.html);`);
    builder.dedent().add('}');
  }

  function emitElement(builder, node) {
    const isVoid = VOID_ELEMENTS.has(node.name.toLowerCase());
    let pending = `<${node.name}`;
    const flush = () => {
      if (pending !== '') {
        builder.add(`__wizzParts.push(${JSON.stringify(pending)});`);
        pending = '';
      }
    };

    for (const attribute of node.attributes || []) {
      // Event directives are client-only; hydration attaches the handlers.
      if (attribute.name.startsWith('on:')) continue;
      if (attribute.dynamic) {
        flush();
        builder.add(`__wizzParts.push(${serverAttributeSource(attribute.name, attribute.value)});`);
        continue;
      }
      pending += ` ${attribute.name}="${attribute.value === null ? '' : __wizzEscapeAttribute(attribute.value)}"`;
    }
    pending += '>';
    flush();

    // Every non-void element closes, children or not: an unterminated start
    // tag makes the browser (which recovers by keeping the element open)
    // swallow the following markup into it, so the delivered childNodes stop
    // aligning one-to-one with the template positions the hydration walk
    // verifies. Void elements still never take an end tag.
    if (!isVoid) {
      if (node.children && node.children.length > 0) {
        emitChildren(builder, node.children);
      }
      builder.add(`__wizzParts.push(${JSON.stringify(`</${node.name}>`)});`);
    }
  }

  // Only the first Element child of Root renders, matching the browser
  // target's root selection; surrounding root-level nodes are dropped. A
  // component's own head block renders before its body, so the concatenated
  // head run follows tree order: the page's head precedes any nested
  // component's head, and under the last-in-tree title policy the deepest
  // declaration wins. Styles emit after the head block, gated by the shared
  // scope accumulator so exactly one style tag per component module reaches
  // the document.
  if (astPayload.head) {
    emitHeadBlock(builder, astPayload.head);
  }
  if (hasStyleMarkup) {
    emitStyleBlock(builder, astPayload.style);
  }
  // A component tag at the root renders the child's markup in its place:
  // the child's root element is this component's root.
  if (importedNames.has(rootNode.name)) {
    emitComponentTag(builder, rootNode);
  } else {
    emitElement(builder, rootNode);
  }

  builder.add('');
  builder.add("const __wizzHtml = __wizzParts.join('');");
  if (hasHeadMarkup) {
    builder.add("const __wizzHead = __wizzHeadParts.join('');");
  }
  if (hasComponentTags) {
    builder.add(`const __wizzState = { ${stateVars.map(declaration => declaration.name).join(', ')} };`);
    builder.add('__wizzState.__wizz = { components: __wizzChildStates };');
    builder.add('return { html: __wizzHtml, head: __wizzHead, state: __wizzState };');
  } else if (stateVars.length > 0) {
    builder.add(`const __wizzState = { ${stateVars.map(declaration => declaration.name).join(', ')} };`);
    builder.add(hasHeadMarkup ? 'return { html: __wizzHtml, head: __wizzHead, state: __wizzState };' : 'return { html: __wizzHtml, state: __wizzState };');
  } else {
    builder.add(hasHeadMarkup ? 'return { html: __wizzHtml, head: __wizzHead, state: {} };' : 'return { html: __wizzHtml, state: {} };');
  }
  builder.dedent().add('}');

  return builder.generate();
}

module.exports = { generateServerComponent, assertServerRenderable, VOID_ELEMENTS };
