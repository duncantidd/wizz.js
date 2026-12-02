const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { initProject } = require('./scripts/init');
const {
  BUILD_DIAGNOSTICS_FORMAT,
  buildProject,
  copyRuntimeModules,
  discoverWizzFiles,
  getOutputPath,
  getRoutePath,
  isErrorPagePath,
  validateRouteEntries,
  main,
  NODE_ADAPTER_HOST_FILENAME,
  NODE_ADAPTER_HOST_SOURCE,
  parseBuildArguments,
  shellLinksExtractedStyles
} = require('./build');

function createTemporaryDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wizz-build-test-'));
}

function writeFile(filePath, contents = '') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents, 'utf8');
}

function createLogger() {
  return {
    messages: [],
    errors: [],
    log(message) {
      this.messages.push(message);
    },
    error(message) {
      this.errors.push(message);
    }
  };
}

test('accepts input and output directory arguments in order', () => {
  const argumentsResult = parseBuildArguments(['src', 'dist']);

  assert.deepEqual(argumentsResult, {
    inputDirectory: 'src',
    outputDirectory: 'dist',
    json: false,
    adapter: null,
    compact: false
  });
});

test('preserves absolute and nested directory arguments', () => {
  const argumentsResult = parseBuildArguments([
    '/projects/example/src',
    'build/generated/components'
  ]);

  assert.deepEqual(argumentsResult, {
    inputDirectory: '/projects/example/src',
    outputDirectory: 'build/generated/components',
    json: false,
    adapter: null,
    compact: false
  });
});

test('recognizes --json in any argument position', () => {
  assert.equal(parseBuildArguments(['--json', 'src', 'dist']).json, true);
  assert.equal(parseBuildArguments(['src', 'dist', '--json']).json, true);
  assert.equal(parseBuildArguments(['src', '--json', 'dist']).json, true);
  assert.throws(() => parseBuildArguments(['src', 'dist', '--json', 'extra']), /Usage/);
  assert.throws(() => parseBuildArguments(['--json']), /Usage/);
});

test('rejects missing directory arguments with usage guidance', () => {
  assert.throws(
    () => parseBuildArguments([]),
    /Usage: node build\.js <input-directory> <output-directory>/
  );
  assert.throws(
    () => parseBuildArguments(['src']),
    /Usage: node build\.js <input-directory> <output-directory>/
  );
});

test('rejects extra directory arguments with usage guidance', () => {
  assert.throws(
    () => parseBuildArguments(['src', 'dist', 'unexpected']),
    /Usage: node build\.js <input-directory> <output-directory>/
  );
});

test('rejects a non-array argument collection', () => {
  assert.throws(
    () => parseBuildArguments('src dist'),
    /Build arguments must be an array\./
  );
  assert.throws(
    () => parseBuildArguments(null),
    /Build arguments must be an array\./
  );
});

test('recognizes --adapter node in any argument position and both spellings', () => {
  assert.equal(parseBuildArguments(['--adapter', 'node', 'src', 'dist']).adapter, 'node');
  assert.equal(parseBuildArguments(['src', '--adapter', 'node', 'dist']).adapter, 'node');
  assert.equal(parseBuildArguments(['src', 'dist', '--adapter', 'node']).adapter, 'node');
  assert.equal(parseBuildArguments(['src', 'dist', '--adapter=node']).adapter, 'node');
  assert.equal(parseBuildArguments(['--json', '--adapter=node', 'src', 'dist']).json, true);
  assert.equal(parseBuildArguments(['--json', '--adapter=node', 'src', 'dist']).adapter, 'node');
});

test('rejects unknown, missing, empty, and repeated adapter names', () => {
  assert.throws(
    () => parseBuildArguments(['src', 'dist', '--adapter', 'vercel']),
    /Unknown adapter 'vercel'\. Known adapters: node\./
  );
  assert.throws(
    () => parseBuildArguments(['src', 'dist', '--adapter']),
    /Build --adapter requires a value/
  );
  assert.throws(
    () => parseBuildArguments(['src', 'dist', '--adapter=']),
    /Build --adapter requires a value/
  );
  assert.throws(
    () => parseBuildArguments(['src', 'dist', '--adapter', 'node', '--adapter=node']),
    /at most one --adapter/
  );
});

test('recursively discovers .wizz files in deterministic path order', (t) => {
  const inputDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(inputDirectory, { recursive: true, force: true }));

  const expectedFiles = [
    path.join(inputDirectory, 'App.wizz'),
    path.join(inputDirectory, 'components', 'Button.wizz'),
    path.join(inputDirectory, 'components', 'forms', 'Input.wizz'),
    path.join(inputDirectory, 'pages', 'Home.wizz')
  ];

  for (const filePath of expectedFiles) {
    writeFile(filePath, '<main></main>');
  }

  writeFile(path.join(inputDirectory, 'README.md'));
  writeFile(path.join(inputDirectory, 'components', 'Button.js'));
  writeFile(path.join(inputDirectory, 'components', 'forms', 'Input.wizz.bak'));
  fs.mkdirSync(path.join(inputDirectory, 'ignored.wizz'));

  assert.deepEqual(discoverWizzFiles(inputDirectory), expectedFiles);
});

test('returns no files when an input directory contains no .wizz files', (t) => {
  const inputDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(inputDirectory, { recursive: true, force: true }));

  writeFile(path.join(inputDirectory, 'README.md'));
  writeFile(path.join(inputDirectory, 'nested', 'component.js'));

  assert.deepEqual(discoverWizzFiles(inputDirectory), []);
});

test('maps a root component from the input directory into the output directory', () => {
  const inputDirectory = path.join(path.sep, 'projects', 'example', 'src');
  const outputDirectory = path.join(path.sep, 'projects', 'example', 'dist');

  assert.equal(
    getOutputPath(inputDirectory, outputDirectory, path.join(inputDirectory, 'App.wizz')),
    path.join(outputDirectory, 'App.js')
  );
});

test('preserves nested paths and replaces only the final .wizz extension', () => {
  const inputDirectory = path.join(path.sep, 'projects', 'example', 'src');
  const outputDirectory = path.join(path.sep, 'projects', 'example', 'dist');

  assert.equal(
    getOutputPath(
      inputDirectory,
      outputDirectory,
      path.join(inputDirectory, 'pages', 'admin.v2', 'Home.wizz')
    ),
    path.join(outputDirectory, 'pages', 'admin.v2', 'Home.js')
  );
});

test('maps page files to lowercase browser route paths', () => {
  const inputDirectory = path.join(path.sep, 'projects', 'example', 'src');

  assert.equal(getRoutePath(inputDirectory, path.join(inputDirectory, 'App.wizz')), '/');
  assert.equal(getRoutePath(inputDirectory, path.join(inputDirectory, 'pages', 'index.wizz')), '/');
  assert.equal(getRoutePath(inputDirectory, path.join(inputDirectory, 'pages', 'Home.wizz')), '/home');
  assert.equal(getRoutePath(inputDirectory, path.join(inputDirectory, 'pages', 'Admin', 'Users.wizz')), '/admin/users');
  assert.equal(getRoutePath(inputDirectory, path.join(inputDirectory, 'pages', 'Docs', 'index.wizz')), '/docs');
  assert.equal(getRoutePath(inputDirectory, path.join(inputDirectory, 'components', 'Card.wizz')), null);
});

test('rejects duplicate normalized routes with both component paths', () => {
  assert.throws(
    () => validateRouteEntries([
      { inputPath: '/project/src/pages/Home.wizz', filePath: 'pages/Home.wizz', routePath: '/home' },
      { inputPath: '/project/src/pages/home.wizz', filePath: 'pages/home.wizz', routePath: '/home' }
    ]),
    (error) => error.filePath === '/project/src/pages/home.wizz'
      && error.message === "Ambiguous route '/home' is claimed by pages/Home.wizz and pages/home.wizz"
  );
});

test('rejects runtime-reserved routes with the claiming component path', () => {
  assert.throws(
    () => validateRouteEntries([
      { inputPath: '/project/src/pages/runtime/Status.wizz', filePath: 'pages/runtime/Status.wizz', routePath: '/runtime/status' }
    ]),
    (error) => error.filePath === '/project/src/pages/runtime/Status.wizz'
      && error.message === "Route '/runtime/status' is reserved for Wizz runtime files: pages/runtime/Status.wizz"
  );
});

test('rejects server-output-reserved routes with the claiming component path', () => {
  // A page routed at /server/** would be silently unreachable in development
  // SSR: the dev server refuses /server/** requests so handler copies in
  // dist/server/ are never served as static files. The build must name the
  // page instead of letting the route shadow into a 404.
  assert.throws(
    () => validateRouteEntries([
      { inputPath: '/project/src/pages/Server.wizz', filePath: 'pages/Server.wizz', routePath: '/server' }
    ]),
    (error) => error.filePath === '/project/src/pages/Server.wizz'
      && error.message === "Route '/server' is reserved for server handler output: pages/Server.wizz"
  );
  assert.throws(
    () => validateRouteEntries([
      { inputPath: '/project/src/pages/server/Data.wizz', filePath: 'pages/server/Data.wizz', routePath: '/server/data' }
    ]),
    /reserved for server handler output/
  );
});

test('rejects colliding page routes before writing a route manifest', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  const conflictingPage = path.join(inputDirectory, 'pages', 'home', 'index.wizz');
  writeFile(path.join(inputDirectory, 'pages', 'Home.wizz'), '<main>One</main>');
  writeFile(conflictingPage, '<main>Two</main>');

  assert.throws(
    () => buildProject(inputDirectory, outputDirectory, createLogger()),
    (error) => (error.filePath === conflictingPage || error.filePath === path.join(inputDirectory, 'pages', 'Home.wizz'))
      && error.message.startsWith("Ambiguous route '/home' is claimed by")
  );
  assert.equal(fs.existsSync(path.join(outputDirectory, 'runtime', 'routes.js')), false);
});

test('rejects paths outside the input directory', () => {
  const inputDirectory = path.join(path.sep, 'projects', 'example', 'src');
  const outputDirectory = path.join(path.sep, 'projects', 'example', 'dist');

  assert.throws(
    () => getOutputPath(inputDirectory, outputDirectory, path.join(path.sep, 'projects', 'example', 'Other.wizz')),
    /Input file must be inside the input directory/
  );
});

test('rejects inputs that are not .wizz files', () => {
  const inputDirectory = path.join(path.sep, 'projects', 'example', 'src');
  const outputDirectory = path.join(path.sep, 'projects', 'example', 'dist');

  assert.throws(
    () => getOutputPath(inputDirectory, outputDirectory, path.join(inputDirectory, 'App.wizz.bak')),
    /Input file must have a \.wizz extension/
  );
});

test('builds nested components into missing output directories', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>App</p></main>');
  writeFile(
    path.join(inputDirectory, 'pages', 'Home.wizz'),
    '<script>let count = 0;</script><main><p>{count}</p></main>'
  );
  writeFile(path.join(inputDirectory, 'pages', 'ignored.js'), 'export default null;');

  const logger = createLogger();
  const result = buildProject(inputDirectory, outputDirectory, logger);

  assert.deepEqual(result, { compiledCount: 2, failedCount: 0 });
  // Built artifacts self-identify the compiler and contract versions that produced them.
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'App.js'), 'utf8'),
    /^\/\/ Generated by Wizz \d+\.\d+\.\d+ \(component syntax \d+\.\d+\.\d+, generated output \d+\.\d+\.\d+\)/m
  );
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'App.js'), 'utf8'),
    /^export default function mountComponent\(__wizzHost, __wizzProps = \{\}, __wizzAnchor = null\)/m
  );
  assert.equal(fs.existsSync(path.join(outputDirectory, 'App.js.map')), false);
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'pages', 'Home.js'), 'utf8'),
    /^export default function mountComponent\(__wizzHost, __wizzProps = \{\}, __wizzAnchor = null\)/m
  );
  const homeSourceMap = JSON.parse(fs.readFileSync(path.join(outputDirectory, 'pages', 'Home.js.map'), 'utf8'));
  assert.equal(homeSourceMap.file, 'Home.js');
  assert.deepEqual(homeSourceMap.sources, [path.join(inputDirectory, 'pages', 'Home.wizz')]);
  assert.equal(homeSourceMap.sourcesContent[0], '<script>let count = 0;</script><main><p>{count}</p></main>');
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'pages', 'Home.js'), 'utf8'),
    /\/\/# sourceMappingURL=Home\.js\.map$/
  );
  assert.equal(fs.existsSync(path.join(outputDirectory, 'pages', 'ignored.js')), false);
  // Eligible route pages ship their server and hydratable builds beside the
  // client module; the manifest advertises both so the dev server and the
  // runtime can find them without filesystem probing.
  for (const moduleName of ['App', 'pages/Home']) {
    assert.match(
      fs.readFileSync(path.join(outputDirectory, `${moduleName}.js`), 'utf8'),
      /^export default function mountComponent\(__wizzHost, __wizzProps = \{\}, __wizzAnchor = null\)/m
    );
    assert.match(
      fs.readFileSync(path.join(outputDirectory, `${moduleName}.server.js`), 'utf8'),
      /^export function renderComponent\(__wizzProps = \{\}\)/m
    );
    assert.equal(fs.existsSync(path.join(outputDirectory, `${moduleName}.server.js.map`)), false);
    assert.match(
      fs.readFileSync(path.join(outputDirectory, `${moduleName}.hydrate.js`), 'utf8'),
      /^export function hydrateComponent\(__wizzHost, __wizzProps = \{\}, __wizzState = null\)/m
    );
  }
  // Source-map presence mirrors the client build: reactive pages get one,
  // static pages (no source-map markers) do not.
  const homeHydrateSourceMap = JSON.parse(fs.readFileSync(path.join(outputDirectory, 'pages', 'Home.hydrate.js.map'), 'utf8'));
  assert.equal(homeHydrateSourceMap.file, 'Home.hydrate.js');
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'pages', 'Home.hydrate.js'), 'utf8'),
    /\/\/# sourceMappingURL=Home\.hydrate\.js\.map$/
  );
  assert.equal(fs.existsSync(path.join(outputDirectory, 'App.hydrate.js.map')), false);
  assert.deepEqual(
    fs.readFileSync(path.join(outputDirectory, 'runtime', 'routes.js'), 'utf8'),
    [
      '// Generated by Wizz. Edits will be overwritten.',
      'export const pageModules = [',
      '  {',
      '    "filePath": "App.wizz",',
      '    "modulePath": "../App.js",',
      '    "routePath": "/",',
      '    "serverModulePath": "../App.server.js",',
      '    "hydratableModulePath": "../App.hydrate.js"',
      '  },',
      '  {',
      '    "filePath": "pages/Home.wizz",',
      '    "modulePath": "../pages/Home.js",',
      '    "routePath": "/home",',
      '    "serverModulePath": "../pages/Home.server.js",',
      '    "hydratableModulePath": "../pages/Home.hydrate.js"',
      '  }',
      '];',
      'export const errorModule = null;',
      ''
    ].join('\n')
  );
  assert.equal(
    fs.readFileSync(path.join(outputDirectory, 'runtime', 'main.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, 'src', 'runtime', 'main.js'), 'utf8')
  );
  assert.equal(logger.errors.length, 0);
});

