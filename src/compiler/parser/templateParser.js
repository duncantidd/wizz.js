const { CODES, compilerDiagnostic } = require('../diagnostics.js');

// The framework-namespaced head block. Colon spelling matches the `on:`
// directive convention; the tokenizer already accepts `:` inside tag names.
const HEAD_BLOCK_NAME = 'wizz:head';
// The only elements a head block may contain. `meta` and `link` are void
// elements: inside a head block they may be written unclosed (the common
// authoring form) and can never receive a closing tag.
const HEAD_CHILD_ELEMENTS = new Set(['title', 'meta', 'link']);
const HEAD_VOID_ELEMENTS = new Set(['meta', 'link']);
// The framework-namespaced style block for scoped component stylesheets.
// Colon spelling matches <wizz:head>; the tokenizer raw-texts its body, so
// CSS braces, colons, and quotes never reach the expression lexer.
const STYLE_BLOCK_NAME = 'wizz:style';
// A plain <style> keeps HTML's global-stylesheet meaning in ordinary markup,
// so it is never silently accepted as the scoped form.
const PLAIN_STYLE_ELEMENT_NAME = 'style';
// The default slot (milestone 25 step 3): where a component renders the
// content its parent passes between <Card> and </Card>. Its own children
// are the fallback, rendered when the parent passes none.
const SLOT_NAME = 'wizz:slot';

// Elements whose rendered content the HTML tree builder strips a single
// leading newline from — one immediately after the start tag and one
// immediately after the end tag (the authoring newline that keeps source
// indentation out of a preformatted box). The AST must model the DOM the
// delivered markup actually produces: the server emits the newline, the
// browser drops it, and the hydration walk would verify text the browser
// never stored. `listing` is obsolete but follows the same rule.
const NEWLINE_TRIM_ELEMENTS = new Set(['pre', 'textarea', 'listing']);

// A nesting budget for the element/block stack. The parse loop itself is
// iterative, but the AST it produces is walked recursively by every later
// stage (integration, generation, hydration analysis), so an input with
// tens of thousands of unclosed tags would not fail here — it would push
// the downstream recursion past the JS stack limit and turn a bad file
// into a crash-shaped failure. Real markup nests a few dozen deep; 256 is
// far beyond authoring need and bounds the worst case to a located
// diagnostic (WIZZ-P054). The parse stage runs on untrusted component
// source (agent tooling, editor integrations, CI), so the guard is a
// resource limit, not just an error-message improvement.
const MAX_TEMPLATE_DEPTH = 256;

