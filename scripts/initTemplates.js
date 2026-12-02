// The canonical starter templates `wizz init` scaffolds, grouped into named
// file sets: `sample` (the showcase, the default) and `bare` (the minimal
// canonical shape). See TEMPLATE_SETS at the bottom of the file.
//
// Together the sample files are the showcase landing page: the global design-token
// stylesheet (App.css, linked from the document shell exactly as the dev
// server and `wizz build` copy it), the reactive document head block, the
// persistent Counter and the animated terminal Card, and a `/home` page
// demonstrating the src/pages route convention. The templates are compile
// targets: initTemplates.test.js compiles each one for both targets and
// init.test.js serves the scaffolded project, so a language or generator
// change that would break new projects fails the suite before it can ship.

const INDEX_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <!-- Mobile devices must render at CSS-pixel width, or everything zooms out. -->
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <!-- Tints the mobile browser UI to match the page background. -->
  <meta name="theme-color" content="#0b0f14">
  <title>wizz.js App</title>
  <!-- Served from public/favicon.svg, copied into dist/ as is. -->
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <!-- Import the stylesheet App.css -->
  <link rel="stylesheet" href="./App.css">
</head>
<body>
  <div id="app"></div>

  <script type="module" src="/runtime/main.js"></script>
</body>
</html>
`;

const APP_CSS = `/*
 * Global design tokens and landing-page layout.
 * Solid colors only — no gradients. Amber accent on graphite.
 */
:root {
  color-scheme: dark;
  --wizz-bg: #0b0f14;
  --wizz-surface: #10161e;
  --wizz-border: #232d3a;
  --wizz-text: #e8edf4;
  --wizz-muted: #94a0b2;
  --wizz-accent: #facc15;
  --wizz-accent-strong: #fde047;
  --wizz-accent-ink: #1a1405;
}

html, body {
    margin: 0;
    padding: 0;
    background-color: var(--wizz-bg);
    color: var(--wizz-text);
    font-family: system-ui, -apple-system, "Segoe UI", Roboto,
      "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
}

main {
    margin: 0;
    padding: 4.5rem 1.5rem;
    min-height: 100vh;
    min-height: 100dvh;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    gap: 2.25rem;
    background-color: var(--wizz-bg);
}

/* Divider between the copy/counter block and the card. Rendered as a
   pseudo-element so the markup stays untouched: a horizontal rule in the
   stacked (flex) layout, restyled to a vertical rule by the desktop grid.
   This base rule must stay BEFORE the desktop media query so its height
   override wins the cascade there. */
main::after {
    content: "";
    height: 1px;
    align-self: stretch;
    background-color: #ffffff;
}

/* Keep the card below the divider in the stacked layout (::after is generated
   last, so the card must sort after it). No effect on the desktop grid, where
   explicit placement wins. */
main > .card {
    order: 1;
}

/* Small screens: tighten the vertical rhythm now that content renders at
   CSS-pixel scale instead of a zoomed-out desktop viewport. */
@media (max-width: 640px) {
    main {
        padding: 3rem 1.25rem;
        gap: 1.75rem;
    }
}

/* Desktop: two-column hero — terminal card on the left, the badge, headline,
   and counter stacked on the right, with a vertical divider in its own 1px
   track between them. The fr column absorbs leftover width so the layout
   never overflows between the breakpoint and the max width. */
@media (min-width: 960px) {
    main {
        display: grid;
        grid-template-columns: minmax(0, 30rem) 1px minmax(0, 1fr);
        justify-content: center;
        align-content: center;
        column-gap: clamp(1.75rem, 3.5vw, 3rem);
        row-gap: 1.5rem;
        max-width: 76rem;
        margin: 0 auto;
        padding: 4.5rem 2.5rem;
    }

    main > .card {
        grid-column: 1;
        grid-row: 1 / span 3;
        align-self: center;
    }

    main > p {
        grid-column: 3;
        grid-row: 1;
        justify-self: start;
    }

    main > h1 {
        grid-column: 3;
        grid-row: 2;
        text-align: left;
    }

    /* The Counter's unclassed root div: pin it into the copy column and
       left-align its content to match the headline (this outranks the
       component's scoped div rule, which centers). */
    main > div:not(.card) {
        grid-column: 3;
        grid-row: 3;
        align-items: flex-start;
    }

    /* Vertical divider: the stretched pseudo-element spans all three copy
       rows, so it is exactly as tall as the badge + headline + counter
       block. height resets to auto so grid stretch (not the 1px mobile
       height) applies. */
    main::after {
        grid-column: 2;
        grid-row: 1 / span 3;
        height: auto;
    }
}