test('emits the App root route when the project has no pages directory', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>App</p></main>');

  buildProject(inputDirectory, outputDirectory, createLogger());

  assert.equal(
    fs.readFileSync(path.join(outputDirectory, 'runtime', 'routes.js'), 'utf8'),
    [
      '// Generated by Wizz. Edits will be overwritten.',
      'export const pageModules = [',
      '  {',
      '    "filePath": "App.wizz",',
      '    "modulePath": "../App.js",',
      '    "routePath": "/",',
      '    "serverModulePath": "../App.server.js",',
      '    "hydratableModulePath": "../App.hydrate.js"',
      '  }',
      '];',
      'export const errorModule = null;',
      ''
    ].join('\n')
  );
});

test('keeps pages whose imported component fails the gate client-only, chaining the deepest reason', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  // The imported component itself has an unvouched import (its own child
  // build does not exist), which keeps the importing page client-only too;
  // the note chains the child's own gate failure as the underlying reason.
  writeFile(
    path.join(inputDirectory, 'pages', 'Static.wizz'),
    '<script>\nimport Counter from "../components/Counter.wizz";\n</script><main><Counter /></main>'
  );
  writeFile(
    path.join(inputDirectory, 'components', 'Counter.wizz'),
    '<script>\nimport Ghost from "./Ghost.wizz";\n</script><div><Ghost /></div>'
  );

  const logger = createLogger();
  const result = buildProject(inputDirectory, outputDirectory, logger);

  // Ineligibility is not a build failure: the client modules compile, only
  // the server targets reject the surface.
  assert.deepEqual(result, { compiledCount: 2, failedCount: 0 });
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'pages', 'Static.js'), 'utf8'),
    /^export default function mountComponent\(__wizzHost, __wizzProps = \{\}, __wizzAnchor = null\)/m
  );
  assert.equal(fs.existsSync(path.join(outputDirectory, 'pages', 'Static.server.js')), false);
  assert.equal(fs.existsSync(path.join(outputDirectory, 'pages', 'Static.hydrate.js')), false);
  // The ineligible child ships client-only as well.
  assert.equal(fs.existsSync(path.join(outputDirectory, 'components', 'Counter.server.js')), false);
  assert.equal(fs.existsSync(path.join(outputDirectory, 'components', 'Counter.hydrate.js')), false);
  assert.equal(
    fs.readFileSync(path.join(outputDirectory, 'runtime', 'routes.js'), 'utf8'),
    [
      '// Generated by Wizz. Edits will be overwritten.',
      'export const pageModules = [',
      '  {',
      '    "filePath": "pages/Static.wizz",',
      '    "modulePath": "../pages/Static.js",',
      '    "routePath": "/static",',
      '    "serverModulePath": null,',
      '    "hydratableModulePath": null',
      '  }',
      '];',
      'export const errorModule = null;',
      ''
    ].join('\n')
  );
  assert.equal(logger.errors.length, 0);
  const notices = logger.messages.filter((message) => message.startsWith('Note: server rendering skipped for'));
  // Both files are ineligible and each reports its own reason.
  assert.equal(notices.length, 2);
  const pageNotice = notices.find((message) => message.includes(path.join('pages', 'Static.wizz')));
  const componentNotice = notices.find((message) => message.includes(path.join('components', 'Counter.wizz')));
  assert.ok(pageNotice && componentNotice);
  assert.match(pageNotice, /<Counter> cannot be rendered server-side at .*:\d+:\d+\./);
  // The page's reason chains the component's own failure, which chains the
  // missing grandchild build two levels deep.
  assert.match(pageNotice, /Underlying reason: Server rendering does not support component tags; <Ghost> cannot be rendered server-side at .*:\d+:\d+\./);
  assert.match(componentNotice, /<Ghost> cannot be rendered server-side at .*:\d+:\d+\./);
  assert.match(componentNotice, /No server-renderable build was provided for this import\./);
  assert.match(pageNotice, /Serving the client build only\.$/);
});

test('reports cyclic component imports as ineligibility instead of recursing forever', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(
    path.join(inputDirectory, 'components', 'A.wizz'),
    '<script>\nimport B from "./B.wizz";\n</script><div><B /></div>'
  );
  writeFile(
    path.join(inputDirectory, 'components', 'B.wizz'),
    '<script>\nimport A from "./A.wizz";\n</script><div><A /></div>'
  );

  const logger = createLogger();
  const result = buildProject(inputDirectory, outputDirectory, logger);

  // The cycle is a server-rendering ineligibility, not a client build failure.
  assert.deepEqual(result, { compiledCount: 2, failedCount: 0 });
  assert.equal(fs.existsSync(path.join(outputDirectory, 'components', 'A.server.js')), false);
  assert.equal(fs.existsSync(path.join(outputDirectory, 'components', 'B.server.js')), false);
  const notices = logger.messages.filter((message) => message.startsWith('Note: server rendering skipped for'));
  assert.equal(notices.length, 2);
  assert.match(notices[0], /Underlying reason: its import graph contains a cycle\./);
  assert.match(notices[1], /Underlying reason: its import graph contains a cycle\./);
});

test('ships server builds for eligible component files so importing pages can render them', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>App</p></main>');
  writeFile(path.join(inputDirectory, 'components', 'Nav.wizz'), '<nav><p>Nav</p></nav>');

  buildProject(inputDirectory, outputDirectory, createLogger());

  // An eligible non-route component ships its server and hydratable builds
  // beside the client module: a page's server module imports them.
  assert.equal(fs.existsSync(path.join(outputDirectory, 'components', 'Nav.js')), true);
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'components', 'Nav.server.js'), 'utf8'),
    /^export function renderComponent\(__wizzProps = \{\}\)/m
  );
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'components', 'Nav.hydrate.js'), 'utf8'),
    /^export function hydrateComponent\(__wizzHost, __wizzProps = \{\}, __wizzState = null\)/m
  );
  // Components are never routes, so the manifest still excludes them.
  assert.doesNotMatch(
    fs.readFileSync(path.join(outputDirectory, 'runtime', 'routes.js'), 'utf8'),
    /Nav/
  );
});

test('vouches an eligible import graph so a component-importing page server-renders', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  // Counter is fully server-renderable, so the page rendering it is eligible
  // through the import graph: the build vouches for the child and both files
  // ship server builds.
  writeFile(
    path.join(inputDirectory, 'pages', 'Static.wizz'),
    '<script>\nimport Counter from "../components/Counter.wizz";\n</script><main><Counter /></main>'
  );
  writeFile(
    path.join(inputDirectory, 'components', 'Counter.wizz'),
    '<script>let count = 0;</script><div><button>Clicks: {count}</button></div>'
  );

  const logger = createLogger();
  const result = buildProject(inputDirectory, outputDirectory, logger);

  assert.deepEqual(result, { compiledCount: 2, failedCount: 0 });
  assert.equal(logger.errors.length, 0);
  assert.equal(logger.messages.filter((message) => message.startsWith('Note: server rendering skipped for')).length, 0);
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'pages', 'Static.server.js'), 'utf8'),
    /^import \* as __wizzServer_Counter from "\.\.\/components\/Counter\.server\.js";/m
  );
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'components', 'Counter.server.js'), 'utf8'),
    /^export function renderComponent\(__wizzProps = \{\}\)/m
  );
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'pages', 'Static.hydrate.js'), 'utf8'),
    /^import \* as __wizzHydrate_Counter from "\.\.\/components\/Counter\.hydrate\.js";/m
  );
  assert.equal(
    fs.readFileSync(path.join(outputDirectory, 'runtime', 'routes.js'), 'utf8'),
    [
      '// Generated by Wizz. Edits will be overwritten.',
      'export const pageModules = [',
      '  {',
      '    "filePath": "pages/Static.wizz",',
      '    "modulePath": "../pages/Static.js",',
      '    "routePath": "/static",',
      '    "serverModulePath": "../pages/Static.server.js",',
      '    "hydratableModulePath": "../pages/Static.hydrate.js"',
      '  }',
      '];',
      'export const errorModule = null;',
      ''
    ].join('\n')
  );
});

test('removes a deleted page from the route manifest after a rebuild', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  const removedPage = path.join(inputDirectory, 'pages', 'Archive.wizz');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main>App</main>');
  writeFile(removedPage, '<main>Archive</main>');

  buildProject(inputDirectory, outputDirectory, createLogger());
  assert.match(fs.readFileSync(path.join(outputDirectory, 'runtime', 'routes.js'), 'utf8'), /"routePath": "\/archive"/);

  fs.rmSync(removedPage);
  buildProject(inputDirectory, outputDirectory, createLogger());
  assert.doesNotMatch(fs.readFileSync(path.join(outputDirectory, 'runtime', 'routes.js'), 'utf8'), /archive/i);
});

test('continues after invalid components and reports every failure with its path', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  const invalidPath = path.join(inputDirectory, 'pages', 'Broken.wizz');
  const validPath = path.join(inputDirectory, 'pages', 'Home.wizz');
  writeFile(invalidPath, '<main><p>Broken</main>');
  writeFile(validPath, '<main><p>Home</p></main>');

  const logger = createLogger();
  const result = buildProject(inputDirectory, outputDirectory, logger);

  assert.deepEqual(result, { compiledCount: 1, failedCount: 1 });
  assert.equal(fs.existsSync(path.join(outputDirectory, 'pages', 'Broken.js')), false);
  assert.match(
    fs.readFileSync(path.join(outputDirectory, 'pages', 'Home.js'), 'utf8'),
    /^export default function mountComponent\(__wizzHost, __wizzProps = \{\}, __wizzAnchor = null\)/m
  );
  assert.equal(logger.errors.length, 1);
  assert.match(logger.errors[0], new RegExp(`Compilation failed for ${invalidPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`));
  assert.match(logger.errors[0], /Mismatched closing tag|Unclosed tag/);
  assert.match(logger.errors[0], new RegExp(`${invalidPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:1:16`));
  assert.match(logger.errors[0], /1 \| <main><p>Broken<\/main>\n  \|                \^/);
});

test('rejects a missing input directory and identical input and output directories', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  fs.mkdirSync(inputDirectory);

  assert.throws(
    () => buildProject(path.join(projectDirectory, 'missing'), path.join(projectDirectory, 'dist')),
    /Input directory does not exist or is not a directory/
  );
  assert.throws(
    () => buildProject(inputDirectory, inputDirectory),
    /Input and output directories must be different\./
  );
});

test('returns a non-zero status when one or more project components fail', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'Broken.wizz'), '<main><p>Broken</main>');

  assert.equal(main([inputDirectory, outputDirectory], createLogger()), 1);
});

test('the CLI sets a non-zero exit code when compilation fails', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  writeFile(path.join(inputDirectory, 'Broken.wizz'), '<main><p>Broken</main>');

  const result = spawnSync(process.execPath, [
    path.join(__dirname, 'build.js'),
    inputDirectory,
    path.join(projectDirectory, 'dist')
  ], { encoding: 'utf8' });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Compilation failed for .*Broken\.wizz:/);
});

test('copies runtime modules without requiring component files', (t) => {
  const outputDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(outputDirectory, { recursive: true, force: true }));

  copyRuntimeModules(outputDirectory);

  assert.equal(
    fs.readFileSync(path.join(outputDirectory, 'runtime', 'main.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, 'src', 'runtime', 'main.js'), 'utf8')
  );
});
test('extracts styled component rules into wizz.css linked from the copied shell', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  // The motivating case: two components on one page with conflicting h2
  // rules, plus an @media block and a @keyframes rule to prove the extracted
  // CSS is scoped exactly like the injected <style> tags are.
  writeFile(
    path.join(inputDirectory, 'components', 'Card.wizz'),
    '<div><h2>Card title</h2></div><wizz:style>h2 { font-size: 24px } @media (min-width: 600px) { h2 { font-size: 28px } }</wizz:style>'
  );
  writeFile(
    path.join(inputDirectory, 'components', 'Panel.wizz'),
    '<div><h2>Panel title</h2></div><wizz:style>h2 { font-size: 30px }\n@keyframes panel-in { from { opacity: 0 } }</wizz:style>'
  );
  writeFile(
    path.join(inputDirectory, 'pages', 'Home.wizz'),
    '<script>import Card from "../components/Card.wizz";\nimport Panel from "../components/Panel.wizz";</script><main><Card /><Panel /><h2>Page heading</h2></main>'
  );
  writeFile(path.join(inputDirectory, 'index.html'), [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <title>Showcase</title>',
    '</head>',
    '<body>',
    '  <div id="app"></div>',
    '</body>',
    '</html>',
    ''
  ].join('\n'));

  buildProject(inputDirectory, outputDirectory, createLogger());

  const stylesheet = fs.readFileSync(path.join(outputDirectory, 'wizz.css'), 'utf8');
  // Discovery order: components sort before pages, so Card precedes Panel;
  // each block carries its source file header.
  // The scanner preserves the author's formatting verbatim; only the
  // selectors and keyframe names are rewritten.
  assert.match(stylesheet, /\/\* components\/Card\.wizz \*\/\nh2\[data-wizz-s="[a-z0-9]+"\] \{ font-size: 24px \} @media \(min-width: 600px\) \{ h2\[data-wizz-s="[a-z0-9]+"\] \{ font-size: 28px \} \}/);
  assert.match(stylesheet, /\/\* components\/Panel\.wizz \*\/\nh2\[data-wizz-s="[a-z0-9]+"\] \{ font-size: 30px \}\n@keyframes panel-in-[a-z0-9]+ \{ from \{ opacity: 0 \} \}/);
  // The two conflicting h2 rules scope to different attributes.
  const scopes = [...stylesheet.matchAll(/h2\[data-wizz-s="([^"]+)"\]/g)].map((match) => match[1]);
  assert.equal(new Set(scopes).size, 2);
  assert.equal(scopes.length, 3); // Card twice (base + media), Panel once

  // The copied shell links the stylesheet before </head>.
  const shell = fs.readFileSync(path.join(outputDirectory, 'index.html'), 'utf8');
  const linkIndex = shell.indexOf('<link rel="stylesheet" href="/wizz.css">');
  assert.ok(linkIndex !== -1, 'shell should link wizz.css');
  assert.ok(linkIndex < shell.indexOf('</head>'), 'link should come before </head>');
  assert.ok(shell.includes('<title>Showcase</title>'), 'shell content is preserved');
  assert.ok(shell.includes('<div id="app"></div>'), 'mount point is preserved');
});

test('copies the document shell verbatim when no component has styles', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>App</p></main>');
  const shell = '<!DOCTYPE html>\n<html><head><title>Plain</title></head><body><div id="app"></div></body></html>';
  writeFile(path.join(inputDirectory, 'index.html'), shell);

  buildProject(inputDirectory, outputDirectory, createLogger());

  assert.equal(fs.existsSync(path.join(outputDirectory, 'wizz.css')), false);
  assert.equal(fs.readFileSync(path.join(outputDirectory, 'index.html'), 'utf8'), shell);
});

