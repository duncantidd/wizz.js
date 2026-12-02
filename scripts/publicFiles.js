// Milestone 27 step 2: the `public/` directory for static files.
//
// Files in `public/`, beside the document shell, are copied into the root of
// the build output as they are (`public/favicon.svg` is served at
// `/favicon.svg`), and the development server serves them from the source
// directory so edits need no rebuild. This module owns the rules both share:
//
// - Listing walks the directory through realpath containment, the rule static
//   serving uses. An entry whose canonical path leaves `public/` (a symlink
//   pointing outside, or a dangling one) is skipped and reported, never
//   followed. A symlink that stays inside is copied as its target's content.
// - Dotfiles and dot-directories are never copied or served, so a stray
//   `.env` in `public/` cannot ship. This includes `.well-known/`: the
//   conservative reading of "dotfiles are not copied" (documented in the
//   roadmap notes as a candidate exception).
// - A public file may not shadow anything the build writes or the servers
//   route: the shell and stylesheets, `package.json` and `server.mjs`, the
//   generated module trees, a module or map compiled from a `.wizz` file, or
//   a page route path. The reserved trees also include `api/` (a static file
//   there would answer before the API handler) and `_wizz/` (the dev server's
//   reload channel). `server/` is refused with its own reason: `/server/**`
//   is never served. Names compare case-insensitively, because the output
//   lands on filesystems that may fold case.
// - A file and a directory cannot share a path, so the rules hold across
//   kinds: a root file named after a reserved tree (`public/runtime`), a
//   public file where the build makes a directory (`public/widgets` beside
//   `src/widgets/Chart.wizz`), and a public directory where the build writes
//   a file (`public/index.html/x`, `public/App.js/x`) are all refused, so
//   the copy can never fail half-way with EISDIR, ENOTDIR, or EEXIST.
// - A symlink inside `public/` that resolves to a dot entry
//   (`public/leak.txt -> .env`) is skipped like the dot entry itself.
//
// Zero dependencies: Node builtins only.

const fs = require('node:fs');
const path = require('node:path');

const PUBLIC_DIRECTORY_NAME = 'public';

// Exact output names the build writes at the dist root (lowercased).
const RESERVED_ROOT_FILES = Object.freeze(new Set(['index.html', 'app.css', 'wizz.css', 'package.json', 'server.mjs']));
// First path segments the build or the servers own (lowercased).
const RESERVED_TREES = Object.freeze(new Set(['runtime', 'components', 'pages', 'api', '_wizz']));
// Generated beside every compiled component.
const MODULE_OUTPUT_SUFFIXES = Object.freeze(['.js', '.js.map', '.server.js', '.server.js.map', '.hydrate.js', '.hydrate.js.map']);

/**
 * The public directory for a project: `public/` beside the located document
 * shell, or null when there is no shell (a shell-less build copies neither
 * the shell nor `App.css`, and the same holds for public files).
 */
function findPublicDirectory(shellPath) {
  if (!shellPath) return null;
  return path.join(path.dirname(shellPath), PUBLIC_DIRECTORY_NAME);
}

function isWithin(candidate, root) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

// True when a canonical path inside the canonical root passes through a dot
// entry, so a symlink cannot launder `.env` into a plain name.
function hasDotSegment(realPath, root) {
  const relative = path.relative(root, realPath);
  return relative !== '' && relative.split(path.sep).some((segment) => segment.startsWith('.'));
}

/**
 * Lists the copyable files below a public directory, sorted by path.
 * Returns `{ files: [{ sourcePath, relativePath }], skipped: [{ relativePath, reason }] }`.
 * `relativePath` uses `/` separators. `sourcePath` is the canonical path,
 * so a copy reads exactly the file the containment check approved.
 */
function listPublicFiles(publicDirectory) {
  const files = [];
  const skipped = [];
  let root;
  try {
    root = fs.realpathSync(publicDirectory);
    if (!fs.statSync(root).isDirectory()) return { files, skipped };
  } catch {
    return { files, skipped };
  }

  // Directories already walked, by canonical path: a symlink to an ancestor
  // inside public/ would otherwise loop.
  const visited = new Set();
  function visit(directory, segments) {
    const realDirectory = fs.realpathSync(directory);
    if (visited.has(realDirectory)) return;
    visited.add(realDirectory);

    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .map((entry) => entry.name)
      .sort();
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      const entryPath = path.join(directory, name);
      const relativeSegments = [...segments, name];
      const relativePath = relativeSegments.join('/');
      let realPath;
      let stats;
      try {
        realPath = fs.realpathSync(entryPath);
        stats = fs.statSync(realPath);
      } catch {
        skipped.push({ relativePath, reason: 'it is a dangling symlink or cannot be read' });
        continue;
      }
      if (!isWithin(realPath, root)) {
        skipped.push({ relativePath, reason: 'it resolves outside public/' });
        continue;
      }
      if (hasDotSegment(realPath, root)) {
        skipped.push({ relativePath, reason: 'it resolves to a dotfile or dot-directory' });
        continue;
      }
      if (stats.isDirectory()) visit(entryPath, relativeSegments);
      else if (stats.isFile()) files.push({ sourcePath: realPath, relativePath });
      // Sockets, FIFOs, and devices are not static files: skipped silently.
    }
  }
  visit(root, []);
  return { files, skipped };
}