/* The subtitle is reordered above the headline and styled as a pill badge. */
main > p {
    order: -1;
    margin: 0;
    padding: 0.45rem 1.1rem;
    border: 1px solid rgba(250, 204, 21, 0.35);
    border-radius: 999px;
    color: var(--wizz-accent);
    font-size: 0.78rem;
    font-weight: 600;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    text-align: center;
}

h1 {
    margin: 0;
    max-width: 24ch;
    text-align: center;
    font-size: clamp(2.4rem, 6vw, 3.75rem);
    font-weight: 700;
    letter-spacing: -0.025em;
    line-height: 1.08;
    text-wrap: balance;
}

/* Base button — the Counter's scoped style refines this further. */
button {
    appearance: none;
    border: 0;
    border-radius: 999px;
    background-color: var(--wizz-accent);
    color: var(--wizz-accent-ink);
    cursor: pointer;
    font: inherit;
    font-weight: 700;
    letter-spacing: 0;
    padding: 0.8rem 1.6rem;
    transition: background-color 150ms ease, transform 150ms ease,
      box-shadow 150ms ease;
}

button:hover {
    background-color: var(--wizz-accent-strong);
    transform: translateY(-1px);
    box-shadow: 0 10px 28px -12px rgba(250, 204, 21, 0.55);
}

button:active {
    transform: translateY(0) scale(0.98);
    box-shadow: none;
}

button:focus-visible {
    outline: 2px solid var(--wizz-accent);
    outline-offset: 3px;
}

::selection {
    background-color: var(--wizz-accent);
    color: var(--wizz-accent-ink);
}
`;

const APP_WIZZ = `<script>
  import Counter from "./components/Counter.wizz";
  import Card from "./components/Card.wizz";
  const frameworkName = "wizz.js";

  let name = "friend";
  let description = "The zero-dependency compiled component framework";

  // The query string is only readable in the browser: keep the read behind a
  // lifecycle hook so the server render produces the "friend" default and the
  // reactivity engine applies the real value after hydration.
  onMount(() => {
    const params = new URLSearchParams(document.location.search);
    const visitor = params.get("name");
    if (visitor) {
      name = visitor;
      // Reactive head updates are out of scope: the meta keeps its
      // server-rendered description after hydration.
      description = "A greeting, customized";
    }
  });
</script>

<wizz:head>
  <title>Hello {name} - {frameworkName}</title>
  <meta name="description" content={description}>
</wizz:head>

<main>
  <h1>Hello {name} Welcome to {frameworkName}!</h1>
  <p>Zero dependencies. 100% compiled.</p>
  <Counter showReset={true} />
  <Card />
</main>
`;

// The routed page demonstrates composition (milestone 25): its root is the
// Layout component, which renders the page content at its <wizz:slot>, and
// the content lists the todos through a keyed {#each} of TodoItem rows.
const HOME_WIZZ = `<script>
  import Layout from "../components/Layout.wizz";
  import TodoItem from "../components/TodoItem.wizz";

  // The page owns the list. Each todo renders through one <TodoItem> row
  // component: keyed by id, a row keeps its instance while its todo stays
  // in the list. Rows report clicks through the named callbacks they get.
  let todos = [
    { id: 1, text: "Open src/pages/Home.wizz", done: true },
    { id: 2, text: "Restyle a row in src/components/TodoItem.wizz", done: false },
    { id: 3, text: "Wrap another page in the Layout", done: false }
  ];
  let nextId = 4;
  let draft = "";

  function add() {
    const text = draft.trim();
    if (text === "") {
      return;
    }
    todos = [...todos, { id: nextId, text: text, done: false }];
    nextId += 1;
    draft = "";
  }

  function toggle(id) {
    todos = todos.map((todo) => (todo.id === id ? { ...todo, done: !todo.done } : todo));
  }

  function remove(id) {
    todos = todos.filter((todo) => todo.id !== id);
  }