test('copies a shell-side App.css into the output for the root layout', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><h1>Hi</h1></main><wizz:style>h1 { color: red }</wizz:style>');
  writeFile(path.join(inputDirectory, 'index.html'), [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '  <link rel="stylesheet" href="./App.css">',
    '</head>',
    '<body>',
    '  <div id="app"></div>',
    '</body>',
    '</html>',
    ''
  ].join('\n'));
  const appCss = ':root { --wizz-accent: #facc15; }\n';
  writeFile(path.join(inputDirectory, 'App.css'), appCss);

  buildProject(inputDirectory, outputDirectory, createLogger());

  // The global stylesheet is part of the document set: the shell links it as
  // ./App.css, so the build must ship it or the link 404s. Its name cannot
  // meet the extracted file's on any filesystem, so these assertions hold on
  // case-insensitive and case-sensitive hosts alike (issue #75).
  const builtAppCss = fs.readFileSync(path.join(outputDirectory, 'App.css'), 'utf8');
  const builtExtractedCss = fs.readFileSync(path.join(outputDirectory, 'wizz.css'), 'utf8');
  assert.equal(builtAppCss, appCss, 'the shell stylesheet copies verbatim beside the extracted one');
  assert.equal(builtExtractedCss.includes('color: red'), true, 'the extracted styles are never clobbered by the copy');
  assert.equal(builtExtractedCss.includes(appCss.trim()), false, 'the global stylesheet does not leak into the extracted file');
  assert.equal(fs.readdirSync(outputDirectory).filter((name) => /\.css$/i.test(name)).length, 2);
  // The built shell links both stylesheets exactly once each.
  const shell = fs.readFileSync(path.join(outputDirectory, 'index.html'), 'utf8');
  assert.equal(shell.split('./App.css').length - 1, 1);
  assert.equal(shell.split('href="/wizz.css"').length - 1, 1);
});

test('copies App.css from the shell directory for the src layout', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  // The conventional layout: components in src/, shell and global stylesheet
  // at the project root.
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>App</p></main>');
  writeFile(path.join(projectDirectory, 'index.html'), '<!DOCTYPE html>\n<html><head><link rel="stylesheet" href="./App.css"></head><body><div id="app"></div></body></html>');
  const appCss = 'html, body { background-color: #0b0f14; }\n';
  writeFile(path.join(projectDirectory, 'App.css'), appCss);

  buildProject(inputDirectory, outputDirectory, createLogger());

  assert.equal(fs.readFileSync(path.join(outputDirectory, 'App.css'), 'utf8'), appCss);
});

test('builds without an App.css when the project has none', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>App</p></main>');
  writeFile(path.join(inputDirectory, 'index.html'), '<!DOCTYPE html>\n<html><head></head><body><div id="app"></div></body></html>');

  const logger = createLogger();
  buildProject(inputDirectory, outputDirectory, logger);

  assert.equal(fs.existsSync(path.join(outputDirectory, 'App.css')), false);
  assert.equal(logger.errors.length, 0);
});

test('a shell-less project does not copy a stray App.css', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  // App.css is part of the document set, so it is only copied when a shell
  // was found to link it; a shell-less project keeps today's behavior.
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>App</p></main>');
  writeFile(path.join(inputDirectory, 'App.css'), ':root { color-scheme: dark; }\n');

  buildProject(inputDirectory, outputDirectory, createLogger());

  assert.equal(fs.existsSync(path.join(outputDirectory, 'App.css')), false);
});

test('leaves an already-linked wizz.css reference alone', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(
    path.join(inputDirectory, 'App.wizz'),
    '<main><p>App</p></main><wizz:style>main { padding: 0 }</wizz:style>'
  );
  const shell = '<!DOCTYPE html>\n<html><head><link rel="stylesheet" href="/wizz.css"></head><body><div id="app"></div></body></html>';
  writeFile(path.join(inputDirectory, 'index.html'), shell);

  buildProject(inputDirectory, outputDirectory, createLogger());

  // The stylesheet is still extracted, but the author's own link stands.
  assert.match(fs.readFileSync(path.join(outputDirectory, 'wizz.css'), 'utf8'), /main\[data-wizz-s="[a-z0-9]+"\]/);
  const builtShell = fs.readFileSync(path.join(outputDirectory, 'index.html'), 'utf8');
  assert.equal(builtShell.split('/wizz.css').length - 1, 1); // the author's own link, unmodified
  assert.equal((builtShell.match(/<link /g) || []).length, 1);
});

test('builds styled components without a document shell', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(
    path.join(inputDirectory, 'App.wizz'),
    '<main><p>App</p></main><wizz:style>main { padding: 0 }</wizz:style>'
  );

  const logger = createLogger();
  const result = buildProject(inputDirectory, outputDirectory, logger);

  // Existing behavior is preserved: no shell at the input root is not an
  // error, and the dev server reports the missing shell at serve time.
  assert.deepEqual(result, { compiledCount: 1, failedCount: 0 });
  assert.match(fs.readFileSync(path.join(outputDirectory, 'wizz.css'), 'utf8'), /main\[data-wizz-s="[a-z0-9]+"\]/);
  assert.equal(fs.existsSync(path.join(outputDirectory, 'index.html')), false);
  assert.match(logger.messages.join('\n'), /no index\.html document shell was found/);
});

test('finds the document shell at the project root for the src layout', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  // The conventional layout: components in src/, index.html at the root.
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(
    path.join(inputDirectory, 'App.wizz'),
    '<main><p>App</p></main><wizz:style>p { margin: 0 }</wizz:style>'
  );
  writeFile(path.join(projectDirectory, 'index.html'), '<!DOCTYPE html>\n<html><head></head><body><div id="app"></div></body></html>');

  const logger = createLogger();
  buildProject(inputDirectory, outputDirectory, logger);

  const shell = fs.readFileSync(path.join(outputDirectory, 'index.html'), 'utf8');
  assert.match(shell, /<link rel="stylesheet" href="\/wizz\.css">/);
  assert.equal(logger.messages.filter((message) => message.includes('document shell')).length, 0);
});

test('threads moduleQuery into child server import specifiers', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'Card.wizz'), '<article><h2>Card</h2></article>');
  writeFile(
    path.join(inputDirectory, 'App.wizz'),
    '<script>import Card from "./Card.wizz";</script><main><Card /></main>'
  );

  buildProject(inputDirectory, outputDirectory, createLogger(), { moduleQuery: '?v=42-1' });

  const appServer = fs.readFileSync(path.join(outputDirectory, 'App.server.js'), 'utf8');
  assert.match(appServer, /^import \* as __wizzServer_Card from "\.\/Card\.server\.js\?v=42-1";$/m);
  // The child module itself receives the option too, though it renders no
  // component tags and therefore emits no imports.
  const cardServer = fs.readFileSync(path.join(outputDirectory, 'Card.server.js'), 'utf8');
  assert.doesNotMatch(cardServer, /^import \* as __wizzServer_/m);
});

test('pins the output directory as ES modules for Node-side imports', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>Ready</p></main>');

  buildProject(inputDirectory, outputDirectory, createLogger());

  // Node 22 before 22.7 has no unflagged module-syntax detection: without this
  // marker, importing
  // the emitted server modules from a CommonJS application (the SSR recipe)
  // fails on it. The dev server makes the same import on every request.
  const markerPath = path.join(outputDirectory, 'package.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, 'utf8')), { type: 'module' });
});

test('a package.json already present in the output directory is respected', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>Ready</p></main>');
  writeFile(path.join(outputDirectory, 'package.json'), '{"type":"commonjs","name":"embedder-dist"}');

  buildProject(inputDirectory, outputDirectory, createLogger());

  // The embedding project may have placed it deliberately; a build is an
  // overwrite of Wizz's own artifacts, not of the output directory's owner.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outputDirectory, 'package.json'), 'utf8')), {
    type: 'commonjs',
    name: 'embedder-dist'
  });
});

test('the node adapter option generates a self-contained SSR host into the output', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>Ready</p></main>');

  const logger = createLogger();
  buildProject(inputDirectory, outputDirectory, logger, { adapter: 'node' });

  const hostPath = path.join(outputDirectory, NODE_ADAPTER_HOST_FILENAME);
  assert.equal(fs.existsSync(hostPath), true);
  assert.equal(logger.messages.some((message) => message.includes('node adapter host')), true);

  const hostSource = fs.readFileSync(hostPath, 'utf8');
  // The host is self-contained: only Node builtins and this build's artifacts.
  assert.match(hostSource, /^\/\/ Generated by Wizz \(node adapter\)/);
  assert.match(hostSource, /from 'node:http'/);
  assert.match(hostSource, /runtimeDirectory, 'routes\.js'\)\)\.href/);
  assert.match(hostSource, /runtimeDirectory, 'apiRoutes\.js'\)\)\.href/);
  assert.equal(/from '\.\.?\/(build|scripts)/.test(hostSource), false);
  // The serving protocol mirrors the dev server: /server refusal, exact
  // pathname route matching, head markers, the state script as a SIBLING of
  // the mount point, function-form replacements, and the /api 404-JSON rule.
  assert.match(hostSource, /SERVER_OUTPUT_PREFIX/);
  assert.match(hostSource, /<!--wizz:head-start-->/);
  assert.match(hostSource, /\.replace\(mountPoint, \(\) => /);
  assert.match(hostSource, /\.replace\('<\/head>', \(\) => /);
  assert.match(hostSource, /serializeInitialState/);
  assert.match(hostSource, /renderComponent/);
  assert.match(hostSource, /API_ROUTE_PREFIX/);
  // The SPA fallback and the traversal guard are load-bearing.
  assert.match(hostSource, /path\.relative\(dist, filePath\)/);
  assert.match(hostSource, /response\.end\(shell\)/);
});

test('a build without the adapter option emits no host file', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>Ready</p></main>');

  buildProject(inputDirectory, outputDirectory, createLogger());

  assert.equal(fs.existsSync(path.join(outputDirectory, NODE_ADAPTER_HOST_FILENAME)), false);
});

test('an unknown adapter name is a programmer error, not an author error', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>Ready</p></main>');

  assert.throws(
    () => buildProject(inputDirectory, outputDirectory, createLogger(), { adapter: 'vercel' }),
    TypeError
  );
});

test('the build --json envelope format string is versioned', () => {
  assert.equal(BUILD_DIAGNOSTICS_FORMAT, 'wizz-build-diagnostics@1');
});

test('the JSON build mode returns an envelope with per-file diagnostics', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>Ready</p></main>');
  writeFile(path.join(inputDirectory, 'Broken.wizz'), '<main><p>Broken</main>');

  const result = buildProject(inputDirectory, outputDirectory, createLogger(), { json: true });

  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.length, 1);
  assert.deepEqual(result.diagnostics[0], {
    code: 'WIZZ-P018',
    severity: 'error',
    message: 'Mismatched closing tag. Expected </p>, found </main> at Broken.wizz:1:16.',
    file: 'Broken.wizz',
    line: 1,
    column: 16
  });
  assert.deepEqual(result.files, [
    { file: 'App.wizz', serverRenderable: true },
    { file: 'Broken.wizz', serverRenderable: false }
  ]);
  // The envelope is a build result: artifacts are still written for the
  // files that compiled.
  assert.equal(fs.existsSync(path.join(outputDirectory, 'App.js')), true);
  assert.equal(fs.existsSync(path.join(outputDirectory, 'Broken.js')), false);
});

test('the JSON build mode returns an empty envelope for a clean build', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><p>Ready</p></main>');

  const result = buildProject(inputDirectory, outputDirectory, createLogger(), { json: true });

  assert.deepEqual(result, {
    compiledCount: 1,
    failedCount: 0,
    ok: true,
    diagnostics: [],
    files: [{ file: 'App.wizz', serverRenderable: true }]
  });
});

test('the JSON build mode turns build-level failures into envelope records', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  // A route inside the reserved /runtime namespace makes the manifest
  // validation throw after the client builds have succeeded.
  writeFile(path.join(inputDirectory, 'pages', 'runtime', 'Status.wizz'), '<main><p>Up</p></main>');

  const result = buildProject(inputDirectory, outputDirectory, createLogger(), { json: true });

  assert.equal(result.ok, false);
  assert.equal(result.failedCount, 0);
  assert.deepEqual(result.diagnostics, [{
    code: null,
    severity: 'error',
    message: "Route '/runtime/status' is reserved for Wizz runtime files: pages/runtime/Status.wizz",
    file: 'pages/runtime/Status.wizz',
    line: null,
    column: null
  }]);
});

test('the JSON build mode reports build-level errors for unusable directories', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const result = buildProject(
    path.join(projectDirectory, 'missing'),
    path.join(projectDirectory, 'dist'),
    createLogger(),
    { json: true }
  );

  assert.equal(result.ok, false);
  assert.deepEqual(result.diagnostics, [{
    code: null,
    severity: 'error',
    message: `Input directory does not exist or is not a directory: ${path.join(projectDirectory, 'missing')}`,
    file: null,
    line: null,
    column: null
  }]);
  assert.deepEqual(result.files, []);
});

test('the JSON build mode never throws for compile failures', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));

  const inputDirectory = path.join(projectDirectory, 'src');
  writeFile(path.join(inputDirectory, 'App.wizz'), '{/each}');

  const result = buildProject(inputDirectory, path.join(projectDirectory, 'dist'), createLogger(), { json: true });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, 'WIZZ-P003');
});

test('main prints only the diagnostics envelope in JSON mode and exits non-zero on failure', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<main><p>Ready</p></main>');
  writeFile(path.join(projectDirectory, 'src', 'Broken.wizz'), '<main><p>Broken</main>');

  const printed = [];
  const originalLog = console.log;
  console.log = (message) => printed.push(message);
  let exitCode;
  try {
    exitCode = main([path.join(projectDirectory, 'src'), path.join(projectDirectory, 'dist'), '--json']);
  } finally {
    console.log = originalLog;
  }

  assert.equal(exitCode, 1);
  assert.equal(printed.length, 1);
  const envelope = JSON.parse(printed[0]);
  assert.deepEqual(Object.keys(envelope), ['format', 'ok', 'diagnostics', 'files']);
  assert.equal(envelope.format, 'wizz-build-diagnostics@1');
  assert.equal(envelope.ok, false);
  assert.equal(envelope.diagnostics[0].code, 'WIZZ-P018');
  assert.equal(envelope.diagnostics[0].file, 'Broken.wizz');
  assert.deepEqual(envelope.files.map((entry) => entry.file), ['App.wizz', 'Broken.wizz']);
});