function parseTemplate(tokens) {
  // The root of our AST
  const root = {
    type: 'Root',
    children: []
  };

  // Token index whose leading newline the next Text node drops, or -1. The
  // drop fires only when a Text token is the IMMEDIATELY next token (the
  // HTML rule is next-token, and an expression or block in between could
  // produce runtime output the compiler cannot see), so the index check
  // makes a stale value harmless — nothing ever needs clearing.
  let dropNewlineAtIndex = -1;

  const stack = [root];
  // Every open element or block goes through this helper so the nesting
  // budget above covers the whole stack, not just one push site.
  const pushNode = (node) => {
    if (stack.length >= MAX_TEMPLATE_DEPTH) {
      const at = `${node.loc.start.line}:${node.loc.start.column}`;
      throw compilerDiagnostic(CODES.parser.templateDepthExceeded, `Template nesting exceeds the maximum depth of ${MAX_TEMPLATE_DEPTH} at ${at}.`);
    }
    stack.push(node);
  };
  // Nesting depth of open <wizz:head> blocks. Head content validation needs to
  // know the context is a head block even when the current parent is one of
  // its elements (e.g. <title>).
  let headDepth = 0;
  // The template's <wizz:slot>, once seen: a component has one default slot.
  let slotSeen = false;

  // Validates a <wizz:slot> start tag and returns its node. A slot renders
  // inside an element (the template root must stay an element), never in an
  // {#each} body (its content would need one instance per row), carries no
  // attributes, and appears once per template.
  const createSlot = (token, at) => {
    if (token.attributes && token.attributes.length > 0) {
      throw compilerDiagnostic(CODES.parser.slotAttributes, `<wizz:slot> does not accept attributes at ${at}.`);
    }
    // Blocks are not elements: a slot inside a root-level {#if} is still
    // outside the rendered root element.
    if (!stack.some((node) => node.type === 'Element')) {
      throw compilerDiagnostic(CODES.parser.slotPlacement, `<wizz:slot> must be placed inside an element, not at the template root, at ${at}.`);
    }
    if (stack.some((node) => node.type === 'EachBlock')) {
      throw compilerDiagnostic(CODES.parser.slotPlacement, `<wizz:slot> cannot be placed inside an {#each} body at ${at}.`);
    }
    if (slotSeen) {
      throw compilerDiagnostic(CODES.parser.duplicateSlot, `A component can declare only one <wizz:slot> at ${at}.`);
    }
    slotSeen = true;
    return { type: 'Slot', name: SLOT_NAME, children: [], loc: token.loc };
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    // The current parent is always the top of the stack
    const currentParent = stack[stack.length - 1];
    const at = `${token.loc.start.line}:${token.loc.start.column}`;

    switch (token.type) {
      case 'OpenTag': {
        if (token.name === HEAD_BLOCK_NAME) {
          if (currentParent.type !== 'Root') {
            throw compilerDiagnostic(CODES.parser.headBlockNested, `<wizz:head> must be a top-level block; it cannot be nested inside <${currentParent.name}> at ${at}.`);
          }
          if (token.attributes && token.attributes.length > 0) {
            throw compilerDiagnostic(CODES.parser.headBlockAttributes, `<wizz:head> does not accept attributes at ${at}.`);
          }
          if (root.children.some((child) => child.type === 'HeadBlock')) {
            throw compilerDiagnostic(CODES.parser.duplicateHeadBlock, `A component can declare only one <wizz:head> block at ${at}.`);
          }
          const headBlock = { type: 'HeadBlock', name: 'wizz:head', children: [], loc: token.loc };
          currentParent.children.push(headBlock);
          pushNode(headBlock);
          headDepth += 1;
          break;
        }
        if (token.name === STYLE_BLOCK_NAME) {
          if (currentParent.type !== 'Root') {
            throw compilerDiagnostic(CODES.parser.styleBlockNested, `<wizz:style> must be a top-level block; it cannot be nested inside <${currentParent.name || currentParent.type}> at ${at}.`);
          }
          if (token.attributes && token.attributes.length > 0) {
            throw compilerDiagnostic(CODES.parser.styleBlockAttributes, `<wizz:style> does not accept attributes at ${at}.`);
          }
          if (root.children.some((child) => child.type === 'StyleBlock')) {
            throw compilerDiagnostic(CODES.parser.duplicateStyleBlock, `A component can declare only one <wizz:style> block at ${at}.`);
          }
          const styleBlock = { type: 'StyleBlock', name: 'wizz:style', value: '', loc: token.loc };
          currentParent.children.push(styleBlock);
          pushNode(styleBlock);
          break;
        }
        if (currentParent.type === 'StyleBlock') {
          throw compilerDiagnostic(CODES.parser.styleDisallowedChild, `<${token.name}> is not allowed inside <wizz:style> — style content is raw CSS at ${at}.`);
        }
        if (headDepth > 0) {
          // Inside a head block the only element ever pushed onto the stack is
          // <title> (meta and link are void), so a further open tag under an
          // Element parent is always a nested element inside <title>.
          if (currentParent.type === 'Element' && currentParent.name === 'title') {
            throw compilerDiagnostic(CODES.parser.titleDisallowedChild, `<${token.name}> is not allowed inside <title> at ${at}.`);
          }
          if (!HEAD_CHILD_ELEMENTS.has(token.name)) {
            throw compilerDiagnostic(CODES.parser.headDisallowedChild, `<${token.name}> is not allowed inside <wizz:head> — only <title>, <meta>, and <link> are supported at ${at}.`);
          }
          const element = {
            type: 'Element',
            name: token.name,
            attributes: token.attributes || [],
            children: [],
            loc: token.loc
          };
          currentParent.children.push(element);
          if (!HEAD_VOID_ELEMENTS.has(token.name)) pushNode(element);
          break;
        }
        if (token.name === PLAIN_STYLE_ELEMENT_NAME) {
          throw compilerDiagnostic(CODES.parser.plainStyleBlock, `Plain <style> blocks are not supported — use <wizz:style> for scoped component styles at ${at}.`);
        }
        if (token.name === SLOT_NAME) {
          // Its children, up to </wizz:slot>, are the fallback content.
          const slot = createSlot(token, at);
          currentParent.children.push(slot);
          pushNode(slot);
          break;
        }
        const element = {
          type: 'Element',
          name: token.name,
          attributes: token.attributes || [],
          children: [],
          loc: token.loc // Preserving your excellent source mapping
        };
        currentParent.children.push(element);
        pushNode(element); // This element is now the current parent
        if (NEWLINE_TRIM_ELEMENTS.has(token.name)) dropNewlineAtIndex = i + 1;
        break;
      }

      case 'CloseTag': {
        if (currentParent.type === 'HeadBlock' && HEAD_VOID_ELEMENTS.has(token.name)) {
          throw compilerDiagnostic(CODES.parser.voidClosingTag, `The void element <${token.name}> cannot have a closing tag at ${at}.`);
        }
        // Validate that the closing tag matches the currently open tag
        if (currentParent.type === 'Root') {
          throw compilerDiagnostic(CODES.parser.unexpectedClosingTag, `Unexpected closing tag </${token.name}> at ${at}. No open tags.`);
        }
        if (currentParent.name !== token.name) {
          throw compilerDiagnostic(CODES.parser.mismatchedClosingTag, `Mismatched closing tag. Expected </${currentParent.name}>, found </${token.name}> at ${at}.`);
        }

        if (currentParent.type === 'HeadBlock') headDepth -= 1;
        stack.pop(); // Close the element by removing it from the stack
        // A self-closing <pre /> is the framework's spelling of an
        // immediately closed element, so its trailing-text rule applies too.
        if (NEWLINE_TRIM_ELEMENTS.has(currentParent.name)) dropNewlineAtIndex = i + 1;
        break;
      }

      case 'SelfClosingTag': {
        if (token.name === HEAD_BLOCK_NAME) {
          // An empty head block is a harmless no-op; it carries no children.
          if (currentParent.type !== 'Root') {
            throw compilerDiagnostic(CODES.parser.headBlockNested, `<wizz:head> must be a top-level block; it cannot be nested inside <${currentParent.name}> at ${at}.`);
          }
          if (token.attributes && token.attributes.length > 0) {
            throw compilerDiagnostic(CODES.parser.headBlockAttributes, `<wizz:head> does not accept attributes at ${at}.`);
          }
          if (root.children.some((child) => child.type === 'HeadBlock')) {
            throw compilerDiagnostic(CODES.parser.duplicateHeadBlock, `A component can declare only one <wizz:head> block at ${at}.`);
          }
          currentParent.children.push({ type: 'HeadBlock', name: 'wizz:head', children: [], loc: token.loc });
          // Do NOT push to stack because it immediately closes
          break;
        }
        if (token.name === STYLE_BLOCK_NAME) {
          if (currentParent.type !== 'Root') {
            throw compilerDiagnostic(CODES.parser.styleBlockNested, `<wizz:style> must be a top-level block; it cannot be nested inside <${currentParent.name || currentParent.type}> at ${at}.`);
          }
          if (token.attributes && token.attributes.length > 0) {
            throw compilerDiagnostic(CODES.parser.styleBlockAttributes, `<wizz:style> does not accept attributes at ${at}.`);
          }
          if (root.children.some((child) => child.type === 'StyleBlock')) {
            throw compilerDiagnostic(CODES.parser.duplicateStyleBlock, `A component can declare only one <wizz:style> block at ${at}.`);
          }
          // An empty style block is a harmless no-op; it carries no CSS.
          currentParent.children.push({ type: 'StyleBlock', name: 'wizz:style', value: '', loc: token.loc });
          // Do NOT push to stack because it immediately closes
          break;
        }
        if (headDepth > 0) {
          if (!HEAD_CHILD_ELEMENTS.has(token.name)) {
            throw compilerDiagnostic(CODES.parser.headDisallowedChild, `<${token.name}> is not allowed inside <wizz:head> — only <title>, <meta>, and <link> are supported at ${at}.`);
          }
          const element = {
            type: 'Element',
            name: token.name,
            attributes: token.attributes || [],
            children: [],
            loc: token.loc
          };
          currentParent.children.push(element);
          // Void or self-closing: never pushed onto the stack
          break;
        }
        if (token.name === PLAIN_STYLE_ELEMENT_NAME) {
          throw compilerDiagnostic(CODES.parser.plainStyleBlock, `Plain <style> blocks are not supported — use <wizz:style> for scoped component styles at ${at}.`);
        }
        if (token.name === SLOT_NAME) {
          currentParent.children.push(createSlot(token, at));
          break;
        }
        const element = {
          type: 'Element',
          name: token.name,
          attributes: token.attributes || [],
          children: [], // Self-closing tags have no children
          loc: token.loc
        };
        currentParent.children.push(element);
        // Do NOT push to stack because it immediately closes
        if (NEWLINE_TRIM_ELEMENTS.has(token.name)) dropNewlineAtIndex = i + 1;
        break;
      }

      case 'Text': {
        if (currentParent.type === 'StyleBlock') {
          // Raw CSS from the tokenizer's raw-text mode, appended verbatim —
          // whitespace included; the extraction step decides final trimming.
          currentParent.value += token.value;
          break;
        }
        if (headDepth > 0 && currentParent.type === 'HeadBlock') {
          // Whitespace between head elements is formatting, not content; only
          // the three allowed elements may appear as direct head children.
          if (token.value.trim() === '') break;
          throw compilerDiagnostic(CODES.parser.headOnlyHeadElements, `Only <title>, <meta>, and <link> elements are allowed inside <wizz:head> at ${at}.`);
        }
        // A leading newline is dropped when this text immediately follows a
        // <pre>-family start or end tag, mirroring the HTML tree builder —
        // a \r\n pair counts as that one newline (a lone \r is left alone:
        // under-stripping costs an adoption fallback at worst, never wrong
        // rendered content).
        let textValue = token.value;
        if (dropNewlineAtIndex === i) {
          textValue = textValue.startsWith('\r\n') ? textValue.slice(2)
            : textValue.startsWith('\n') ? textValue.slice(1)
            : textValue;
          // The newline was the whole token: the browser would create no
          // text node at all, so none is pushed.
          if (textValue === '') break;
        }
        currentParent.children.push({
          type: 'Text',
          value: textValue,
          loc: token.loc
        });
        break;
      }

      case 'Expression': {
        if (currentParent.type === 'StyleBlock') {
          // Unreachable through tokenize() — raw-text mode keeps expressions
          // out of style bodies — but guards hand-built token streams so a
          // future tokenizer regression fails here with a clear diagnostic.
          throw compilerDiagnostic(CODES.parser.styleBlockExpression, `Expressions are not allowed inside <wizz:style> — style content is opaque CSS at ${at}.`);
        }
        if (headDepth > 0 && currentParent.type === 'HeadBlock') {
          // Head follows navigation, not state changes: neither block
          // directives nor bare expression text are head children.
          // Expressions are supported inside <title> text and as dynamic
          // attribute values on the allowed elements.
          const directive = token.value.trim();
          if (directive.startsWith('#if ') || directive === ':else' || directive === '/if'
            || directive.startsWith('#each ') || directive === '/each') {
            throw compilerDiagnostic(CODES.parser.headBlockDirective, `Block directives are not supported inside <wizz:head> at ${at}.`);
          }
          throw compilerDiagnostic(CODES.parser.headBlockExpression, `Expressions are not allowed directly inside <wizz:head> — put them inside <title> text at ${at}.`);
        }
        const directive = token.value.trim();
        if (directive.startsWith('#if ')) {
          const block = { type: 'IfBlock', test: directive.slice(4).trim(), consequent: [], alternate: null, children: [], loc: token.loc };
          currentParent.children.push(block);
          pushNode(block);
          block.children = block.consequent;
          break;
        }
        if (directive === ':else') {
          if (currentParent.type !== 'IfBlock') throw compilerDiagnostic(CODES.parser.unexpectedElse, 'Unexpected {:else}.');
          currentParent.alternate = [];
          currentParent.children = currentParent.alternate;
          break;
        }
        if (directive === '/if') {
          if (currentParent.type !== 'IfBlock') throw compilerDiagnostic(CODES.parser.unexpectedIfEnd, 'Unexpected {/if}.');
          stack.pop();
          break;
        }
        if (directive.startsWith('#each ')) {
          // The collection is an identifier or a dotted member path
          // (`row.cells`), so a nested list can read a field of the enclosing
          // item. `__proto__` is refused as a path segment: reading it walks
          // the prototype chain, never author data.
          const match = directive.match(/^#each\s+([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+\(\2\.([A-Za-z_$][A-Za-z0-9_$]*)\))?$/);
          if (!match || match[1].split('.').includes('__proto__')) throw compilerDiagnostic(CODES.parser.eachBlockSyntax, 'Each blocks require `collection as item` or `collection as item (item.key)` syntax.');
          const [, collection, item, key] = match;
          const block = { type: 'EachBlock', collection, item, key: key ?? null, children: [], loc: token.loc };
          currentParent.children.push(block);
          pushNode(block);
          break;
        }
        if (directive === '/each') {
          if (currentParent.type !== 'EachBlock') throw compilerDiagnostic(CODES.parser.unexpectedEachEnd, 'Unexpected {/each}.');
          stack.pop();
          break;
        }
        currentParent.children.push({
          type: 'Expression',
          value: token.value, // We will hand this raw string to the Pratt Parser later
          loc: token.loc
        });
        break;
      }

      default:
        throw compilerDiagnostic(CODES.parser.unsupportedTokenType, `Unsupported token type '${token.type}' at ${token.loc.start.line}:${token.loc.start.column}.`);
    }
  }

  // If the stack has more than just the Root node, a tag was left unclosed
  if (stack.length > 1) {
    const unclosed = stack[stack.length - 1];
    throw compilerDiagnostic(CODES.parser.unclosedTag, `Unclosed tag <${unclosed.name}> starting at ${unclosed.loc.start.line}:${unclosed.loc.start.column}.`);
  }

  return root;
}

module.exports = { parseTemplate };