</script>

<wizz:head>
  <title>Home - wizz.js</title>
  <meta name="description" content="A page below /, server-rendered and hydrated">
</wizz:head>

<Layout title="The Home page">
  <p class="intro">
    Files in <code>src/pages</code> get a route from their path. This one
    server-renders at <code>/home</code> and hydrates in the browser. Its root
    is the <code>Layout</code> component, which renders everything between
    the Layout tags at its slot.
  </p>
  <ul class="todos">
    {#each todos as todo (todo.id)}<TodoItem todo={todo} onToggle={toggle} onRemove={remove} />{/each}
  </ul>
  <div class="add">
    <input bind:value={draft} placeholder="Something to do" aria-label="New todo" />
    <button on:click={add}>Add</button>
  </div>
</Layout>

<wizz:style>
  .intro {
    margin: 0;
    color: var(--wizz-muted);
    line-height: 1.6;
    text-align: center;
  }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.9em;
    color: var(--wizz-accent);
  }
  .todos {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    width: 100%;
  }
  .add {
    display: flex;
    gap: 0.75rem;
    width: 100%;
  }
  input {
    flex: 1;
    min-width: 0;
    padding: 0.7rem 1rem;
    border: 1px solid var(--wizz-border);
    border-radius: 999px;
    background-color: var(--wizz-surface);
    color: inherit;
    font: inherit;
  }
  input:focus-visible {
    outline: 2px solid var(--wizz-accent);
    outline-offset: 2px;
  }
</wizz:style>
`;

const LAYOUT_WIZZ = `<script>
  // A layout component. A page passes its content between the Layout tags
  // and it renders where this template places the slot. The content stays
  // the page's own: it reads the page's state, runs the page's handlers,
  // and takes the page's scoped styles.
  export let title = "Untitled";
</script>

<main>
  <section class="page">
    <h1>{title}</h1>
    <wizz:slot>
      <p>Nothing here yet.</p>
    </wizz:slot>
    <nav><a href="/">Back to the start page</a></nav>
  </section>
</main>

<wizz:style>
  .page {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.25rem;
    width: min(40rem, 100%);
  }
  h1 {
    margin: 0;
  }
  p {
    margin: 0;
    color: var(--wizz-muted);
  }
  a {
    color: var(--wizz-accent);
    font-weight: 600;
    text-decoration-color: rgba(250, 204, 21, 0.4);
    text-underline-offset: 3px;
    transition: text-decoration-color 150ms ease;
  }
  a:hover {
    text-decoration-color: var(--wizz-accent);
  }
</wizz:style>
`;

const TODO_ITEM_WIZZ = `<script>
  // One row of the Home page's list. The page owns the todos: a row shows
  // one and reports clicks through the callbacks the page passed in.
  export let todo = { id: 0, text: "Untitled", done: false };
  export let onToggle = null;
  export let onRemove = null;
</script>

<li class={todo.done ? "todo done" : "todo"}>
  <input type="checkbox" checked={todo.done} on:change={() => onToggle(todo.id)} />
  <span>{todo.text}</span>
  <button class="remove" on:click={() => onRemove(todo.id)} aria-label={"Remove " + todo.text}>×</button>
</li>

<wizz:style>
  .todo {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.6rem 0.9rem;
    border: 1px solid var(--wizz-border);
    border-radius: 10px;
    background-color: var(--wizz-surface);
  }
  input {
    width: 1.1rem;
    height: 1.1rem;
    margin: 0;
    accent-color: var(--wizz-accent);
  }
  span {
    flex: 1;
    text-align: left;
  }
  .done span {
    color: var(--wizz-muted);
    text-decoration: line-through;
  }
  .remove,
  .remove:hover,
  .remove:active {
    appearance: none;
    border: 0;
    padding: 0 0.25rem;
    background-color: transparent;
    color: var(--wizz-muted);
    box-shadow: none;
    transform: none;
    font-size: 1.25rem;
    line-height: 1;
    cursor: pointer;
  }
  .remove:hover {
    color: var(--wizz-accent);
  }