test('main prints only the diagnostics envelope in JSON mode and exits zero when clean', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<main><p>Ready</p></main>');

  const printed = [];
  const originalLog = console.log;
  console.log = (message) => printed.push(message);
  let exitCode;
  try {
    exitCode = main(['--json', path.join(projectDirectory, 'src'), path.join(projectDirectory, 'dist')]);
  } finally {
    console.log = originalLog;
  }

  assert.equal(exitCode, 0);
  const envelope = JSON.parse(printed[0]);
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.diagnostics, []);
  assert.deepEqual(envelope.files, [{ file: 'App.wizz', serverRenderable: true }]);
});

test('the JSON envelope names the adapter when one runs and omits the field otherwise', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<main><p>Ready</p></main>');

  const printed = [];
  const originalLog = console.log;
  console.log = (message) => printed.push(message);
  let withAdapter;
  let adapterEnvelope;
  let withoutAdapter;
  let staticEnvelope;
  try {
    withAdapter = main(['--json', '--adapter=node', path.join(projectDirectory, 'src'), path.join(projectDirectory, 'dist')]);
    adapterEnvelope = JSON.parse(printed[0]);
    printed.length = 0;
    withoutAdapter = main(['--json', path.join(projectDirectory, 'src'), path.join(projectDirectory, 'dist')]);
    staticEnvelope = JSON.parse(printed[0]);
  } finally {
    console.log = originalLog;
  }

  assert.equal(withAdapter, 0);
  // Additive within format version 1: the adapter field appears only when an
  // adapter ran, so existing consumers parse a static envelope unchanged.
  assert.equal(adapterEnvelope.adapter, 'node');
  assert.deepEqual(Object.keys(adapterEnvelope), ['format', 'ok', 'diagnostics', 'files', 'adapter']);

  assert.equal(withoutAdapter, 0);
  assert.equal('adapter' in staticEnvelope, false);
});

// ---------------------------------------------------------------------------
// Milestone 21: server API route artifacts
// ---------------------------------------------------------------------------

test('a project without server/api still emits an empty api manifest', (t) => {
  const inputDirectory = createTemporaryDirectory();
  const outputDirectory = createTemporaryDirectory();
  t.after(() => { fs.rmSync(inputDirectory, { recursive: true, force: true }); fs.rmSync(outputDirectory, { recursive: true, force: true }); });
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main>Hi</main>');

  const result = buildProject(inputDirectory, outputDirectory, createLogger());
  assert.equal(result.failedCount, 0);

  const manifestPath = path.join(outputDirectory, 'runtime', 'apiRoutes.js');
  assert.equal(fs.existsSync(manifestPath), true);
  assert.equal(fs.existsSync(path.join(outputDirectory, 'server')), false);
  assert.match(fs.readFileSync(manifestPath, 'utf8'), /export const apiModules = \[\]/);
});

test('api handlers copy verbatim with a manifest advertising their routes', (t) => {
  const inputDirectory = createTemporaryDirectory();
  const outputDirectory = createTemporaryDirectory();
  t.after(() => { fs.rmSync(inputDirectory, { recursive: true, force: true }); fs.rmSync(outputDirectory, { recursive: true, force: true }); });
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main>Hi</main>');
  const handlerSource = 'export default async function handler() { return process.env.SECRET_KEY; };\n';
  writeFile(path.join(inputDirectory, 'server', 'api', 'index.js'), handlerSource);
  writeFile(path.join(inputDirectory, 'server', 'api', 'v1', 'Users.js'), 'export default async function handler() { return 1; };\n');
  writeFile(path.join(inputDirectory, 'server', 'api', '_shared.js'), 'export const helper = 1;\n');
  writeFile(path.join(inputDirectory, '.env.server'), 'SECRET_KEY=never-copied\n');

  buildProject(inputDirectory, outputDirectory, createLogger());

  // Verbatim copies under dist/server/api, importable as ESM (dist pins
  // type: module) but never web-served by the dev server's /server/ guard.
  assert.equal(
    fs.readFileSync(path.join(outputDirectory, 'server', 'api', 'index.js'), 'utf8'),
    handlerSource
  );
  assert.equal(
    fs.readdirSync(path.join(outputDirectory, 'server', 'api', 'v1'))[0],
    'Users.js',
    'lowercasing is route-level only: file copies keep authored names'
  );
  // Private modules copy too (handlers import them) but stay out of the
  // manifest — they are not routable.
  assert.equal(fs.readFileSync(path.join(outputDirectory, 'server', 'api', '_shared.js'), 'utf8'), 'export const helper = 1;\n');

  const manifestPath = path.join(outputDirectory, 'runtime', 'apiRoutes.js');
  const manifest = fs.readFileSync(manifestPath, 'utf8');
  assert.equal(manifest.includes('_shared'), false);
  assert.match(manifest, /"routePath": "\/api"/);
  assert.match(manifest, /"routePath": "\/api\/v1\/users"/);
  assert.match(manifest, /"filePath": "server\/api\/index\.js"/);

  // Secrets stay in the project root; neither the copy nor the manifest
  // carries them, and dist contains no .env.server.
  assert.equal(fs.existsSync(path.join(outputDirectory, '.env.server')), false);
  assert.equal(manifest.includes('SECRET_KEY'), false);
});

test('an api route collision fails the build but writes an empty manifest', (t) => {
  const inputDirectory = createTemporaryDirectory();
  const outputDirectory = createTemporaryDirectory();
  t.after(() => { fs.rmSync(inputDirectory, { recursive: true, force: true }); fs.rmSync(outputDirectory, { recursive: true, force: true }); });
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main>Hi</main>');
  writeFile(path.join(inputDirectory, 'server', 'api', 'health', 'index.js'), 'export default 1;\n');
  writeFile(path.join(inputDirectory, 'server', 'api', 'health.js'), 'export default 2;\n');

  const logger = createLogger();
  const result = buildProject(inputDirectory, outputDirectory, logger);
  assert.equal(result.failedCount, 1);
  assert.equal(logger.errors.some((message) => /Ambiguous API route/.test(message)), true);

  // The empty manifest replaces any stale routing table from an earlier
  // build, and no handler copies land.
  assert.match(fs.readFileSync(path.join(outputDirectory, 'runtime', 'apiRoutes.js'), 'utf8'), /export const apiModules = \[\]/);
  assert.equal(fs.existsSync(path.join(outputDirectory, 'server', 'api', 'health.js')), false);
});

test('the JSON build mode reports an api route collision as an envelope record', (t) => {
  const inputDirectory = createTemporaryDirectory();
  const outputDirectory = createTemporaryDirectory();
  t.after(() => { fs.rmSync(inputDirectory, { recursive: true, force: true }); fs.rmSync(outputDirectory, { recursive: true, force: true }); });
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main>Hi</main>');
  writeFile(path.join(inputDirectory, 'server', 'api', 'health', 'index.js'));
  writeFile(path.join(inputDirectory, 'server', 'api', 'health.js'));

  const result = buildProject(inputDirectory, outputDirectory, createLogger(), { json: true });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0].code, null);
  assert.match(result.diagnostics[0].message, /Ambiguous API route/);
});

test('a page cannot claim the reserved /api namespace', () => {
  assert.throws(
    () => validateRouteEntries([{ routePath: '/api', filePath: 'src/pages/Api.wizz', inputPath: '/x/pages/Api.wizz' }]),
    /reserved for server API routes/
  );
  assert.throws(
    () => validateRouteEntries([{ routePath: '/api/health', filePath: 'src/pages/Api/Health.wizz', inputPath: '/x/pages/Api/Health.wizz' }]),
    /reserved for server API routes/
  );
  assert.doesNotThrow(() => validateRouteEntries([{ routePath: '/apis', filePath: 'src/pages/Apis.wizz', inputPath: '/x/pages/Apis.wizz' }]));
});

// ---------------------------------------------------------------------------
// Node adapter: `--adapter node` generates a standalone SSR + API host
// ---------------------------------------------------------------------------

// Reserve a genuinely free port by binding an ephemeral listener and
// releasing it (the same pattern test/dev.test.js uses): a hardcoded port
// fails spuriously on any machine or CI runner where something already
// listens on it.
function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Spawns `node dist/server.mjs` on a reserved free port and resolves once the
// host's listen line appears on stdout; rejects if the host exits first.
function startAdapterHost(t, distDirectory, extraEnv = {}, nodeArgs = []) {
  return reserveFreePort().then((port) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, path.join(distDirectory, NODE_ADAPTER_HOST_FILENAME)], {
      env: { ...process.env, PORT: String(port), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(
      () => reject(new Error(`the node adapter host never started: ${stderr}`)),
      10000
    );
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('serving')) {
        clearTimeout(timer);
        resolve({ child, port, stderr: () => stderr });
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the node adapter host exited early with code ${code}: ${stderr}`));
    });
    t.after(() => child.kill());
  }));
}

// Spawns the host and resolves its exit status: for the failure paths, which
// must exit fast with guidance on stderr, never a stack trace.
function runAdapterHostToExit(distDirectory, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(distDirectory, NODE_ADAPTER_HOST_FILENAME)], {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the host never exited: ${stderr}`));
    }, 10000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

// The adapter's done-when: `node dist/server.mjs` serves the built project
// standalone — SSR routes with delivered state, API handlers, static assets,
// the /server refusal, and the shell fallback — with nothing but dist/ and
// Node itself.
test('the node adapter host serves the built project standalone', async (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  initProject(projectDirectory);

  buildProject(
    path.join(projectDirectory, 'src'),
    path.join(projectDirectory, 'dist'),
    { log() {}, error() {} },
    { adapter: 'node' }
  );

  const { child, port } = await startAdapterHost(t, path.join(projectDirectory, 'dist'));
  const url = `http://127.0.0.1:${port}`;

  try {
    // SSR route: head markers delivered, and the state script a SIBLING of
    // the mount point (never inside it — the hydration walk counts children).
    const rootResponse = await fetch(`${url}/`);
    assert.equal(rootResponse.status, 200);
    assert.match(rootResponse.headers.get('content-type') || '', /text\/html/);
    const rootHtml = await rootResponse.text();
    assert.match(rootHtml, /<!--wizz:head-start-->/);
    assert.match(rootHtml, /<title data-wizz-head-id="r"[^>]*>Hello friend - wizz\.js<\/title>/);
    assert.match(rootHtml, /application\/wizz-state/);
    assert.match(rootHtml, /<\/div>\n  <script/);

    const homeResponse = await fetch(`${url}/home`);
    assert.equal(homeResponse.status, 200);
    assert.match(await homeResponse.text(), /The Home page/);

    // API handler result; the /server refusal keeps handler source and
    // private modules unreachable as static files.
    const healthResponse = await fetch(`${url}/api/health`);
    assert.equal(healthResponse.status, 200);
    assert.match(await healthResponse.text(), /^\{"ok":true,"method":"GET"\}$/);
    assert.equal((await fetch(`${url}/server/api/health.js`)).status, 404);

    // Unmatched API paths answer 404 JSON, never the SPA shell.
    const apiMiss = await fetch(`${url}/api/missing`);
    assert.equal(apiMiss.status, 404);
    assert.match(apiMiss.headers.get('content-type') || '', /application\/json/);

    // The sample ships src/Error.wizz (milestone 27), so an unknown
    // extensionless path answers 404 with the rendered error page; missing
    // assets keep their plain-text 404.
    const fallbackResponse = await fetch(`${url}/no-such-route`);
    assert.equal(fallbackResponse.status, 404);
    const fallbackHtml = await fallbackResponse.text();
    assert.match(fallbackHtml, /<h1[^>]*>Page not found<\/h1>/);
    assert.match(fallbackHtml, /<script type="application\/wizz-state" data-wizz-status="404">/);
    // public/favicon.svg is copied to the dist root and served.
    const favicon = await fetch(`${url}/favicon.svg`);
    assert.equal(favicon.status, 200);
    assert.equal(favicon.headers.get('content-type'), 'image/svg+xml');
    assert.equal((await fetch(`${url}/missing.js`)).status, 404);

    // Malformed percent-encoding is a bad request, not a crash; encoded
    // traversal resolves outside dist and finds nothing.
    assert.equal((await fetch(`${url}/%zz`)).status, 400);
    assert.equal((await fetch(`${url}/%2e%2e%2f%2e%2e%2fpackage.json`)).status, 404);
  } finally {
    child.kill();
  }
});

// Milestone 27 step 1: the author error page.
const ERROR_PAGE_SOURCE = [
  '<script>',
  'export let status = 0;',
  "export let message = '';",
  '</script>',
  '<wizz:head><title>Error {status}</title></wizz:head>',
  '<main class="error"><h1>{status}</h1><p>{message}</p></main>',
  '<wizz:style>.error h1 { color: red }</wizz:style>'
].join('\n');
const CLIENT_ONLY_ERROR_PAGE_SOURCE = '<script>\nimport Ghost from "./components/Ghost.wizz";\nexport let status = 0;\n</script><main>{status}<Ghost /></main>';

function createErrorPageProject(t, files = {}) {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(projectDirectory, 'index.html'), '<!doctype html><html><head><title>t</title></head><body><div id="app"></div><script type="module" src="/runtime/main.js"></script></body></html>');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<main><h1>Home</h1></main>');
  for (const [name, source] of Object.entries(files)) {
    writeFile(path.join(inputDirectory, name), source);
  }
  return { projectDirectory, inputDirectory, outputDirectory };
}

async function importManifest(outputDirectory) {
  const manifestPath = path.join(outputDirectory, 'runtime', 'routes.js');
  writeFile(path.join(outputDirectory, 'package.json'), '{"type":"module"}');
  return import(`${pathToFileURL(manifestPath).href}?v=${Date.now()}-${Math.random()}`);
}

test('src/Error.wizz is never a route and travels as the manifest errorModule', async (t) => {
  const { inputDirectory, outputDirectory } = createErrorPageProject(t, {
    'Error.wizz': ERROR_PAGE_SOURCE,
    'pages/error.wizz': '<main><p>The /error page</p></main>'
  });

  assert.equal(getRoutePath(inputDirectory, path.join(inputDirectory, 'Error.wizz')), null);
  assert.equal(isErrorPagePath(inputDirectory, path.join(inputDirectory, 'Error.wizz')), true);
  assert.equal(isErrorPagePath(inputDirectory, path.join(inputDirectory, 'pages', 'error.wizz')), false);
  assert.equal(isErrorPagePath(inputDirectory, path.join(inputDirectory, 'components', 'Error.wizz')), false);

  const result = buildProject(inputDirectory, outputDirectory, createLogger());
  assert.equal(result.failedCount, 0);

  const { pageModules, errorModule } = await importManifest(outputDirectory);
  assert.deepEqual(pageModules.map(({ routePath }) => routePath), ['/', '/error']);
  assert.equal(pageModules[1].filePath, 'pages/error.wizz');
  assert.deepEqual(errorModule, {
    filePath: 'Error.wizz',
    modulePath: '../Error.js',
    serverModulePath: '../Error.server.js',
    hydratableModulePath: '../Error.hydrate.js'
  });
  for (const file of ['Error.js', 'Error.server.js', 'Error.hydrate.js']) {
    assert.equal(fs.existsSync(path.join(outputDirectory, file)), true, file);
  }
});

