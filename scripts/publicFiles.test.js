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
  requestPathToPublicPath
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
  // A root file sharing a reserved tree's name is only a file.
  assert.equal(publicPathRefusal('runtime'), null);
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

test('owned paths list every module and map per component and every non-root route', () => {
  const owned = collectBuildOwnedPaths(['App.wizz', 'pages/Docs/Index.wizz'], ['/', '/docs']);
  assert.deepEqual([...owned].sort(), [
    'app.hydrate.js', 'app.hydrate.js.map', 'app.js', 'app.js.map', 'app.server.js', 'app.server.js.map',
    'docs',
    'pages/docs/index.hydrate.js', 'pages/docs/index.hydrate.js.map', 'pages/docs/index.js',
    'pages/docs/index.js.map', 'pages/docs/index.server.js', 'pages/docs/index.server.js.map'
  ]);
});

test('request paths map to public paths only when every segment is a plain name', () => {
  assert.equal(requestPathToPublicPath('/favicon.svg'), 'favicon.svg');
  assert.equal(requestPathToPublicPath('/images/a b.png'), 'images/a b.png');
  for (const unsafe of ['/', '', 'favicon.svg', '/.env', '/a/../b', '/..', '/a//b', '/a/', '/a\\..\\b', '/C:x', '/a\0b', '/.well-known/x']) {
    assert.equal(requestPathToPublicPath(unsafe), null, JSON.stringify(unsafe));
  }
  assert.equal(requestPathToPublicPath(null), null);
});
