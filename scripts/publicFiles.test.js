const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  PUBLIC_DIRECTORY_NAME,
  collectBuildOwnedPaths,
  findPublicDirectory,
  listPublicFiles,
  publicPathRefusal,
  requestPathToPublicPath,
  resolvePublicSource
} = require('./publicFiles');

function createTemporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wizz-public-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeFile(filePath, contents = '') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

// Symlinks need privileges on Windows: those cases skip there rather than fail.
function trySymlink(t, target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (error) {
    t.skip(`symlinks unavailable: ${error.code}`);
    return false;
  }
}

test('the public directory sits beside the located shell, and there is none without a shell', () => {
  assert.equal(PUBLIC_DIRECTORY_NAME, 'public');
  assert.equal(findPublicDirectory(path.join('/project', 'index.html')), path.join('/project', 'public'));
  assert.equal(findPublicDirectory(null), null);
});

test('listing walks nested directories in sorted order and skips every dot entry', (t) => {
  const root = path.join(createTemporaryDirectory(t), 'public');
  writeFile(path.join(root, 'favicon.svg'), '<svg/>');
  writeFile(path.join(root, 'images', 'b.png'), 'b');
  writeFile(path.join(root, 'images', 'a.png'), 'a');
  writeFile(path.join(root, '.env'), 'SECRET=1');
  writeFile(path.join(root, 'images', '.DS_Store'), 'x');
  writeFile(path.join(root, '.well-known', 'security.txt'), 'Contact: x');

  const { files, skipped } = listPublicFiles(root);
  assert.deepEqual(files.map((file) => file.relativePath), ['favicon.svg', 'images/a.png', 'images/b.png']);
  assert.deepEqual(skipped, []);
  for (const file of files) assert.equal(path.isAbsolute(file.sourcePath), true);
});

test('listing a missing directory or a file named public returns nothing', (t) => {
  const directory = createTemporaryDirectory(t);
  assert.deepEqual(listPublicFiles(path.join(directory, 'public')), { files: [], skipped: [] });
  writeFile(path.join(directory, 'public'), 'not a directory');
  assert.deepEqual(listPublicFiles(path.join(directory, 'public')), { files: [], skipped: [] });
});

test('a symlink escaping public/ and a dangling symlink are skipped with a reason', (t) => {
  const directory = createTemporaryDirectory(t);
  const root = path.join(directory, 'public');
  writeFile(path.join(directory, 'secret.txt'), 'outside');
  writeFile(path.join(root, 'ok.txt'), 'ok');
  if (!trySymlink(t, path.join(directory, 'secret.txt'), path.join(root, 'escape.txt'), 'file')) return;
  trySymlink(t, path.join(directory, 'missing.txt'), path.join(root, 'dangling.txt'), 'file');
  trySymlink(t, directory, path.join(root, 'parent'), 'dir');

  const { files, skipped } = listPublicFiles(root);
  assert.deepEqual(files.map((file) => file.relativePath), ['ok.txt']);
  assert.deepEqual(skipped, [
    { relativePath: 'dangling.txt', reason: 'it is a dangling symlink or cannot be read' },
    { relativePath: 'escape.txt', reason: 'it resolves outside public/' },
    { relativePath: 'parent', reason: 'it resolves outside public/' }
  ]);
});

test('a symlink inside public/ is copied as its target, and a directory loop terminates', (t) => {
  const root = path.join(createTemporaryDirectory(t), 'public');
  writeFile(path.join(root, 'icons', 'logo.svg'), '<svg/>');
  if (!trySymlink(t, path.join(root, 'icons', 'logo.svg'), path.join(root, 'logo.svg'), 'file')) return;
  trySymlink(t, root, path.join(root, 'icons', 'loop'), 'dir');

  const { files, skipped } = listPublicFiles(root);
  assert.deepEqual(files.map((file) => file.relativePath), ['icons/logo.svg', 'logo.svg']);
  assert.equal(files[1].sourcePath, fs.realpathSync(path.join(root, 'icons', 'logo.svg')));
  assert.deepEqual(skipped, []);
});