test('a lowercase root error.wizz or a nested Error.wizz is an ordinary component', async (t) => {
  const { inputDirectory, outputDirectory } = createErrorPageProject(t, {
    'error.wizz': '<p>lower</p>',
    'components/Error.wizz': '<p>nested</p>'
  });
  buildProject(inputDirectory, outputDirectory, createLogger());
  const { errorModule } = await importManifest(outputDirectory);
  // On a case-insensitive filesystem the discovered name is still `error.wizz`.
  assert.equal(errorModule, null);
});

test('a client-only error page has null server paths in the manifest', async (t) => {
  // An import with no build of its own fails the server gate, so the page
  // ships client-only, like any route that fails it.
  const { inputDirectory, outputDirectory } = createErrorPageProject(t, {
    'Error.wizz': CLIENT_ONLY_ERROR_PAGE_SOURCE
  });
  buildProject(inputDirectory, outputDirectory, createLogger());
  const { errorModule } = await importManifest(outputDirectory);
  assert.deepEqual(errorModule, {
    filePath: 'Error.wizz',
    modulePath: '../Error.js',
    serverModulePath: null,
    hydratableModulePath: null
  });
});

test('a compact manifest still exports a parseable errorModule', async (t) => {
  const { inputDirectory, outputDirectory } = createErrorPageProject(t, { 'Error.wizz': ERROR_PAGE_SOURCE });
  buildProject(inputDirectory, outputDirectory, createLogger(), { compact: true });
  const { errorModule } = await importManifest(outputDirectory);
  assert.equal(errorModule.serverModulePath, '../Error.server.js');
});

test('the node adapter host answers unknown pages with a 404 error page and failures with a 500 one', async (t) => {
  const { projectDirectory, inputDirectory, outputDirectory } = createErrorPageProject(t, {
    'Error.wizz': ERROR_PAGE_SOURCE,
    'pages/client.wizz': '<script>\nimport Ghost from "../components/Ghost.wizz";\n</script><main><Ghost /></main>',
    'server/api/health.js': 'export default function () { return { ok: true }; }\n'
  });
  buildProject(inputDirectory, outputDirectory, { log() {}, error() {} }, { adapter: 'node', compact: true });

  // Test-only failure injection: a preload makes fs.existsSync throw for one
  // request path, which escapes handleRequest to the top-level catch. The
  // detail quotes a fake secret that must never reach the client.
  const preloadPath = path.join(projectDirectory, 'force-failure.mjs');
  writeFile(preloadPath, [
    "import fs from 'node:fs';",
    'const original = fs.existsSync;',
    "fs.existsSync = (candidate) => { if (String(candidate).includes('force-failure')) throw new Error('forced failure SECRET=/etc/shadow'); return original(candidate); };"
  ].join('\n'));

  const host = await startAdapterHost(t, outputDirectory, {}, ['--import', pathToFileURL(preloadPath).href]);
  const url = `http://127.0.0.1:${host.port}`;
  try {
    const missing = await fetch(`${url}/no-such-page`);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('content-type') || '', /text\/html/);
    const missingHtml = await missing.text();
    assert.match(missingHtml, /<div id="app"><main class="error"[^>]*><h1[^>]*>404<\/h1><p[^>]*>Page not found<\/p>/);
    assert.match(missingHtml, /<script type="application\/wizz-state" data-wizz-status="404">/);
    assert.match(missingHtml, /<!--wizz:head-start--><title[^>]*>Error 404<\/title>/);

    const failure = await fetch(`${url}/force-failure`);
    assert.equal(failure.status, 500);
    const failureHtml = await failure.text();
    assert.match(failureHtml, />500<\/h1><p[^>]*>Something went wrong<\/p>/);
    assert.match(failureHtml, /<script type="application\/wizz-state" data-wizz-status="500">/);
    assert.equal(failureHtml.includes('SECRET'), false);
    assert.equal(failureHtml.includes('shadow'), false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(host.stderr(), /forced failure SECRET/);

    // Unchanged surfaces: routes, client-only routes, API misses, assets.
    assert.equal((await fetch(`${url}/`)).status, 200);
    const clientOnly = await fetch(`${url}/client`);
    assert.equal(clientOnly.status, 200);
    assert.equal((await clientOnly.text()).includes('application/wizz-state'), false);
    const apiMiss = await fetch(`${url}/api/missing`);
    assert.equal(apiMiss.status, 404);
    assert.match(apiMiss.headers.get('content-type') || '', /application\/json/);
    const assetMiss = await fetch(`${url}/missing.png`);
    assert.equal(assetMiss.status, 404);
    assert.equal(await assetMiss.text(), 'Not found');
  } finally {
    host.child.kill();
  }
});

test('the node adapter host falls back when the error page itself throws, never retrying it', async (t) => {
  const { projectDirectory, inputDirectory, outputDirectory } = createErrorPageProject(t, { 'Error.wizz': ERROR_PAGE_SOURCE });
  buildProject(inputDirectory, outputDirectory, { log() {}, error() {} }, { adapter: 'node' });
  // Replace the built server module with one that throws on every render.
  fs.writeFileSync(path.join(outputDirectory, 'Error.server.js'), "export function renderComponent() { throw new Error('error page broke'); }\nexport function serializeInitialState() { return ''; }\n");
  const preloadPath = path.join(projectDirectory, 'force-failure.mjs');
  writeFile(preloadPath, "import fs from 'node:fs';\nconst o = fs.existsSync;\nfs.existsSync = (c) => { if (String(c).includes('force-failure')) throw new Error('outer failure'); return o(c); };\n");

  const host = await startAdapterHost(t, outputDirectory, {}, ['--import', pathToFileURL(preloadPath).href]);
  const url = `http://127.0.0.1:${host.port}`;
  try {
    // 404: the status stays truthful and the shell lets the router mount the page.
    const missing = await fetch(`${url}/no-such-page`);
    assert.equal(missing.status, 404);
    const missingHtml = await missing.text();
    assert.match(missingHtml, /<div id="app"><\/div>/);
    assert.equal(missingHtml.includes('application/wizz-state'), false);

    // 500: today's plain text, with both failures logged.
    const failure = await fetch(`${url}/force-failure`);
    assert.equal(failure.status, 500);
    assert.equal(await failure.text(), 'Internal server error');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(host.stderr(), /outer failure/);
    assert.match(host.stderr(), /Error page failed to render \(500\): error page broke/);
    assert.match(host.stderr(), /Error page failed to render \(404\): error page broke/);
  } finally {
    host.child.kill();
  }
});

test('without Error.wizz the node adapter host keeps the 200 shell for unknown pages and plain-text 500s', async (t) => {
  const { projectDirectory, inputDirectory, outputDirectory } = createErrorPageProject(t);
  buildProject(inputDirectory, outputDirectory, { log() {}, error() {} }, { adapter: 'node' });
  const shell = fs.readFileSync(path.join(outputDirectory, 'index.html'), 'utf8');
  const preloadPath = path.join(projectDirectory, 'force-failure.mjs');
  writeFile(preloadPath, "import fs from 'node:fs';\nconst o = fs.existsSync;\nfs.existsSync = (c) => { if (String(c).includes('force-failure')) throw new Error('outer failure'); return o(c); };\n");

  const host = await startAdapterHost(t, outputDirectory, {}, ['--import', pathToFileURL(preloadPath).href]);
  const url = `http://127.0.0.1:${host.port}`;
  try {
    const missing = await fetch(`${url}/no-such-page`);
    assert.equal(missing.status, 200);
    assert.equal(await missing.text(), shell);
    const failure = await fetch(`${url}/force-failure`);
    assert.equal(failure.status, 500);
    assert.equal(await failure.text(), 'Internal server error');
  } finally {
    host.child.kill();
  }
});

test('the node adapter host serves static files with their content type', async (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  initProject(projectDirectory);
  const distDirectory = path.join(projectDirectory, 'dist');
  buildProject(path.join(projectDirectory, 'src'), distDirectory, { log() {}, error() {} }, { adapter: 'node' });

  const sitemap = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/</loc></url></urlset>\n';
  fs.writeFileSync(path.join(distDirectory, 'sitemap.xml'), sitemap);
  fs.mkdirSync(path.join(distDirectory, 'feeds'));
  fs.writeFileSync(path.join(distDirectory, 'feeds', 'atom.xml'), '<feed/>');
  fs.writeFileSync(path.join(distDirectory, 'robots.txt'), 'User-agent: *\n');
  fs.writeFileSync(path.join(distDirectory, 'data.bin'), 'raw');

  const { child, port } = await startAdapterHost(t, distDirectory);
  const url = `http://127.0.0.1:${port}`;
  try {
    const sitemapResponse = await fetch(`${url}/sitemap.xml`);
    assert.equal(sitemapResponse.status, 200);
    assert.equal(sitemapResponse.headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal(await sitemapResponse.text(), sitemap);
    assert.equal((await fetch(`${url}/feeds/atom.xml`)).headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal((await fetch(`${url}/robots.txt`)).headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal((await fetch(`${url}/data.bin`)).headers.get('content-type'), 'application/octet-stream');
    // A missing .xml file is a 404, never the document shell.
    assert.equal((await fetch(`${url}/missing.xml`)).status, 404);
  } finally {
    child.kill();
  }
});

test('the node adapter host fails fast with guidance instead of a stack trace', async (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  initProject(projectDirectory);
  buildProject(
    path.join(projectDirectory, 'src'),
    path.join(projectDirectory, 'dist'),
    { log() {}, error() {} },
    { adapter: 'node' }
  );
  const distDirectory = path.join(projectDirectory, 'dist');

  // Missing manifests: a dist without runtime/ cannot serve anything.
  fs.rmSync(path.join(distDirectory, 'runtime'), { recursive: true, force: true });
  const missingManifests = await runAdapterHostToExit(distDirectory);
  assert.equal(missingManifests.code, 1);
  assert.match(missingManifests.stderr, /needs a Wizz build/);
  assert.equal(missingManifests.stderr.includes('at '), false, 'no stack trace');

  // Restore the runtime, remove the shell: the assembly target is gone.
  buildProject(
    path.join(projectDirectory, 'src'),
    path.join(projectDirectory, 'dist'),
    { log() {}, error() {} },
    { adapter: 'node' }
  );
  fs.rmSync(path.join(distDirectory, 'index.html'));
  const missingShell = await runAdapterHostToExit(distDirectory);
  assert.equal(missingShell.code, 1);
  assert.match(missingShell.stderr, /dist\/index\.html is missing/);

  // Restore a complete dist, then an invalid PORT: refuse to bind something
  // unintended rather than silently falling back to the default port.
  buildProject(
    path.join(projectDirectory, 'src'),
    distDirectory,
    { log() {}, error() {} },
    { adapter: 'node' }
  );
  const invalidPort = await runAdapterHostToExit(distDirectory, { PORT: 'abc' });
  assert.equal(invalidPort.code, 1);
  assert.match(invalidPort.stderr, /Invalid PORT/);
});

// The audit-pinned traversal corpus against the generated host: the lexical
// resolve+relative guard holds for encoded dots, backslashes, drive letters,
// double slashes, and NUL bytes, and a symlink planted inside dist pointing
// outside cannot leak a byte through the (lexically blind) prefix check —
// the realpath re-check answers for it. Every vector must end 400/404 with
// the host still serving, and a legitimate intra-dist symlink must keep
// serving.
test('the node adapter host blocks traversal vectors and dist symlinks', async (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  initProject(projectDirectory);

  // A secret the guard must never leak, deliberately extension-bearing so a
  // blocked path answers the deterministic 404, not the shell fallback. It
  // sits OUTSIDE dist, in the project root.
  const secretPath = path.join(projectDirectory, 'secret.txt');
  fs.writeFileSync(secretPath, 'ADAPTER-TOPSECRET', 'utf8');
  const distDirectory = path.join(projectDirectory, 'dist');

  buildProject(
    path.join(projectDirectory, 'src'),
    distDirectory,
    { log() {}, error() {} },
    { adapter: 'node' }
  );

  // Symlink residual: the prefix check is lexical, so a link inside dist
  // pointing at the secret (file) and at the project root (directory) must
  // be caught by the realpath re-check instead. A legitimate intra-dist
  // symlink must keep serving: the re-check only rejects links whose target
  // leaves dist. Skipped where symlinks are unavailable (Windows without
  // privileges).
  let symlinksAvailable = true;
  try {
    fs.symlinkSync(secretPath, path.join(distDirectory, 'leaked.txt'));
    fs.symlinkSync(projectDirectory, path.join(distDirectory, 'leaked-dir'));
    fs.symlinkSync(path.join(distDirectory, 'index.html'), path.join(distDirectory, 'alias.html'));
  } catch {
    symlinksAvailable = false;
  }

  const { child, port } = await startAdapterHost(t, distDirectory);
  const url = `http://127.0.0.1:${port}`;

  try {
    // Encoded dots and slashes: resolve+relative places the target outside
    // dist, and the extension answers 404 (never the shell fallback). The
    // slashes are encoded too — with real separators the URL parser itself
    // consumes the %2e%2e segments (landing on a legitimate in-dist path)
    // before the host ever decodes.
    assert.equal((await fetch(`${url}/%2e%2e%2f%2e%2e%2fpackage.json`)).status, 404);
    assert.equal((await fetch(`${url}/..%2f..%2fsecret.txt`)).status, 404);
    assert.equal((await fetch(`${url}/%2e%2e%2f%2e%2e%2fsecret.txt`)).status, 404);

    // Backslashes: a literal filename on POSIX, a caught '..\' prefix on
    // Windows — either way nothing is served.
    assert.equal((await fetch(`${url}/..%5c..%5csecret.txt`)).status, 404);
    assert.equal((await fetch(`${url}/%2e%2e%5c%2e%2e%5csecret.txt`)).status, 404);

    // Drive-letter/absolute forms: '.'+requestPath stays relative on POSIX,
    // and the isAbsolute/..-prefix checks catch a resolved absolute on
    // Windows.
    assert.equal((await fetch(`${url}/C:%5cwindows%5cwin.ini`)).status, 404);
    assert.equal((await fetch(`${url}/%2f%2e%2e%2f%2e%2e%2fsecret.txt`)).status, 404);

    // Leading double slash: parsed as a path, never as a protocol-relative
    // authority, so resolve('.//..') climbs out lexically and the guard
    // blocks it; sibling-prefix forms resolve under dist and find nothing.
    assert.equal((await fetch(`${url}//%2e%2e%2f%2e%2e%2fsecret.txt`)).status, 404);
    assert.equal((await fetch(`${url}//etc/passwd.txt`)).status, 404);

    // NUL bytes: rejected deterministically as a malformed request. (The URL
    // parser itself consumes standalone %2e%2e segments before the host
    // decodes, so a combined vector keeps the traversal inside one segment.)
    assert.equal((await fetch(`${url}/foo%00bar.txt`)).status, 400);
    assert.equal((await fetch(`${url}/a%00b/%2e%2e%2fsecret.txt`)).status, 400);

    // The symlink residual: the lexical guard alone would stream the secret
    // through the dist-internal link.
    if (symlinksAvailable) {
      assert.equal((await fetch(`${url}/leaked.txt`)).status, 404);
      assert.equal((await fetch(`${url}/leaked-dir/package.json`)).status, 404);

      // Legit intra-dist links still serve.
      const alias = await fetch(`${url}/alias.html`);
      assert.equal(alias.status, 200);
      assert.match(await alias.text(), /<div id="app"><\/div>/);
    }

    // Nothing leaked, and the host still serves normally after the corpus.
    const shell = await fetch(`${url}/`);
    assert.equal(shell.status, 200);
    assert.equal((await shell.text()).includes('ADAPTER-TOPSECRET'), false);
  } finally {
    child.kill();
  }
});

// Issue #75: single-file shell layout shared by the style-delivery tests below.
function createStyledProject(t, shell, appSource = '<main><h1>Hi</h1></main><wizz:style>h1 { color: red }</wizz:style>') {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), appSource);
  if (shell !== null) writeFile(path.join(inputDirectory, 'index.html'), shell);
  return { inputDirectory, outputDirectory };
}

const SHELL_WITH_HEAD = '<!DOCTYPE html>\n<html><head><title>T</title></head><body><div id="app"></div></body></html>';

function readBuilt(outputDirectory, name) {
  return fs.readFileSync(path.join(outputDirectory, name), 'utf8');
}

test('a shell-linked build delivers scoped CSS once: no client, hydratable, or server copy', (t) => {
  const { inputDirectory, outputDirectory } = createStyledProject(t, SHELL_WITH_HEAD);

  buildProject(inputDirectory, outputDirectory, createLogger());

  assert.match(readBuilt(outputDirectory, 'wizz.css'), /color: red/);
  for (const moduleName of ['App.js', 'App.hydrate.js', 'App.server.js']) {
    const source = readBuilt(outputDirectory, moduleName);
    assert.equal(source.includes('color: red'), false, `${moduleName} must not carry the CSS`);
    assert.equal(source.includes('__wizzCreateStyle'), false, `${moduleName} must not inject a style`);
    assert.match(source, /data-wizz-s/, `${moduleName} keeps the scope attribute the stylesheet selects on`);
  }
});

test('the extracted scope selector matches the markup scope of the CSS-free modules', async (t) => {
  const { inputDirectory, outputDirectory } = createStyledProject(t, SHELL_WITH_HEAD);

  buildProject(inputDirectory, outputDirectory, createLogger());

  const serverModule = await import(pathToFileURL(path.join(outputDirectory, 'App.server.js')).href);
  const { html, head } = serverModule.renderComponent();
  const scope = html.match(/data-wizz-s="([^"]+)"/)[1];
  assert.ok(readBuilt(outputDirectory, 'wizz.css').includes(`h1[data-wizz-s="${scope}"]`));
  assert.equal((head || '').includes('<style'), false);
});

