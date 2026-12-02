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
      if (stats.isDirectory()) visit(entryPath, relativeSegments);
      else if (stats.isFile()) files.push({ sourcePath: realPath, relativePath });
      // Sockets, FIFOs, and devices are not static files: skipped silently.
    }
  }
  visit(root, []);
  return { files, skipped };
}

/**
 * The reserved paths a build derives from its own inputs: every module and
 * map compiled from a `.wizz` file and every page route, as lowercased
 * output-relative paths without a leading slash.
 */
function collectBuildOwnedPaths(inputRelativeWizzPaths, routePaths) {
  const owned = new Set();
  for (const relativePath of inputRelativeWizzPaths) {
    const base = relativePath.replace(/\.wizz$/, '').toLowerCase();
    for (const suffix of MODULE_OUTPUT_SUFFIXES) owned.add(base + suffix);
  }
  for (const routePath of routePaths) {
    if (routePath && routePath !== '/') owned.add(routePath.slice(1).toLowerCase());
  }
  return owned;
}

/**
 * Why a public file at `relativePath` may not be copied or served, or null
 * when it may. `buildOwned` is the set from collectBuildOwnedPaths (or an
 * empty set for the static rules alone).
 */
function publicPathRefusal(relativePath, buildOwned = new Set()) {
  const lowered = relativePath.toLowerCase();
  const segments = lowered.split('/');
  if (segments[0] === 'server') {
    return '/server/** is never served, so public/server/ is refused';
  }
  if (segments.length === 1 && RESERVED_ROOT_FILES.has(lowered)) {
    return 'it collides with a file the build writes';
  }
  if (segments.length > 1 && RESERVED_TREES.has(segments[0])) {
    return `${segments[0]}/ is reserved for ${segments[0] === 'api' ? 'server API routes' : segments[0] === '_wizz' ? 'the development server' : 'generated modules'}`;
  }
  if (buildOwned.has(lowered)) {
    return 'it collides with a module or route the build owns';
  }
  return null;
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
  requestPathToPublicPath
};
