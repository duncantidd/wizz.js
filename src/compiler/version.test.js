const assert = require('node:assert/strict');
const test = require('node:test');
const { VERSIONS } = require('./version.js');

test('exposes exactly the compiler, syntax, and output versions', () => {
  assert.deepEqual(Object.keys(VERSIONS).sort(), ['compiler', 'output', 'syntax']);
});

test('pins the current contract versions so bumps are deliberate', () => {
  // 1.8.0 / syntax 1.4.0 / output 1.8.1: milestone 17 added persistent
  // cross-tab state — new component syntax (the persist(key, default)
  // initializer marker with its parser diagnostics) and an output change
  // (client initializers read storage through __wizzPersistRead, mutations
  // write through __wizzPersistWrite, mounts subscribe through
  // __wizzPersistSubscribe on a shared per-page bus; server modules render
  // the default and ship the value for hydration). Both contracts grew, so
  // compiler, syntax, and output bump together. The output patch bump fixes
  // hydration for persistent vars: the adoption walk now verifies the
  // delivered markup against the delivered state (previously it evaluated
  // persistent expressions against the storage-read value, which forced a
  // fallback whenever the stored value differed from the default). The
  // compiler patch bump adds the placement diagnostics: persist() markers
  // outside a top-level let initializer — inside a function body, a block,
  // or another persist() default — are located compile errors instead of
  // runtime ReferenceErrors, and an author-defined persist binding opts out
  // of marker recognition entirely.
  //
  // 1.8.2: compiler patch fix — the scoped-style scanner corrupted every
  // keyframe name after the first in a comma-separated animation value
  // (the read cursor double-counted the first rewritten name's width, so
  // `animation: cursor 0.5s, blinking 0.5s` scoped to something like
  // `blinkinblinking-S...nfinite`). Syntax and output contracts unchanged.
  //
  // output 1.8.2: server output patch fix — empty non-void elements shipped
  // without an end tag (`<path ...>` before `</svg>`, `<code ...>` before
  // `</pre>`), and the browser's recovery keeps such an element open and
  // swallows the following markup into it, so the delivered childNodes no
  // longer aligned one-to-one with the template positions the hydration
  // walk verifies. Every non-void element now closes in delivered markup.
  //
  // compiler 1.8.3 / syntax 1.4.1: parse-time normalization fix — a single
  // newline immediately after a pre/textarea/listing start or end tag is
  // now dropped from the AST, matching the HTML tree builder (the server
  // emitted the newline, the browser dropped it from the delivered markup,
  // and the hydration walk verified text the browser never stored, forcing
  // a fallback for any component with a `<pre>` element). The accepted
  // source is unchanged but a compiling pre element's rendered meaning
  // loses the authoring newline on the client too, which is the syntax
  // patch; the AST construction change is the compiler patch.
  //
  // compiler 1.9.0: additive diagnostics contract — every author-facing
  // SyntaxError carries a stable diagnostic code, structured locations, and
  // collect mode (see the history above). compiler 1.10.0: the post-M19
  // package-release bump for the showcase starter scaffold and the build
  // layer's shell-side App.css copy — no compiler contract moved, so syntax
  // and output hold. compiler 1.10.1: the release cut carrying the VS Code
  // extension's .vsix packaging — additive only, so the syntax and output
  // contracts hold. compiler 1.11.0: the release cut carrying `wizz update`
  // (self-update of the managed installation) and `wizz install-vscode-extension`
  // (one-command extension install), plus the scaffolded project README —
  // CLI-layer additions with no compiler contract movement, so syntax and
  // output hold. compiler 1.12.0: the release cut carrying server API routes
  // (milestone 21) — handlers authored in src/server/api run inside the
  // development server at /api/* and read secrets from .env.server, with
  // build support for external Node hosts; no accepted component syntax or
  // generated-module contract changed, so syntax and output hold.
  // compiler 1.13.0: the release cut carrying the development server
  // workflow milestone — `wizz dev --port <n>` port override with
  // actionable EADDRINUSE failure, dev-only SSE live reload (/_wizz/reload
  // with an injected client script), and the shell-side App.css merge in
  // copyDocumentShell for case-insensitive filesystems. All CLI/dev-layer
  // additions; no accepted component syntax or generated-module contract
  // changed, so syntax and output hold. compiler 1.13.1: the state scanner
  // became lexically aware — declaration-shaped text inside string
  // literals, template literals, comments, and regex patterns is no longer
  // read as real reactive state, and initializers terminate at the true
  // statement semicolon rather than the first semicolon in the text.
  // Parsing only; no accepted component syntax or generated-module contract
  // changed, so syntax and output hold. compiler 1.14.0: `wizz build
  // --adapter node` generates a self-contained SSR + API host
  // (dist/server.mjs) for external Node hosts — a build/CLI-layer addition
  // with no compiler source, parser, or generated-module changes, so syntax
  // and output hold. compiler 1.16.0: the release cut carrying `wizz mcp` —
  // the MCP server (scripts/mcp.js and its protocol/tool layers) exposing
  // project structure, language contract, diagnostics, the build envelope,
  // and the dev workflow to AI agents over stdio JSON-RPC. An additive
  // CLI/tooling surface; no compiler source, parser, or generated-module
  // changes, so syntax and output hold. compiler 1.17.0: parse-stage
  // resource hardening — a recursion-depth budget in the Pratt expression
  // parser and a nesting budget in the template parser (new WIZZ-P053 /
  // WIZZ-P054 codes) turn pathological inputs into located diagnostics
  // instead of stack overflows. No accepted syntax changes meaning and no
  // generated module changes, so syntax and output hold. compiler 1.17.1 /
  // syntax 1.4.2 / output 1.8.3: inline on: handlers are instrumented like
  // script functions, so their assignments schedule updates (output patch),
  // and an inline handler mutating a prop fails with the read-only
  // diagnostic WIZZ-G015 (syntax patch: enforcement of a documented rule).
  // compiler 1.18.1 / output 1.9.1: update() writes through captured node
  // references instead of querying by id and child index (output patch: same
  // module surface, corrected write targets). compiler 1.18.2 / output 1.9.2:
  // emitted list locals carry the __wizz prefix so author names cannot collide
  // with them (output patch). compiler 1.19.0 / output 1.10.0: mountComponent
  // takes an optional anchor so children mount at their template position
  // (output minor: additive surface). compiler 1.20.0 / syntax 1.4.3 / output
  // 1.10.1: generated locals carry the __wizz prefix so any ordinary author name
  // works (output patch), and WIZZ-G025 rejects the names that cannot be freed
  // (syntax patch: those names never worked, and the catalog grows additively).
  // compiler 1.21.0 / output 1.11.0: dynamic boolean attributes toggle presence
  // and null/undefined remove any dynamic attribute (output minor, issue #72).
  // compiler 1.22.0 / syntax 1.5.0 / output 1.12.0: `{#if}` re-evaluates when
  // a dependency of its test changes (issue #71) and each bodies accept `on:`
  // directives with the item in scope (issue #70). Syntax minor: a directive
  // each bodies used to reject is accepted. Output minor: block helpers,
  // branch makers, and scope-owned listeners are additive; the module surface
  // is unchanged.
  // compiler 1.22.1 / syntax 1.5.1: WIZZ-P055 rejects an expression inside a
  // quoted attribute value (issue #64); syntax patch, output unchanged.
  // compiler 1.23.0 / syntax 1.6.0 / output 1.13.0, one release: the
  // expression grammar gains conditionals, comparisons, logical and unary
  // operators, literals, and calls (issue #69); bind:value / bind:checked and
  // instrumented parenthesized-assignment handlers (issue #73). Syntax minor;
  // output minor (the numeric-binding helper and the newly instrumented
  // handlers).
  // compiler 1.24.0: release bump for milestone 24's interactive `wizz init`
  // (CLI only; package version lockstep). Syntax and output unchanged.
  // compiler 1.25.0: milestone 23 (--compact) and the script-lexer line
  // terminator fix; syntax and output unchanged.
  // compiler 1.26.0: milestone 26's WIZZ-G027 in-place array warning (a new
  // analyzer finding); accepted syntax unchanged. Output 1.13.1: the rewriter
  // stops instrumenting assignments to parameters of generators, computed
  // and reserved-word methods, and contextually-named functions.
  // compiler 1.27.0 / syntax 1.7.0 / output 1.14.0: milestone 25 step 1,
  // components inside {#each} bodies (WIZZ-G004 retired) with per-row
  // ownership in create(), server rendering, and hydration.
  // compiler 1.28.0 / syntax 1.8.0 / output 1.15.0: milestone 25 step 2,
  // nested {#if}/{#each} in each bodies (WIZZ-G005 retired) and member-path
  // collections, through one list emitter shared by create() and hydration.
  // compiler 1.29.0 / syntax 1.9.0 / output 1.16.0: milestone 25 step 3,
  // the default slot (WIZZ-G008 retired; WIZZ-P065 to P067 added) and the
  // optional trailing slot argument on mountComponent and hydrateRoot.
  // compiler 1.29.1: a CLI patch release (.xml static files served as
  // application/xml); syntax and output unchanged.
  // compiler 1.30.0 / syntax 1.10.0 / output 1.17.0: milestone 25 step 4,
  // component tags at the template root (WIZZ-G010 retired), with the root
  // placeholder in create() and root ownership defined for destroy().
  // compiler 1.31.0: milestone 27 step 1, the author error page (a project
  // convention, a manifest export, and router and server behavior); syntax
  // and output unchanged. Milestone 27 step 2 (the public/ directory) stays
  // on 1.31.0, because the milestone ships as one release.
  // output 1.18.0: milestone 27 step 3, the quietConsole variant (no [wizz]
  // development warnings or head source locations under wizz build
  // --compact); compiler stays 1.31.0 for the same reason.
  // compiler 1.31.1 / syntax 1.10.1: linear compile time (issue #103) and
  // code-only component imports with WIZZ-P068 for a duplicate name (issue
  // #128). Output unchanged.
  assert.deepEqual({ ...VERSIONS }, {
    compiler: '1.31.1',
    syntax: '1.10.1',
    output: '1.18.0'
  });
});

test('every version is a full semver string', () => {
  for (const value of Object.values(VERSIONS)) {
    assert.equal(typeof value, 'string');
    assert.match(value, /^\d+\.\d+\.\d+$/);
  }
});

test('the version table is frozen so callers cannot mutate the contract', () => {
  assert.equal(Object.isFrozen(VERSIONS), true);
  assert.throws(() => {
    'use strict';
    VERSIONS.syntax = '9.9.9';
  }, TypeError);
  assert.equal(VERSIONS.syntax, '1.10.1');
});

test('the compiler major version leads or matches every contract major version', () => {
  // Policy invariant: a breaking change to either contract is also a breaking
  // change to the compiler, so its major version is never behind.
  const major = (version) => Number(version.split('.')[0]);
  assert.ok(major(VERSIONS.compiler) >= major(VERSIONS.syntax));
  assert.ok(major(VERSIONS.compiler) >= major(VERSIONS.output));
});