test('modules keep injecting styles when nothing links the stylesheet', (t) => {
  const shells = {
    'no shell': null,
    'no </head>': '<html><body><div id="app"></div></body></html>',
    'only a commented </head>': '<html><!-- </head> --><body><div id="app"></div></body></html>'
  };
  for (const [label, shell] of Object.entries(shells)) {
    const { inputDirectory, outputDirectory } = createStyledProject(t, shell);
    buildProject(inputDirectory, outputDirectory, createLogger());
    for (const moduleName of ['App.js', 'App.hydrate.js', 'App.server.js']) {
      assert.ok(readBuilt(outputDirectory, moduleName).includes('color: red'), `${label}: ${moduleName}`);
    }
    if (shell !== null) {
      assert.equal(readBuilt(outputDirectory, 'index.html').includes('wizz.css'), false, label);
    }
  }
});

test('the inlineStyles build option keeps runtime delivery beside a linkable shell', (t) => {
  const { inputDirectory, outputDirectory } = createStyledProject(t, SHELL_WITH_HEAD);

  buildProject(inputDirectory, outputDirectory, createLogger(), { inlineStyles: true });

  for (const moduleName of ['App.js', 'App.hydrate.js', 'App.server.js']) {
    assert.ok(readBuilt(outputDirectory, moduleName).includes('color: red'), moduleName);
  }
});

test('json mode compiles CSS-free modules exactly like prose mode', (t) => {
  const { inputDirectory, outputDirectory } = createStyledProject(t, SHELL_WITH_HEAD);

  const result = buildProject(inputDirectory, outputDirectory, createLogger(), { json: true });

  assert.equal(result.ok, true);
  assert.equal(readBuilt(outputDirectory, 'App.js').includes('color: red'), false);
});

test('an unstyled project ships no stylesheet and identical modules either way', (t) => {
  const appSource = '<main><p>App</p></main>';
  const linked = createStyledProject(t, SHELL_WITH_HEAD, appSource);
  const inline = createStyledProject(t, SHELL_WITH_HEAD, appSource);

  buildProject(linked.inputDirectory, linked.outputDirectory, createLogger());
  buildProject(inline.inputDirectory, inline.outputDirectory, createLogger(), { inlineStyles: true });

  assert.equal(fs.existsSync(path.join(linked.outputDirectory, 'wizz.css')), false);
  assert.equal(readBuilt(linked.outputDirectory, 'App.js').split('\n//# sourceMappingURL')[0], readBuilt(inline.outputDirectory, 'App.js').split('\n//# sourceMappingURL')[0]);
});

test('a shell linking the pre-rename /app.css is rewritten to the extracted stylesheet', (t) => {
  const shell = '<html><head><link rel="stylesheet" href="./App.css"><link href=\'/app.css\' rel="stylesheet"></head><body><div id="app"></div></body></html>';
  const { inputDirectory, outputDirectory } = createStyledProject(t, shell);

  const logger = createLogger();
  buildProject(inputDirectory, outputDirectory, logger);

  const built = readBuilt(outputDirectory, 'index.html');
  assert.equal(built.includes('/app.css'), false);
  assert.equal(built.split('/wizz.css').length - 1, 1);
  assert.ok(built.includes('href="./App.css"'), 'the author stylesheet link is untouched');
  assert.match(logger.messages.join('\n'), /links \/app\.css/);
  assert.equal(readBuilt(outputDirectory, 'App.js').includes('color: red'), false);
});

test('an author link to /App.css is not mistaken for the extracted stylesheet', (t) => {
  const shell = '<html><head><link rel="stylesheet" href="/App.css"></head><body><div id="app"></div></body></html>';
  const { inputDirectory, outputDirectory } = createStyledProject(t, shell);

  buildProject(inputDirectory, outputDirectory, createLogger());

  const built = readBuilt(outputDirectory, 'index.html');
  assert.ok(built.includes('href="/App.css"'));
  assert.ok(built.includes('href="/wizz.css"'));
});

test('links that deliver no rules do not count as linking the stylesheet', (t) => {
  const shells = [
    '<html><head><!-- <link rel="stylesheet" href="/wizz.css"> --></head><body></body></html>',
    '<html><head><link rel="preload" as="style" href="/wizz.css"></head><body></body></html>',
    '<html><head></head><body><a href="/wizz.css">styles</a></body></html>'
  ];
  for (const shell of shells) {
    const { inputDirectory, outputDirectory } = createStyledProject(t, shell);
    buildProject(inputDirectory, outputDirectory, createLogger());
    assert.equal(
      (readBuilt(outputDirectory, 'index.html').match(/<link rel="stylesheet" href="\/wizz\.css">/g) || []).length,
      shell.includes('<!--') ? 2 : 1,
      shell
    );
  }
});

test('the link lands before the real </head>, not one inside a comment', (t) => {
  const shell = '<html><!-- </head> --><head><title>$& $1</title></head><body><div id="app"></div></body></html>';
  const { inputDirectory, outputDirectory } = createStyledProject(t, shell);

  buildProject(inputDirectory, outputDirectory, createLogger());

  const built = readBuilt(outputDirectory, 'index.html');
  assert.ok(built.startsWith('<html><!-- </head> --><head><title>$& $1</title>'));
  assert.ok(built.indexOf('href="/wizz.css"') > built.indexOf('</title>'));
  assert.ok(built.indexOf('href="/wizz.css"') < built.lastIndexOf('</head>'));
});

test('@import statements hoist above every component in the extracted stylesheet', (t) => {
  const { inputDirectory, outputDirectory } = createStyledProject(t, SHELL_WITH_HEAD);
  writeFile(path.join(inputDirectory, 'components', 'A.wizz'), '<div></div><wizz:style>div { color: red }</wizz:style>');
  writeFile(path.join(inputDirectory, 'components', 'B.wizz'), '<div></div><wizz:style>@import url("https://fonts.test/a.css");\ndiv { color: blue }</wizz:style>');
  writeFile(path.join(inputDirectory, 'components', 'C.wizz'), '<div></div><wizz:style>@import url("https://fonts.test/a.css");\n@IMPORT "b.css" screen;</wizz:style>');

  buildProject(inputDirectory, outputDirectory, createLogger());

  const stylesheet = readBuilt(outputDirectory, 'wizz.css');
  assert.ok(stylesheet.startsWith('@import url("https://fonts.test/a.css");\n@IMPORT "b.css" screen;\n\n'));
  assert.equal(stylesheet.split('@import').length - 1, 1, 'duplicates collapse');
});

test('rebuilding is idempotent and a stale shell from the same output is overwritten', (t) => {
  const { inputDirectory, outputDirectory } = createStyledProject(t, SHELL_WITH_HEAD);

  buildProject(inputDirectory, outputDirectory, createLogger());
  const first = { css: readBuilt(outputDirectory, 'wizz.css'), shell: readBuilt(outputDirectory, 'index.html') };
  buildProject(inputDirectory, outputDirectory, createLogger());

  assert.equal(readBuilt(outputDirectory, 'wizz.css'), first.css);
  assert.equal(readBuilt(outputDirectory, 'index.html'), first.shell);
});

test('shellLinksExtractedStyles agrees with the shell copy for a missing input shell', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  fs.mkdirSync(inputDirectory);

  assert.equal(shellLinksExtractedStyles(inputDirectory), false);
  writeFile(path.join(projectDirectory, 'index.html'), SHELL_WITH_HEAD);
  assert.equal(shellLinksExtractedStyles(inputDirectory), true);
});

// --- Untracked-assignment warnings (issue #73) ---

const UNTRACKED_SOURCE = '<script>\nlet count = 0;\nfunction bump() { g(count += 1); }\nfunction g() {}\n</script><main on:click={bump}>{count}</main>';

test('human builds print untracked-assignment warnings and still succeed', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), UNTRACKED_SOURCE);

  const warned = [];
  const logger = { ...createLogger(), warn: (line) => warned.push(line) };
  const result = buildProject(inputDirectory, outputDirectory, logger);
  assert.deepEqual(result, { compiledCount: 1, failedCount: 0 });
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^Warning WIZZ-G026: 'count' is assigned where the update scheduler does not see it, so the DOM will not update at .*App\.wizz:3:21\./);
  assert.equal(fs.existsSync(path.join(outputDirectory, 'App.js')), true);

  // A logger without warn() receives the line through log().
  const logged = [];
  buildProject(inputDirectory, outputDirectory, { log: (line) => logged.push(line), error: () => {} });
  assert.ok(logged.some((line) => line.startsWith('Warning WIZZ-G026: ')));
});

test('the JSON build envelope carries warnings beside errors without failing ok', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), UNTRACKED_SOURCE);

  const result = buildProject(inputDirectory, outputDirectory, createLogger(), { json: true });
  assert.equal(result.ok, true);
  assert.equal(result.diagnostics.length, 1);
  const [warning] = result.diagnostics;
  assert.deepEqual({ ...warning, message: undefined }, {
    code: 'WIZZ-G026', severity: 'warning', message: undefined, file: 'App.wizz', line: 3, column: 21
  });
  assert.match(warning.message, / at App\.wizz:3:21\. /);
});

test('builds report in-place array changes as WIZZ-G027 in human and JSON output (milestone 26)', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const inputDirectory = path.join(projectDirectory, 'src');
  const outputDirectory = path.join(projectDirectory, 'dist');
  writeFile(path.join(inputDirectory, 'App.wizz'), '<script>\nlet items = [];\nfunction add() { items.push(1); }\n</script><ul on:click={add}>{#each items as item}<li>{item}</li>{/each}</ul>');

  const warned = [];
  const logger = { ...createLogger(), warn: (line) => warned.push(line) };
  assert.deepEqual(buildProject(inputDirectory, outputDirectory, logger), { compiledCount: 1, failedCount: 0 });
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^Warning WIZZ-G027: 'items' is changed in place by \.push\(\) and never reassigned afterwards, so the DOM will not update at .*App\.wizz:3:18\./);

  const result = buildProject(inputDirectory, outputDirectory, createLogger(), { json: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics.map(({ code, severity, file, line, column }) => [code, severity, file, line, column]), [['WIZZ-G027', 'warning', 'App.wizz', 3, 18]]);
});

// ---------------------------------------------------------------------------
// Milestone 23: `--compact` production builds. Equivalence of the compacted
// output is proven in test/compactBuild.test.js; these pin the flag, the
// envelope, source-map suppression, and located failures.
// ---------------------------------------------------------------------------

function runMainCapturingStdout(argv) {
  const printed = [];
  const originalLog = console.log;
  console.log = (message) => printed.push(message);
  let exitCode;
  try {
    exitCode = main(argv);
  } finally {
    console.log = originalLog;
  }
  return { exitCode, printed };
}

test('parseBuildArguments accepts --compact once, in any position, beside the other flags', () => {
  assert.equal(parseBuildArguments(['src', 'dist']).compact, false);
  assert.equal(parseBuildArguments(['--compact', 'src', 'dist']).compact, true);
  assert.equal(parseBuildArguments(['src', '--compact', 'dist']).compact, true);
  assert.deepEqual(parseBuildArguments(['src', 'dist', '--json', '--adapter', 'node', '--compact']), {
    inputDirectory: 'src',
    outputDirectory: 'dist',
    json: true,
    adapter: 'node',
    compact: true
  });
  assert.throws(() => parseBuildArguments(['src', 'dist', '--compact', '--compact']), /at most one --compact flag/);
  // A lookalike is a directory argument, so the count fails.
  assert.throws(() => parseBuildArguments(['src', 'dist', '--compact=1']), /Usage/);
  assert.throws(() => parseBuildArguments(['--compact']), /Usage/);
  assert.throws(() => parseBuildArguments([]), /\[--compact\]/);
});