test('refusals cover server/, the root build files, the reserved trees, and owned paths, case-insensitively', () => {
  assert.match(publicPathRefusal('server/x.txt'), /\/server\/\*\* is never served/);
  assert.match(publicPathRefusal('Server/X.txt'), /never served/);
  // A root file literally named server is not under server/, but still blocked.
  assert.match(publicPathRefusal('server'), /never served/);
  for (const name of ['index.html', 'INDEX.HTML', 'App.css', 'app.css', 'wizz.css', 'package.json', 'server.mjs']) {
    assert.equal(publicPathRefusal(name), 'it collides with a file the build writes', name);
  }
  assert.equal(publicPathRefusal('runtime/main.js'), 'runtime/ is reserved for generated modules');
  assert.equal(publicPathRefusal('Components/x.png'), 'components/ is reserved for generated modules');
  assert.equal(publicPathRefusal('pages/x.png'), 'pages/ is reserved for generated modules');
  assert.equal(publicPathRefusal('api/data.json'), 'api/ is reserved for server API routes');
  assert.equal(publicPathRefusal('_wizz/reload'), '_wizz/ is reserved for the development server');
  // Nested names that match root names are fine.
  assert.equal(publicPathRefusal('docs/index.html'), null);
  assert.equal(publicPathRefusal('favicon.svg'), null);

  const owned = collectBuildOwnedPaths(['App.wizz', 'Error.wizz', 'widgets/Chart.wizz', 'pages/Home.wizz'], ['/', '/home']);
  assert.equal(publicPathRefusal('App.js', owned), 'it collides with a module or route the build owns');
  assert.equal(publicPathRefusal('error.server.js', owned), 'it collides with a module or route the build owns');
  assert.equal(publicPathRefusal('widgets/Chart.hydrate.js.map', owned), 'it collides with a module or route the build owns');
  assert.equal(publicPathRefusal('home', owned), 'it collides with a module or route the build owns');
  assert.equal(publicPathRefusal('widgets/logo.png', owned), null);
});

test('a file and a directory never share a path: refusals hold across kinds', () => {
  // A root *file* named after a reserved tree would meet the directory the
  // build makes (EISDIR), or, for api, answer GET /api as a static file.
  assert.equal(publicPathRefusal('runtime'), 'runtime/ is reserved for generated modules');
  assert.equal(publicPathRefusal('Pages'), 'pages/ is reserved for generated modules');
  assert.equal(publicPathRefusal('components'), 'components/ is reserved for generated modules');
  assert.equal(publicPathRefusal('api'), 'api/ is reserved for server API routes');
  assert.equal(publicPathRefusal('_wizz'), '_wizz/ is reserved for the development server');
  // A public *directory* named after a file the build writes (EEXIST/ENOTDIR).
  for (const name of ['index.html/x.txt', 'App.css/a/b.png', 'WIZZ.CSS/x', 'package.json/x', 'server.mjs/x']) {
    assert.equal(publicPathRefusal(name), 'it collides with a file the build writes', name);
  }
  assert.equal(publicPathRefusal('server.txt'), null, 'server.txt is an ordinary name');
  assert.equal(publicPathRefusal('runtime.txt'), null);
  assert.equal(publicPathRefusal('docs/api'), null);

  const owned = collectBuildOwnedPaths(['App.wizz', 'widgets/Chart.wizz', 'widgets/deep/Gauge.wizz', 'pages/Docs.wizz'], ['/', '/docs']);
  // Below an owned module file.
  assert.equal(publicPathRefusal('App.js/x.txt', owned), 'it collides with a module or route the build owns');
  assert.equal(publicPathRefusal('widgets/chart.js.map/x', owned), 'it collides with a module or route the build owns');
  // A file where the build makes a directory.
  assert.equal(publicPathRefusal('widgets', owned), 'it collides with a directory the build writes modules into');
  assert.equal(publicPathRefusal('Widgets/Deep', owned), 'it collides with a directory the build writes modules into');
  // Files inside those directories, and assets below a route path, are fine.
  assert.equal(publicPathRefusal('widgets/deep/logo.png', owned), null);
  assert.equal(publicPathRefusal('docs/logo.png', owned), null);
  assert.equal(publicPathRefusal('docs', owned), 'it collides with a module or route the build owns');
});