</wizz:style>
`;

const COUNTER_WIZZ = `<script>
  let count = persist('count', 0);
  let rawClicks = 0;

  export let showReset = false;

  function increment() {
    count += 1;
    rawClicks += 1;
  }

  function reset() {
    count = 0;
    rawClicks = 0;
  }
</script>

<div>
  <button on:click={increment}>Increment Counter</button>
  <p>Clicks: {rawClicks}. Persisted clicks: {count} {#if showReset}<span class="reset" on:click={reset}>Reset</span>{/if}</p>
</div>

<wizz:style>
  div {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
  }
  button {
    appearance: none;
    margin: 0;
    border: 0;
    border-radius: 999px;
    background-color: var(--wizz-accent);
    color: var(--wizz-accent-ink);
    cursor: pointer;
    font: inherit;
    font-size: 1rem;
    font-weight: 700;
    letter-spacing: 0;
    padding: 0.8rem 1.6rem;
    transition: background-color 150ms ease, transform 150ms ease,
      box-shadow 150ms ease;
  }
  button:hover {
    background-color: var(--wizz-accent-strong);
    transform: translateY(-1px);
    box-shadow: 0 10px 28px -12px rgba(250, 204, 21, 0.55);
  }
  button:active {
    transform: translateY(0) scale(0.98);
    box-shadow: none;
  }
  button:focus-visible {
    outline: 2px solid var(--wizz-accent);
    outline-offset: 3px;
  }
  p {
    margin: 0;
    color: var(--wizz-muted);
    font-size: 0.95rem;
    letter-spacing: 0.01em;
    text-transform: none;
    font-variant-numeric: tabular-nums;
  }
  .reset {
    cursor: pointer;
    margin-left: 0.25rem;
    color: var(--wizz-accent);
    font-weight: 600;
    text-decoration: underline;
    text-decoration-color: rgba(250, 204, 21, 0.4);
    text-underline-offset: 3px;
    transition: color 150ms ease, text-decoration-color 150ms ease;
  }
  .reset:hover {
    text-decoration-color: var(--wizz-accent);
  }
</wizz:style>
`;

const CARD_WIZZ = `<div class="card">
  <div class="wrap">
    <div class="terminal">
      <hgroup class="head">
        <p class="title">
          <svg
            width="16px"
            height="16px"
            aria-hidden="true"
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            stroke-linejoin="round"
            stroke-linecap="round"
            stroke-width="2"
            stroke="currentColor"
            fill="none"
          >
            <path
              d="M7 15L10 12L7 9M13 15H17M7.8 21H16.2C17.8802 21 18.7202 21 19.362 20.673C19.9265 20.3854 20.3854 19.9265 20.673 19.362C21 18.7202 21 17.8802 21 16.2V7.8C21 6.11984 21 5.27976 20.673 4.63803C20.3854 4.07354 19.9265 3.6146 19.362 3.32698C18.7202 3 17.8802 3 16.2 3H7.8C6.11984 3 5.27976 3 4.63803 3.32698C4.07354 3.6146 3.6146 4.07354 3.32698 4.63803C3 5.27976 3 6.11984 3 7.8V16.2C3 17.8802 3 18.7202 3.32698 19.362C3.6146 19.9265 4.07354 20.3854 4.63803 20.673C5.27976 21 6.11984 21 7.8 21Z"
            ></path>
          </svg>
          Terminal
        </p>
      </hgroup>

      <div class="body">
        <pre class="pre">
          <code>- </code>
          <code>wizz </code>
          <code class="cmd" data-cmd="build src dist"></code>
        </pre>
      </div>
    </div>
  </div>
</div>


<wizz:style>
  .card {
    width: min(480px, 100%);
    padding: 10px;
    overflow: hidden;
    border: 1px solid var(--wizz-border);
    border-radius: 18px;
    background-color: var(--wizz-surface);
    box-shadow: 0 24px 60px -28px rgba(0, 0, 0, 0.65);
  }
  .wrap {
    display: flex;
    flex-direction: column;
    position: relative;
    z-index: 10;
    border: 1px solid var(--wizz-border);
    border-radius: 10px;
    overflow: hidden;
  }
  .terminal {
    display: flex;
    flex-direction: column;

    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    overflow: hidden;
    min-height: 44px;
    padding-inline: 14px;
    background-color: #171e28;
  }
  .head::before {
    content: "";
    flex: none;
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background-color: #ff5f57;
    box-shadow: 19px 0 0 #febc2e, 38px 0 0 #29c73f;
    margin-right: 60px;
  }
  .title {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 0;
    user-select: none;
    font-size: 0.85rem;
    font-weight: 500;
    letter-spacing: 0.02em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--wizz-muted);
  }
  .title > svg {
    height: 15px;
    width: 15px;
    color: var(--wizz-accent);
  }
  .body {
    display: flex;
    flex-direction: column;
    position: relative;
    overflow-x: auto;
    padding: 1.25rem;
    line-height: 19px;
    color: #d8dee8;
    background-color: #0a0e14;
    white-space: nowrap;
  }
  .pre {
    display: flex;
    flex-direction: row;
    align-items: center;
    text-wrap: nowrap;
    white-space: pre;
    background-color: transparent;
    overflow: hidden;
    box-sizing: border-box;
    font-size: 16px;
  }
  .pre code:nth-child(1) {
    color: #4d5766;
  }
  .pre code:nth-child(2) {
    color: var(--wizz-accent);
  }
  .cmd {
    height: 19px;
    position: relative;
    display: flex;
    align-items: center;
    flex-direction: row;
  }
  .cmd::before {
    content: attr(data-cmd);
    position: relative;
    display: block;
    white-space: nowrap;
    overflow: hidden;
    background-color: transparent;
    animation: inputs 8s steps(22) infinite;
  }
  .cmd::after {
    content: "";
    position: relative;
    display: block;
    height: 100%;
    overflow: hidden;
    background-color: transparent;
    border-right: 0.15em solid var(--wizz-accent);
    animation: cursor 0.5s step-end infinite alternate, blinking 0.5s infinite;
  }

  @keyframes blinking {
    20%,
    80% {
      transform: scaleY(1);
    }
    50% {
      transform: scaleY(0);
    }
  }
  @keyframes cursor {
    50% {
      border-right-color: transparent;
    }
  }
  @keyframes inputs {
    0%,
    100% {
      width: 0;
    }
    10%,
    90% {
      width: 58px;
    }
    30%,
    70% {
      width: 215px;
      max-width: max-content;
    }
  }