test('a compact build writes no source maps and no sourceMappingURL comments', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<script>\n  // counts clicks\n  let count = 0;\n</script>\n<main>\n  <p>{count}</p>\n</main>');

  const result = buildProject(path.join(projectDirectory, 'src'), path.join(projectDirectory, 'dist'), createLogger(), { compact: true });
  assert.deepEqual(result, { compiledCount: 1, failedCount: 0 });

  const dist = path.join(projectDirectory, 'dist');
  for (const name of ['App.js', 'App.server.js', 'App.hydrate.js']) {
    const source = fs.readFileSync(path.join(dist, name), 'utf8');
    assert.doesNotMatch(source, /sourceMappingURL/, name);
    assert.doesNotMatch(source, /counts clicks/, `${name} kept a comment`);
    assert.equal(fs.existsSync(path.join(dist, `${name}.map`)), false, `${name}.map`);
  }
});

test('a normal build after a compact one restores readable output and its maps', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<script>let count = 0;</script><main><p>{count}</p></main>');
  const src = path.join(projectDirectory, 'src');
  const dist = path.join(projectDirectory, 'dist');

  buildProject(src, dist, createLogger(), { compact: true });
  buildProject(src, dist, createLogger());
  assert.match(fs.readFileSync(path.join(dist, 'App.js'), 'utf8'), /\/\/# sourceMappingURL=App\.js\.map$/);
  assert.equal(fs.existsSync(path.join(dist, 'App.js.map')), true);
});

test('the JSON envelope carries compact: true only for compact builds', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<main><p>Ready</p></main>');
  const src = path.join(projectDirectory, 'src');

  const compact = runMainCapturingStdout([src, path.join(projectDirectory, 'dist'), '--json', '--compact']);
  assert.equal(compact.exitCode, 0);
  assert.equal(compact.printed.length, 1);
  const envelope = JSON.parse(compact.printed[0]);
  assert.deepEqual(Object.keys(envelope), ['format', 'ok', 'diagnostics', 'files', 'compact']);
  assert.equal(envelope.compact, true);

  const both = runMainCapturingStdout([src, path.join(projectDirectory, 'dist2'), '--compact', '--adapter', 'node', '--json']);
  const bothEnvelope = JSON.parse(both.printed[0]);
  assert.deepEqual(Object.keys(bothEnvelope), ['format', 'ok', 'diagnostics', 'files', 'adapter', 'compact']);
  // The adapter host is compacted too.
  const host = fs.readFileSync(path.join(projectDirectory, 'dist2', NODE_ADAPTER_HOST_FILENAME), 'utf8');
  assert.ok(host.length < NODE_ADAPTER_HOST_SOURCE.length);
  assert.doesNotMatch(host, /^\s*\/\//m);

  const readable = runMainCapturingStdout([src, path.join(projectDirectory, 'dist3'), '--json']);
  assert.equal('compact' in JSON.parse(readable.printed[0]), false);
});

test('a malformed <script> fails the compact build with its position in the .wizz file', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<main><p>Fine</p></main>');
  writeFile(path.join(projectDirectory, 'src', 'Broken.wizz'), '<script>\nlet a = 1;\nlet s = "open;\n</script>\n<p>{a}</p>\n');
  const src = path.join(projectDirectory, 'src');
  const dist = path.join(projectDirectory, 'dist');

  const result = buildProject(src, dist, createLogger(), { json: true, compact: true });
  assert.equal(result.ok, false);
  assert.equal(result.failedCount, 1);
  assert.deepEqual(result.diagnostics, [{
    code: null,
    severity: 'error',
    message: 'Unterminated string literal in the <script> block (line 3, column 9)',
    file: 'Broken.wizz',
    line: 3,
    column: 9
  }]);
  // Nothing corrupted is emitted for the broken file; the good one builds.
  assert.equal(fs.existsSync(path.join(dist, 'Broken.js')), false);
  assert.equal(fs.existsSync(path.join(dist, 'App.js')), true);

  // Human mode reports the same location.
  const logger = createLogger();
  const humanResult = buildProject(src, path.join(projectDirectory, 'dist-human'), logger, { compact: true });
  assert.equal(humanResult.failedCount, 1);
  assert.match(logger.errors.join('\n'), /Broken\.wizz: Unterminated string literal in the <script> block \(line 3, column 9\)/);
});

test('a malformed <wizz:style> fails the compact build with its position in the .wizz file', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<p>x</p>\n<wizz:style>\np { color: red }\n  /* open\n</wizz:style>\n');

  const result = buildProject(path.join(projectDirectory, 'src'), path.join(projectDirectory, 'dist'), createLogger(), { json: true, compact: true });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].file, 'App.wizz');
  assert.equal(result.diagnostics[0].line, 4);
  assert.equal(result.diagnostics[0].column, 3);
  assert.match(result.diagnostics[0].message, /^Unterminated comment in the <wizz:style> block/);
  assert.equal(fs.existsSync(path.join(projectDirectory, 'dist', 'wizz.css')), false);
});

test('a malformed shell or App.css fails the compact build with its path and position', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<main><p>Ready</p></main>');
  const src = path.join(projectDirectory, 'src');
  const shellPath = path.join(projectDirectory, 'index.html');
  const sheetPath = path.join(projectDirectory, 'App.css');

  writeFile(shellPath, '<!DOCTYPE html>\n<html><head></head>\n<body><div id="app"></div>\n<!-- never closed\n</body></html>');
  const shellResult = buildProject(src, path.join(projectDirectory, 'dist'), createLogger(), { json: true, compact: true });
  assert.equal(shellResult.ok, false);
  assert.equal(shellResult.diagnostics[0].file, '../index.html');
  assert.equal(shellResult.diagnostics[0].line, 4);
  assert.equal(shellResult.diagnostics[0].column, 1);
  assert.match(shellResult.diagnostics[0].message, /Unterminated comment/);
  // The non-compact build tolerates the same shell, as it always has.
  assert.equal(buildProject(src, path.join(projectDirectory, 'dist-readable'), createLogger()).failedCount, 0);

  writeFile(shellPath, '<!DOCTYPE html>\n<html><head></head><body><div id="app"></div></body></html>');
  writeFile(sheetPath, 'body {\n  content: "open\n}');
  assert.throws(
    () => buildProject(src, path.join(projectDirectory, 'dist-css'), createLogger(), { compact: true }),
    (error) => {
      assert.match(error.message, /App\.css:2:12: Unterminated string/);
      assert.equal(error.line, 2);
      assert.equal(error.column, 12);
      return true;
    }
  );
  // Neither file of the pair is written when one fails.
  assert.equal(fs.existsSync(path.join(projectDirectory, 'dist-css', 'index.html')), false);
  assert.equal(fs.existsSync(path.join(projectDirectory, 'dist-css', 'App.css')), false);
});

test('compact extracted styles keep @import rules first and drop the per-file headers', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'index.html'), '<!DOCTYPE html>\n<html><head>\n</head><body><div id="app"></div></body></html>');
  writeFile(path.join(projectDirectory, 'src', 'A.wizz'), '<p>a</p><wizz:style>p { color: red; }</wizz:style>');
  writeFile(path.join(projectDirectory, 'src', 'B.wizz'), '<p>b</p><wizz:style>@import url("https://fonts.test/b.css");\np  span { margin: 0 auto; }</wizz:style>');

  buildProject(path.join(projectDirectory, 'src'), path.join(projectDirectory, 'dist'), createLogger(), { compact: true });
  const sheet = fs.readFileSync(path.join(projectDirectory, 'dist', 'wizz.css'), 'utf8');
  assert.ok(sheet.startsWith('@import url("https://fonts.test/b.css");'), sheet);
  assert.doesNotMatch(sheet, /\/\*/);
  assert.doesNotMatch(sheet, /\n/);
  // The descendant combinator survives (scoping marks the terminal compound).
  assert.match(sheet, /p span\[data-wizz-s="[^"]+"\]\{margin:0 auto\}/);
  // The compact shell still links the extracted sheet.
  assert.match(fs.readFileSync(path.join(projectDirectory, 'dist', 'index.html'), 'utf8'), /<link rel="stylesheet" href="\/wizz\.css">/);
});

test('the runtime copy and both manifests are compacted', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<main><p>Ready</p></main>');
  const dist = path.join(projectDirectory, 'dist');

  buildProject(path.join(projectDirectory, 'src'), dist, createLogger(), { compact: true });
  const router = fs.readFileSync(path.join(dist, 'runtime', 'router.js'), 'utf8');
  assert.ok(router.length < fs.readFileSync(path.join(__dirname, 'src', 'runtime', 'router.js'), 'utf8').length);
  for (const manifest of ['routes.js', 'apiRoutes.js']) {
    const source = fs.readFileSync(path.join(dist, 'runtime', manifest), 'utf8');
    assert.doesNotMatch(source, /Generated by Wizz|\n {2}/, manifest);
  }
  assert.match(fs.readFileSync(path.join(dist, 'runtime', 'routes.js'), 'utf8'), /^export const pageModules=\[\{"filePath":"App\.wizz"/);
});

test('authored blocks are located from the parse, not by re-scanning the raw text', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const src = path.join(projectDirectory, 'src');
  // An attribute value that merely contains "<script>" text is not a block.
  writeFile(path.join(src, 'App.wizz'), '<div data-x="<script>\'unclosed</script>"><p>hi</p></div>\n');
  // ...and must not hide the real block that follows it.
  writeFile(path.join(src, 'B.wizz'), '<div data-x="<script></script>"><p>hi</p></div>\n<script>\nconst s = "unclosed\n</script>\n');

  const result = buildProject(src, path.join(projectDirectory, 'dist'), createLogger(), { json: true, compact: true });
  assert.equal(result.failedCount, 1);
  assert.deepEqual(result.diagnostics, [{
    code: null,
    severity: 'error',
    message: 'Unterminated string literal in the <script> block (line 3, column 11)',
    file: 'B.wizz',
    line: 3,
    column: 11
  }]);
  assert.equal(fs.existsSync(path.join(projectDirectory, 'dist', 'App.js')), true);
});

test('a compaction failure in generated code carries no .wizz line or column', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<button on:click={() => "unclosed}>x</button>\n');

  const result = buildProject(path.join(projectDirectory, 'src'), path.join(projectDirectory, 'dist'), createLogger(), { json: true, compact: true });
  assert.equal(result.ok, false);
  const [record] = result.diagnostics;
  assert.equal(record.file, 'App.wizz');
  assert.equal(record.line, null);
  assert.equal(record.column, null);
  assert.match(record.message, /^Compaction failed for generated module App\.js: Unterminated string literal \(generated line \d+, column \d+\)$/);
  assert.equal(fs.existsSync(path.join(projectDirectory, 'dist', 'App.js')), false);
});

test('a malformed shell is located on its own lines even when the stylesheet link is injected', (t) => {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  const src = path.join(projectDirectory, 'src');
  writeFile(path.join(src, 'App.wizz'), '<p>x</p><wizz:style>p { color: red }</wizz:style>');
  // The legacy /app.css link is rewritten and a link is injected before
  // </head>; neither may shift the reported position.
  writeFile(path.join(projectDirectory, 'index.html'), '<html><head><link rel="stylesheet" href="/app.css">\n</head>\n<body><div id="app"></div>\n  <!-- never closed\n</body></html>');

  const result = buildProject(src, path.join(projectDirectory, 'dist'), createLogger(), { json: true, compact: true });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].line, 4);
  assert.equal(result.diagnostics[0].column, 3);

  // A well-formed shell still gets the rewrite and the link after compaction.
  writeFile(path.join(projectDirectory, 'index.html'), '<html>\n  <head>\n    <title>t</title>\n  </head>\n  <body><div id="app"></div></body>\n</html>');
  const ok = buildProject(src, path.join(projectDirectory, 'dist-ok'), createLogger(), { compact: true });
  assert.equal(ok.failedCount, 0);
  const shell = fs.readFileSync(path.join(projectDirectory, 'dist-ok', 'index.html'), 'utf8');
  assert.match(shell, /<link rel="stylesheet" href="\/wizz\.css">\n<\/head>/);
  assert.ok(shell.includes('<div id="app"></div>'));
});

// Milestone 27 step 2: the public/ directory.
function createPublicProject(t, publicFiles, sourceFiles = {}) {
  const projectDirectory = createTemporaryDirectory();
  t.after(() => fs.rmSync(projectDirectory, { recursive: true, force: true }));
  writeFile(path.join(projectDirectory, 'index.html'), '<!doctype html><html><head><title>t</title></head><body><div id="app"></div></body></html>');
  writeFile(path.join(projectDirectory, 'src', 'App.wizz'), '<main><p>Home</p></main>');
  for (const [name, source] of Object.entries(sourceFiles)) writeFile(path.join(projectDirectory, 'src', name), source);
  for (const [name, contents] of Object.entries(publicFiles)) {
    fs.mkdirSync(path.dirname(path.join(projectDirectory, 'public', name)), { recursive: true });
    fs.writeFileSync(path.join(projectDirectory, 'public', name), contents);
  }
  return {
    projectDirectory,
    inputDirectory: path.join(projectDirectory, 'src'),
    outputDirectory: path.join(projectDirectory, 'dist')
  };
}

// Bytes a text or HTML compactor would change: comments, runs of spaces, and
// non-UTF-8 bytes, so a byte-for-byte copy is the only way to keep them.
const PUBLIC_BINARY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0d, 0x0a, 0x20, 0x20]);
const PUBLIC_SCRIPT = '/* analytics */\nwindow.x   =   1;   // keep me\n';
const PUBLIC_HTML = '<!-- hello -->\n<p>   spaced   </p>\n';

test('public files are copied into the dist root byte for byte, nested paths included', (t) => {
  const { inputDirectory, outputDirectory } = createPublicProject(t, {
    'favicon.svg': '<svg/>',
    'images/logo.png': PUBLIC_BINARY,
    'scripts/analytics.js': PUBLIC_SCRIPT,
    'docs/index.html': PUBLIC_HTML,
    '.env': 'SECRET=1',
    '.well-known/security.txt': 'Contact: x'
  });
  const logger = createLogger();
  const result = buildProject(inputDirectory, outputDirectory, logger);
  assert.deepEqual(result, { compiledCount: 1, failedCount: 0 });
  assert.equal(logger.errors.length, 0);

  assert.equal(fs.readFileSync(path.join(outputDirectory, 'favicon.svg'), 'utf8'), '<svg/>');
  assert.deepEqual(fs.readFileSync(path.join(outputDirectory, 'images', 'logo.png')), PUBLIC_BINARY);
  assert.equal(fs.readFileSync(path.join(outputDirectory, 'scripts', 'analytics.js'), 'utf8'), PUBLIC_SCRIPT);
  assert.equal(fs.readFileSync(path.join(outputDirectory, 'docs', 'index.html'), 'utf8'), PUBLIC_HTML);
  // Dotfiles and dot-directories never ship.
  assert.equal(fs.existsSync(path.join(outputDirectory, '.env')), false);
  assert.equal(fs.existsSync(path.join(outputDirectory, '.well-known')), false);
});