test('resolvePublicSource returns the canonical file only inside public/ and off dot entries', (t) => {
  const directory = createTemporaryDirectory(t);
  const root = path.join(directory, 'public');
  writeFile(path.join(root, 'ok.txt'), 'ok');
  writeFile(path.join(root, 'images', 'a.png'), 'a');
  writeFile(path.join(root, '.env'), 'SECRET=1');
  writeFile(path.join(directory, 'secret.txt'), 'outside');
  assert.equal(resolvePublicSource(root, 'ok.txt'), fs.realpathSync(path.join(root, 'ok.txt')));
  assert.equal(resolvePublicSource(root, 'images'), null, 'a directory is not a file');
  assert.equal(resolvePublicSource(root, 'missing.txt'), null);
  assert.equal(resolvePublicSource(path.join(directory, 'nowhere'), 'ok.txt'), null);
  if (!trySymlink(t, path.join(root, '.env'), path.join(root, 'leak.txt'), 'file')) return;
  trySymlink(t, path.join(directory, 'secret.txt'), path.join(root, 'escape.txt'), 'file');
  assert.equal(resolvePublicSource(root, 'leak.txt'), null);
  assert.equal(resolvePublicSource(root, 'escape.txt'), null);
});

test('a symlink inside public/ that resolves to a dot entry is skipped with a reason', (t) => {
  const root = path.join(createTemporaryDirectory(t), 'public');
  writeFile(path.join(root, '.env'), 'SECRET=1');
  writeFile(path.join(root, '.well-known', 'security.txt'), 'Contact: x');
  writeFile(path.join(root, 'ok.txt'), 'ok');
  if (!trySymlink(t, path.join(root, '.env'), path.join(root, 'leak.txt'), 'file')) return;
  trySymlink(t, path.join(root, '.well-known'), path.join(root, 'known'), 'dir');

  const { files, skipped } = listPublicFiles(root);
  assert.deepEqual(files.map((file) => file.relativePath), ['ok.txt']);
  assert.deepEqual(skipped, [
    { relativePath: 'known', reason: 'it resolves to a dotfile or dot-directory' },
    { relativePath: 'leak.txt', reason: 'it resolves to a dotfile or dot-directory' }
  ]);
});

test('owned paths list every module and map, their directories, and every non-root route', () => {
  const owned = collectBuildOwnedPaths(['App.wizz', 'pages/Docs/Index.wizz'], ['/', '/docs']);
  assert.deepEqual([...owned.files].sort(), [
    'app.hydrate.js', 'app.hydrate.js.map', 'app.js', 'app.js.map', 'app.server.js', 'app.server.js.map',
    'pages/docs/index.hydrate.js', 'pages/docs/index.hydrate.js.map', 'pages/docs/index.js',
    'pages/docs/index.js.map', 'pages/docs/index.server.js', 'pages/docs/index.server.js.map'
  ]);
  assert.deepEqual([...owned.directories].sort(), ['pages', 'pages/docs']);
  assert.deepEqual([...owned.routes], ['docs']);
});

test('request paths map to public paths only when every segment is a plain name', () => {
  assert.equal(requestPathToPublicPath('/favicon.svg'), 'favicon.svg');
  assert.equal(requestPathToPublicPath('/images/a b.png'), 'images/a b.png');
  for (const unsafe of ['/', '', 'favicon.svg', '/.env', '/a/../b', '/..', '/a//b', '/a/', '/a\\..\\b', '/C:x', '/a\0b', '/.well-known/x']) {
    assert.equal(requestPathToPublicPath(unsafe), null, JSON.stringify(unsafe));
  }
  assert.equal(requestPathToPublicPath(null), null);
});