</wizz:style>
`;

// The scaffolded project's front door: what it is, how to run it, and the
// VS Code extension that makes editing it pleasant. Release-asset URLs are
// used instead of repository paths because a scaffolded project has no
// clone of wizz.js — the reader installed the CLI from a release.
//
// The README is assembled from fragments so the sample and bare READMEs share
// one copy of the prerequisites, dev command, and editor setup. The sample
// README's bytes are unchanged by the split (initTemplates.test.js pins the
// assembled text's section order).
const README_INTRO = `# My Wizz App

A [Wizz](https://github.com/duncantidd/wizz.js) application: .wizz components compiled to platform-native DOM code, server-rendered and hydrated by default, with nothing to install beyond the Wizz CLI itself.

## Prerequisites

- Node.js 22 or newer
- The Wizz CLI:

    curl -fsSL https://raw.githubusercontent.com/duncantidd/wizz.js/main/scripts/install-cli.sh | bash

## Develop

    wizz dev

Builds the project, serves it at http://localhost:3000, and watches src/**/*.wizz for changes. Pages server-render on the server and hydrate in the browser.

`;

// Milestone 27 step 2: both templates ship a favicon in public/, so a new
// project's browser console has no /favicon.ico 404. A lightning bolt in the
// sample's amber on graphite; plain SVG, so it scales and stays tiny.
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="7" fill="#0b0f14"/>
  <path d="M18.5 3 7 18h7.5L12 29l12.5-16H17z" fill="#facc15"/>
</svg>
`;

// Milestone 27 step 1: the sample's error page. Its root is the Layout, so
// it looks like the Home page; it branches on status with {#if}.
const ERROR_WIZZ = `<script>
  // The error page. wizz dev and the node adapter render it for a path that
  // matches no page (status 404) and for a request that fails outright
  // (status 500); the router mounts it in the browser too. The message is
  // a fixed text per status, never the error's detail.
  import Layout from "./components/Layout.wizz";

  export let status = 404;
  export let message = "Page not found";
</script>

<wizz:head>
  <title>{status} - wizz.js</title>
</wizz:head>

<Layout title={message}>
  {#if status === 404}
    <p>There is no page at this address. Check the link, or start again from the start page.</p>
  {:else}
    <p>Something went wrong on our side. Try again in a moment.</p>
  {/if}
</Layout>
`;

const SAMPLE_README_BODY = `## Build

    wizz build

Writes the production build to dist/: compiled component modules, the copied runtime, and the extracted styles, self-contained for static deployment. dist/ is disposable generated output — everything you edit lives in index.html, App.css, and src/**/*.wizz.

## Project layout

    index.html                   Document shell
    public/favicon.svg           Static file, served at /favicon.svg (public/ is copied as is)
    App.css                      Global design tokens and landing-page layout
    src/App.wizz                 Landing page (served at /)
    src/Error.wizz               Error page for unknown paths (404) and failures (500)
    src/pages/Home.wizz          Routed page (served at /home) whose root is the Layout
    src/components/Counter.wizz  Imported component with persistent state
    src/components/Card.wizz     Imported component
    src/components/Layout.wizz   Layout component: renders a page's content at its <wizz:slot>
    src/components/TodoItem.wizz Row component, one per todo in the Home page's keyed list
    src/server/api/health.js     Server API handler (served at /api/health)

## Server API routes

Scripts inside .wizz files compile to browser modules — anything they use,
including an API key, is visible to everyone. Code that must stay
server-side lives in src/server/api/*.js: each file's default export runs
inside the development server at its /api/* route and can call third-party
APIs with the global fetch.

Keep secrets in a gitignored .env.server file at the project root; the
development server loads it into process.env before the first request, and
handlers read keys at request time. Add .env.server to your .gitignore.

`;

const README_EDITOR_SETUP = `## Editor setup (VS Code)

Install the Wizz extension for .wizz syntax highlighting, compiler diagnostics, component navigation, and build commands. With the wizz CLI on your PATH, one command installs the latest release's extension package:

    wizz install-vscode-extension

Without the CLI, download the latest wizz-vscode-<version>.vsix from https://github.com/duncantidd/wizz.js/releases and install it:

    code --install-extension wizz-vscode-<version>.vsix

or from VS Code: Extensions view -> "Views and More Actions" (...) -> Install from VSIX...

The extension drives the installed wizz CLI, so keep the launcher on your PATH (or point the wizz.compilerPath setting at it).
`;

// The canonical starter server API handler `wizz init` scaffolds.
//
// Server API handlers live in src/server/api: each is a zero-dependency ESM
// module whose default export runs inside the development server when a
// request hits its route (`src/server/api/health.js` serves `/api/health`).
// Unlike .wizz scripts — which compile to browser modules — handler code and
// anything it reads through process.env never reach the browser, so this is
// where third-party API keys live (via a gitignored .env.server at the
// project root, loaded by the dev server before the first request).
const HEALTH_JS = `// Served at /api/health. Handler edits apply on the next request — no
// rebuild needed.
//
// \`request\` is a frozen plain object:
//   method  - 'GET' | 'POST' | ...
//   path    - '/api/health'
//   query   - URLSearchParams (request.query.get('name'))
//   headers - lowercased header map
//   body    - raw body text (null when empty); await request.json() parses it
//
// Secrets never belong in a .wizz file (that would ship them to the
// browser). Keep them in a gitignored .env.server at the project root and
// read them here through process.env. Call third-party APIs with the global
// fetch — the key stays server-side.
export default async function handler(request) {
  return {
    ok: true,
    method: request.method
  };
}
`;

const SAMPLE_README_MD = README_INTRO + SAMPLE_README_BODY + README_EDITOR_SETUP;

// ---------------------------------------------------------------------------
// The bare template: only what the canonical project shape needs to build
// and serve — the document shell, a placeholder App at /, and a README that
// describes that layout. No App.css, components, pages, or API handler.
//
// Assumption (roadmap milestone 24 lists `package.json` among the bare files):
// the canonical shape from milestone 19 does not include a package.json, the
// sample template has never written one, and nothing in the toolchain reads
// one from the project root (`wizz build` writes its own `dist/package.json`
// module marker). Writing one only for bare projects would make the bare
// scaffold contain a file the full scaffold lacks, so the conservative
// reading is to omit it and keep bare a strict subset of the shape.

// The sample shell minus the App.css link (there is no stylesheet to link)
// and the theme-color tint (it matched the sample's dark background).
const BARE_INDEX_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <!-- Mobile devices must render at CSS-pixel width, or everything zooms out. -->
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>wizz.js App</title>
  <!-- Served from public/favicon.svg, copied into dist/ as is. -->
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
</head>
<body>
  <div id="app"></div>

  <script type="module" src="/runtime/main.js"></script>
</body>
</html>
`;

const BARE_APP_WIZZ = `<script>
  let name = "wizz.js";
</script>

<main>
  <h1>Hello from {name}</h1>
  <p>Edit src/App.wizz to start building.</p>
</main>
`;

const BARE_README_BODY = `## Build

    wizz build

Writes the production build to dist/: compiled component modules and the copied runtime, self-contained for static deployment. dist/ is disposable generated output — everything you edit lives in index.html and src/**/*.wizz.

## Project layout

    index.html                   Document shell
    public/favicon.svg           Static file, served at /favicon.svg (public/ is copied as is)
    src/App.wizz                 Start page (served at /)

## Growing the project

Everything below is optional; add each piece when you need it.

    src/pages/About.wizz         A routed page (served at /about)
    src/components/Button.wizz   A component, imported from a page or App
    App.css                      Global stylesheet: create it beside
                                 index.html and link it from the shell with
                                 <link rel="stylesheet" href="./App.css">
    src/server/api/hello.js      Server API handler (served at /api/hello)
    src/Error.wizz               Error page for unknown paths and failures,
                                 receiving export let status and message

Scripts inside .wizz files compile to browser modules — anything they use,
including an API key, is visible to everyone. Code that must stay
server-side belongs in a src/server/api/*.js handler, with secrets in a
gitignored .env.server file at the project root that the development server
loads into process.env before the first request.

`;

const BARE_README_MD = README_INTRO + BARE_README_BODY + README_EDITOR_SETUP;

// The template table — the single source of truth for what `wizz init`
// writes. init.js selects a file set by name and never branches on its
// contents. Within a set, insertion order is the scaffold order init reports.
// Frozen (sets and table) so a consumer cannot mutate what later scaffolds
// write, and so the table has no prototype to look names up through.
const TEMPLATE_SETS = Object.freeze(Object.assign(Object.create(null), {
  sample: Object.freeze({
    'README.md': SAMPLE_README_MD,
    'index.html': INDEX_HTML,
    'App.css': APP_CSS,
    'public/favicon.svg': FAVICON_SVG,
    'src/App.wizz': APP_WIZZ,
    'src/Error.wizz': ERROR_WIZZ,
    'src/pages/Home.wizz': HOME_WIZZ,
    'src/components/Counter.wizz': COUNTER_WIZZ,
    'src/components/Card.wizz': CARD_WIZZ,
    'src/components/Layout.wizz': LAYOUT_WIZZ,
    'src/components/TodoItem.wizz': TODO_ITEM_WIZZ,
    'src/server/api/health.js': HEALTH_JS
  }),
  bare: Object.freeze({
    'README.md': BARE_README_MD,
    'index.html': BARE_INDEX_HTML,
    'public/favicon.svg': FAVICON_SVG,
    'src/App.wizz': BARE_APP_WIZZ
  })
}));

// The template `wizz init` uses when nobody can be asked (no TTY, --json) or
// the prompt is answered with Enter: today's full sample project.
const DEFAULT_TEMPLATE = 'sample';

module.exports = { TEMPLATE_SETS, DEFAULT_TEMPLATE };