test('--compact copies public files unchanged while it compacts build output', (t) => {
  const { inputDirectory, outputDirectory } = createPublicProject(t, {
    'images/logo.png': PUBLIC_BINARY,
    'scripts/analytics.js': PUBLIC_SCRIPT,
    'docs/index.html': PUBLIC_HTML
  });
  buildProject(inputDirectory, outputDirectory, createLogger(), { compact: true });
  assert.deepEqual(fs.readFileSync(path.join(outputDirectory, 'images', 'logo.png')), PUBLIC_BINARY);
  assert.equal(fs.readFileSync(path.join(outputDirectory, 'scripts', 'analytics.js'), 'utf8'), PUBLIC_SCRIPT);
  assert.equal(fs.readFileSync(path.join(outputDirectory, 'docs', 'index.html'), 'utf8'), PUBLIC_HTML);
  // The control: the shell itself was compacted.
  assert.doesNotMatch(fs.readFileSync(path.join(outputDirectory, 'index.html'), 'utf8'), /\n/);
});

test('a public file colliding with a build artifact fails the build, names both paths, and copies nothing', (t) => {
  const cases = [
    ['index.html', 'it collides with a file the build writes'],
    ['App.css', 'it collides with a file the build writes'],
    ['wizz.css', 'it collides with a file the build writes'],
    ['runtime/main.js', 'runtime/ is reserved for generated modules'],
    ['components/Card.js', 'components/ is reserved for generated modules'],
    ['pages/x.png', 'pages/ is reserved for generated modules'],
    ['App.js', 'it collides with a module or route the build owns'],
    ['Error.server.js', 'it collides with a module or route the build owns'],
    ['home', 'it collides with a module or route the build owns']
  ];
  for (const [name, reason] of cases) {
    const { projectDirectory, inputDirectory, outputDirectory } = createPublicProject(
      t,
      { [name]: 'public copy', 'favicon.svg': '<svg/>' },
      { 'Error.wizz': '<script>\nexport let status = 0;\n</script><main>{status}</main>', 'pages/Home.wizz': '<main>Home</main>' }
    );
    const logger = createLogger();
    const result = buildProject(inputDirectory, outputDirectory, logger);
    assert.equal(result.failedCount > 0, true, name);
    const expected = `Public file ${path.join(projectDirectory, 'public', ...name.split('/'))} collides with ${path.join(outputDirectory, ...name.split('/'))}: ${reason}.`;
    assert.deepEqual(logger.errors, [expected], name);
    // No public file was copied, not even the innocent favicon, and the
    // colliding path holds the build's own output (or nothing).
    assert.equal(fs.existsSync(path.join(outputDirectory, 'favicon.svg')), false, name);
    const outputPath = path.join(outputDirectory, ...name.split('/'));
    if (fs.existsSync(outputPath) && fs.statSync(outputPath).isFile()) {
      assert.notEqual(fs.readFileSync(outputPath, 'utf8'), 'public copy', name);
    }
  }
});

test('public/server/ is refused outright and reported in the JSON envelope', (t) => {
  const { projectDirectory, inputDirectory, outputDirectory } = createPublicProject(t, { 'server/notes.txt': 'x' });
  const result = buildProject(inputDirectory, outputDirectory, createLogger(), { json: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.diagnostics, [{
    code: null,
    severity: 'error',
    message: `Public file ${path.join(projectDirectory, 'public', 'server', 'notes.txt')} collides with ${path.join(outputDirectory, 'server', 'notes.txt')}: /server/** is never served, so public/server/ is refused.`,
    file: null,
    line: null,
    column: null
  }]);
  assert.equal(fs.existsSync(path.join(outputDirectory, 'server', 'notes.txt')), false);
});

test('a public symlink escaping public/ is skipped with a note and never copied', (t) => {
  const { projectDirectory, inputDirectory, outputDirectory } = createPublicProject(t, { 'ok.txt': 'ok' });
  writeFile(path.join(projectDirectory, 'secret.txt'), 'outside');
  try {
    fs.symlinkSync(path.join(projectDirectory, 'secret.txt'), path.join(projectDirectory, 'public', 'escape.txt'));
  } catch (error) {
    t.skip(`symlinks unavailable: ${error.code}`);
    return;
  }
  const logger = createLogger();
  const result = buildProject(inputDirectory, outputDirectory, logger);
  assert.equal(result.failedCount, 0);
  assert.ok(logger.messages.includes('Note: skipped public/escape.txt: it resolves outside public/.'));
  assert.equal(fs.existsSync(path.join(outputDirectory, 'escape.txt')), false);
  assert.equal(fs.readFileSync(path.join(outputDirectory, 'ok.txt'), 'utf8'), 'ok');
});

test('a shell-less build copies no public files, and a project without public/ is unchanged', (t) => {
  const { projectDirectory, inputDirectory, outputDirectory } = createPublicProject(t, { 'favicon.svg': '<svg/>' });
  fs.rmSync(path.join(projectDirectory, 'index.html'));
  buildProject(inputDirectory, outputDirectory, createLogger());
  assert.equal(fs.existsSync(path.join(outputDirectory, 'favicon.svg')), false);

  const plain = createPublicProject(t, {});
  const logger = createLogger();
  assert.deepEqual(buildProject(plain.inputDirectory, plain.outputDirectory, logger), { compiledCount: 1, failedCount: 0 });
  assert.equal(logger.errors.length, 0);
  assert.equal(logger.messages.some((message) => /public/.test(message)), false);
});

test('the node adapter host serves public files from dist with their content type', async (t) => {
  const { inputDirectory, outputDirectory } = createPublicProject(t, { 'favicon.svg': '<svg/>', 'robots.txt': 'User-agent: *\n' });
  buildProject(inputDirectory, outputDirectory, { log() {}, error() {} }, { adapter: 'node', compact: true });
  const host = await startAdapterHost(t, outputDirectory);
  const url = `http://127.0.0.1:${host.port}`;
  try {
    const favicon = await fetch(`${url}/favicon.svg`);
    assert.equal(favicon.status, 200);
    assert.equal(favicon.headers.get('content-type'), 'image/svg+xml');
    assert.equal(await favicon.text(), '<svg/>');
    assert.equal(await (await fetch(`${url}/robots.txt`)).text(), 'User-agent: *\n');
  } finally {
    host.child.kill();
  }
});

test('an output or input directory overlapping public/ fails the build instead of copying', (t) => {
  // `wizz build src public`: the output is public/ itself.
  const first = createPublicProject(t, { 'favicon.svg': '<svg/>' });
  const publicDirectory = path.join(first.projectDirectory, 'public');
  const logger = createLogger();
  const result = buildProject(first.inputDirectory, publicDirectory, logger);
  assert.equal(result.failedCount, 1);
  assert.deepEqual(logger.errors, [
    `Public directory ${publicDirectory} overlaps the output directory ${publicDirectory}: public files are copied into the output, so neither may contain the other.`
  ]);
  // A second build sees the same single refusal, not its own output as public files.
  const again = createLogger();
  assert.equal(buildProject(first.inputDirectory, publicDirectory, again).failedCount, 1);
  assert.equal(again.errors.length, 1);

  // An output nested inside public/, and public/ nested inside the output.
  const nested = createPublicProject(t, { 'favicon.svg': '<svg/>' });
  assert.equal(buildProject(nested.inputDirectory, path.join(nested.projectDirectory, 'public', 'out'), createLogger()).failedCount, 1);
  const outer = createPublicProject(t, { 'favicon.svg': '<svg/>' });
  const outerLogger = createLogger();
  buildProject(outer.inputDirectory, outer.projectDirectory, outerLogger);
  assert.ok(outerLogger.errors.some((message) => /overlaps the output directory/.test(message)));

  // Sources inside public/ would ship as public files.
  const sources = createPublicProject(t, { 'favicon.svg': '<svg/>' });
  // `wizz build public dist`: the shell sits in the input's parent, so public/ is the input.
  writeFile(path.join(sources.projectDirectory, 'public', 'App.wizz'), '<main>Public</main>');
  const sourcesLogger = createLogger();
  const sourcesResult = buildProject(path.join(sources.projectDirectory, 'public'), sources.outputDirectory, sourcesLogger);
  assert.equal(sourcesResult.failedCount, 1);
  assert.match(sourcesLogger.errors[0], /contains the input directory .*: its sources would ship as public files\.$/);
  assert.equal(fs.existsSync(path.join(sources.outputDirectory, 'favicon.svg')), false);

  // A sibling directory whose name only starts with "public" is not an overlap.
  const sibling = createPublicProject(t, { 'favicon.svg': '<svg/>' });
  const siblingOutput = path.join(sibling.projectDirectory, 'public-out');
  assert.equal(buildProject(sibling.inputDirectory, siblingOutput, createLogger()).failedCount, 0);
  assert.equal(fs.readFileSync(path.join(siblingOutput, 'favicon.svg'), 'utf8'), '<svg/>');
});

test('file-vs-directory collisions are counted refusals, never a filesystem throw', (t) => {
  // Each would otherwise reach copyPublicFiles and throw EISDIR, ENOTDIR, or
  // EEXIST out of buildProject, or (public/api) shadow GET /api as a file.
  const cases = [
    ['runtime', 'runtime/ is reserved for generated modules'],
    ['pages', 'pages/ is reserved for generated modules'],
    ['components', 'components/ is reserved for generated modules'],
    ['api', 'api/ is reserved for server API routes'],
    ['widgets', 'it collides with a directory the build writes modules into'],
    ['index.html/x.txt', 'it collides with a file the build writes'],
    ['App.js/x.txt', 'it collides with a module or route the build owns'],
    ['widgets/Chart.js/x.txt', 'it collides with a module or route the build owns']
  ];
  for (const json of [false, true]) {
    for (const [name, reason] of cases) {
      const { projectDirectory, inputDirectory, outputDirectory } = createPublicProject(
        t,
        { [name]: 'public copy', 'favicon.svg': '<svg/>' },
        {
          'widgets/Chart.wizz': '<div>Chart</div>',
          'pages/Home.wizz': '<main>Home</main>',
          'server/api/index.js': 'export default function () { return { ok: true }; }\n'
        }
      );
      const logger = createLogger();
      const message = `Public file ${path.join(projectDirectory, 'public', ...name.split('/'))} collides with ${path.join(outputDirectory, ...name.split('/'))}: ${reason}.`;
      // Run twice: the second build meets the directories the first one made.
      for (let run = 0; run < 2; run++) {
        const result = buildProject(inputDirectory, outputDirectory, logger, { json });
        if (json) {
          assert.equal(result.ok, false, name);
          assert.deepEqual(result.diagnostics.map((record) => record.message), [message], name);
        } else {
          assert.equal(result.failedCount, 1, name);
        }
      }
      if (!json) assert.deepEqual(logger.errors, [message, message], name);
      assert.equal(fs.existsSync(path.join(outputDirectory, 'favicon.svg')), false, name);
      const outputPath = path.join(outputDirectory, ...name.split('/'));
      if (fs.existsSync(outputPath) && fs.statSync(outputPath).isFile()) {
        assert.notEqual(fs.readFileSync(outputPath, 'utf8'), 'public copy', name);
      }
    }
  }
});

test('a public symlink to a dotfile inside public/ is skipped with a note', (t) => {
  const { projectDirectory, inputDirectory, outputDirectory } = createPublicProject(t, { '.env': 'SECRET=1', 'ok.txt': 'ok' });
  try {
    fs.symlinkSync(path.join(projectDirectory, 'public', '.env'), path.join(projectDirectory, 'public', 'leak.txt'));
  } catch (error) {
    t.skip(`symlinks unavailable: ${error.code}`);
    return;
  }
  const logger = createLogger();
  assert.equal(buildProject(inputDirectory, outputDirectory, logger).failedCount, 0);
  assert.ok(logger.messages.includes('Note: skipped public/leak.txt: it resolves to a dotfile or dot-directory.'));
  assert.equal(fs.existsSync(path.join(outputDirectory, 'leak.txt')), false);
  assert.equal(fs.readFileSync(path.join(outputDirectory, 'ok.txt'), 'utf8'), 'ok');
});

// Milestone 27 step 3: a compact build carries no development warnings and
// no build-machine paths; a normal build keeps both.
function emittedModules(directory) {
  const found = [];
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) visit(entryPath);
      else if (/\.(m?js|html)$/.test(entry.name)) found.push(entryPath);
    }
  };
  visit(directory);
  return found;
}

test('--compact output has no console.warn and no source locations; a normal build keeps them', (t) => {
  const { projectDirectory, inputDirectory } = createPublicProject(t, {}, {
    'App.wizz': '<script>\nimport Layout from "./Layout.wizz";\n</script><Layout><p>Home</p></Layout>',
    'Layout.wizz': '<wizz:head><title>Site</title></wizz:head><main><wizz:slot /></main><wizz:style>main { color: red; }</wizz:style>',
    'pages/About.wizz': '<wizz:head><title>About</title></wizz:head><main><p>About</p></main>'
  });
  const readable = path.join(projectDirectory, 'dist');
  const compacted = path.join(projectDirectory, 'dist-compact');
  assert.equal(buildProject(inputDirectory, readable, createLogger(), { adapter: 'node' }).failedCount, 0);
  assert.equal(buildProject(inputDirectory, compacted, createLogger(), { adapter: 'node', compact: true }).failedCount, 0);

  const readText = (file) => fs.readFileSync(file, 'utf8');
  const readableText = emittedModules(readable).map(readText).join('\n');
  assert.match(readableText, /console\.warn\('\[wizz\] Multiple <title>/);
  assert.match(readableText, /console\.warn\('\[wizz\] hydration mismatch/);
  assert.match(readableText, /data-wizz-loc/);

  for (const file of emittedModules(compacted)) {
    const text = readText(file);
    assert.doesNotMatch(text, /console\.warn/, file);
    assert.doesNotMatch(text, /data-wizz-loc/, file);
    assert.equal(text.includes(projectDirectory), false, `${file} names the build directory`);
  }
  // Server logs stay: the host keeps its console.error for 500 detail, and
  // the runtime keeps its route-failure report.
  assert.match(readText(path.join(compacted, 'server.mjs')), /console\.error/);
  assert.match(readText(path.join(compacted, 'runtime', 'main.js')), /console\.error\(['"]\[wizz\] Route failed:/);
});