const NO_OWNED_PATHS = Object.freeze({
  files: Object.freeze(new Set()),
  directories: Object.freeze(new Set()),
  routes: Object.freeze(new Set())
});

/**
 * The reserved paths a build derives from its own inputs, as lowercased
 * output-relative paths without a leading slash:
 * - `files`: every module and map compiled from a `.wizz` file;
 * - `directories`: every directory those files are written into;
 * - `routes`: every page route path except `/`.
 */
function collectBuildOwnedPaths(inputRelativeWizzPaths, routePaths) {
  const files = new Set();
  const directories = new Set();
  const routes = new Set();
  for (const relativePath of inputRelativeWizzPaths) {
    const base = relativePath.replace(/\.wizz$/, '').toLowerCase();
    for (const suffix of MODULE_OUTPUT_SUFFIXES) files.add(base + suffix);
    const segments = base.split('/');
    for (let index = 1; index < segments.length; index++) {
      directories.add(segments.slice(0, index).join('/'));
    }
  }
  for (const routePath of routePaths) {
    if (routePath && routePath !== '/') routes.add(routePath.slice(1).toLowerCase());
  }
  return { files, directories, routes };
}

/**
 * Why a public file at `relativePath` may not be copied or served, or null
 * when it may. `buildOwned` is the object from collectBuildOwnedPaths (or
 * none, for the static rules alone).
 *
 * A file and a directory cannot share a path, so every rule covers both
 * kinds: the root names are checked on the first segment whatever follows
 * it, an owned file refuses every public path at or below it, and an owned
 * directory refuses a public file of the same path. A route refuses only
 * its exact path: the adapter serves a static *file* before routes, but a
 * directory falls through, so `public/docs/logo.png` beside `/docs` is fine.
 */
function publicPathRefusal(relativePath, buildOwned = NO_OWNED_PATHS) {
  const lowered = relativePath.toLowerCase();
  const segments = lowered.split('/');
  const first = segments[0];
  if (first === 'server') {
    return '/server/** is never served, so public/server/ is refused';
  }
  if (RESERVED_ROOT_FILES.has(first)) {
    return 'it collides with a file the build writes';
  }
  if (RESERVED_TREES.has(first)) {
    return `${first}/ is reserved for ${first === 'api' ? 'server API routes' : first === '_wizz' ? 'the development server' : 'generated modules'}`;
  }
  for (let index = 1; index <= segments.length; index++) {
    if (buildOwned.files.has(segments.slice(0, index).join('/'))) {
      return 'it collides with a module or route the build owns';
    }
  }
  if (buildOwned.routes.has(lowered)) {
    return 'it collides with a module or route the build owns';
  }
  if (buildOwned.directories.has(lowered)) {
    return 'it collides with a directory the build writes modules into';
  }
  return null;
}

/**
 * The canonical path of the public file a request may read, or null. The
 * same containment the listing applies, per request: the canonical path
 * must be a regular file inside the canonical `public/` and pass through
 * no dot entry, so neither an escaping symlink nor one pointing at `.env`
 * is ever served.
 */
function resolvePublicSource(publicDirectory, relativePath) {
  try {
    const root = fs.realpathSync(publicDirectory);
    const realPath = fs.realpathSync(path.join(publicDirectory, ...relativePath.split('/')));
    if (!isWithin(realPath, root) || realPath === root || hasDotSegment(realPath, root)) return null;
    return fs.statSync(realPath).isFile() ? realPath : null;
  } catch {
    return null;
  }
}

/**
 * Maps a decoded request pathname to a public-relative path, or null when
 * it can name no public file: the root, an empty or dot segment (which also
 * covers `..`), or a segment carrying a backslash, colon, or NUL that a
 * Windows path join could reinterpret.
 */
function requestPathToPublicPath(requestPath) {
  if (typeof requestPath !== 'string' || !requestPath.startsWith('/')) return null;
  const relativePath = requestPath.slice(1);
  if (relativePath === '') return null;
  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (segment === '' || segment.startsWith('.') || /[\\:\0]/.test(segment)) return null;
  }
  return relativePath;
}

module.exports = {
  PUBLIC_DIRECTORY_NAME,
  collectBuildOwnedPaths,
  findPublicDirectory,
  listPublicFiles,
  publicPathRefusal,
  requestPathToPublicPath,
  resolvePublicSource
};
