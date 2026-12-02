// The Wizz tool registry and security guards for the MCP server.
//
// Every tool the Wizz MCP server exposes lives here, behind one registry
// object the protocol session calls: list() (tools/list descriptors),
// has(name), and call(name, arguments). Handlers receive the project root
// and the write-permission flag from the startup configuration — never from
// the agent — so the project boundary and the write opt-in are fixed for
// the server's lifetime (the spec's client-controlled `roots` capability is
// deliberately unused).
//
// Security posture, in order of the layers that enforce it:
//
// 1. Project scoping: every filesystem path a tool touches is resolved
//    against the root and refused if it escapes — lexically
//    (`resolveInsideRoot`) and through the real filesystem, so symlinks and
//    symlinked ancestor directories cannot smuggle a path outside
//    (`realpathInsideRoot`).
// 2. Write hardening: writes require the explicit startup `--allow-write`
//    opt-in, target only `.wizz` files, refuse managed trees
//    (`dist/`, `node_modules/`, `.git/`, `release/`, `vscode-extension/`),
//    refuse symbolic-link targets, cap source size, and land through an
//    O_NOFOLLOW file descriptor with the parent directory re-verified
//    against its realpath immediately before and after the open — so a
//    local attacker racing the tool cannot redirect the write through an
//    ancestor symlink planted after the containment checks (CWE-367).
// 3. Compile gate: a proposed component source is compiled in collect mode
//    before anything touches the disk; a source with error-severity
//    diagnostics is refused with the records echoed and no write.
// 4. Input hygiene: tool arguments are read by declared key only and are
//    never merged or spread, so a hostile `__proto__` key in `arguments`
//    (already stripped at parse time by the protocol layer) has no surface.

const fs = require('node:fs');
const path = require('node:path');
const { compile, VERSIONS } = require('../src/compiler');
const {
  BUILD_DIAGNOSTICS_FORMAT,
  buildProject,
  discoverWizzFiles,
  collectOwnedOutputPaths,
  findDocumentShell,
  getRoutePath,
  isErrorPagePath,
  KNOWN_ADAPTERS
} = require('../build');
const { findPublicDirectory, listPublicFiles, publicPathRefusal } = require('./publicFiles');
const { discoverApiRoutes } = require('./apiRoutes');
const { ToolExecutionError } = require('./mcpProtocol');

const DEFAULT_INPUT_DIRECTORY = 'src';
const DEFAULT_OUTPUT_DIRECTORY = 'dist';

// A compile-source cap shared by every path that compiles agent- or
// project-supplied source: the write tool (a component larger than this is
// almost certainly a mistake — an entire page dump, a binary) and the
// component_diagnostics tool, whose inline branch otherwise accepts an
// unbounded string up to the protocol's 2 MiB message cap and compiles it
// synchronously on every call. Depth budgets in the parser bound
// recursion; this bounds raw work per call.
const MAX_SOURCE_BYTES = 256 * 1024;

// First-segment denylist for the write tool: these project-root trees are
// build output, dependency, or tooling territory, and no agent-authored
// component belongs in them.
const WRITE_DENIED_ROOT_DIRECTORIES = Object.freeze([
  'dist',
  'node_modules',
  '.git',
  'release',
  'vscode-extension'
]);

// ---------------------------------------------------------------------------
// Path guards
// ---------------------------------------------------------------------------

function toPosixPath(relativePath) {
  return relativePath.split(path.sep).join('/');
}

/**
 * Lexical containment: resolves `relativePath` against `root` and refuses
 * absolute paths, traversal (`..`), and the root itself. Pure string
 * arithmetic — the filesystem-level escape (symlinks) is the next layer's
 * job.
 * @param {string} root - The absolute project root.
 * @param {string} relativePath - The agent-supplied path.
 * @returns {{ ok: true, absolutePath: string, relativePosix: string } | { ok: false, reason: string }}
 */
function resolveInsideRoot(root, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    return { ok: false, reason: 'A non-empty path relative to the project root is required.' };
  }
  if (path.isAbsolute(relativePath)) {
    return { ok: false, reason: `Path must be relative to the project root: ${relativePath}` };
  }
  const absolutePath = path.resolve(root, relativePath);
  const relative = path.relative(root, absolutePath);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return { ok: false, reason: `Path must stay inside the project root: ${relativePath}` };
  }
  return { ok: true, absolutePath, relativePosix: toPosixPath(relative) };
}

/**
 * Filesystem containment: walks up from `absolutePath` to the nearest
 * existing ancestor, realpaths it, rejoins the non-existent remainder, and
 * re-checks containment against the real root. This catches a symlinked
 * target and a symlinked ancestor directory alike — escapes the lexical
 * check cannot see.
 * @param {string} root - The absolute project root.
 * @param {string} absolutePath - An already lexically-contained path.
 * @returns {{ ok: true, realPath: string } | { ok: false, reason: string }}
 */
function realpathInsideRoot(root, absolutePath) {
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return { ok: false, reason: `Project root does not exist or is not readable: ${root}` };
  }
  let probe = absolutePath;
  const missing = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      return { ok: false, reason: `Path does not resolve inside the project root: ${absolutePath}` };
    }
    missing.unshift(path.basename(probe));
    probe = parent;
  }
  let realPath;
  try {
    realPath = fs.realpathSync(probe);
  } catch {
    return { ok: false, reason: `Path cannot be resolved: ${absolutePath}` };
  }
  if (missing.length > 0) {
    realPath = path.join(realPath, ...missing);
  }
  const relative = path.relative(realRoot, realPath);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return { ok: false, reason: `Path resolves outside the project root through the filesystem: ${absolutePath}` };
  }
  return { ok: true, realPath };
}

/**
 * The race-hardened component write. The guard checks above
 * (resolveInsideRoot, the lstat symlink refusal, realpathInsideRoot)
 * establish containment at a point in time; a local attacker who can write
 * to the project tree can swap an ancestor directory for a symlink after
 * those checks and before the write lands (the classic check-then-use gap,
 * CWE-367) — a plain `writeFileSync` on the lexical path would happily
 * follow the planted symlink out of the root. This closer narrows the race
 * to a window where nothing agent-controlled can escape:
 *
 * 1. The target is opened with O_NOFOLLOW, so the final segment can never
 *    be a symlink at open time — one planted between the checks and the
 *    open fails with ELOOP and is refused, not followed.
 * 2. The parent directory is re-realpath'd immediately before the open and
 *    re-verified after it: an ancestor swap that happened before the open
 *    shows up in the second check, and the fd is closed with nothing
 *    written.
 * 3. The bytes travel through the fd, never the path, so a swap after
 *    verification cannot redirect them; an lstat/fstat dev+ino comparison
 *    additionally proves the path still names the opened inode.
 *
 * Residual window (documented, accepted): an attacker who wins the race
 * between the final parent realpath and the open can cause an EMPTY file
 * to be created (O_CREAT) outside the root through a planted ancestor
 * symlink. No content ever follows — the write goes to the verified fd —
 * and every step requires --allow-write plus a local writer racing the
 * tool in the same tree.
 * @param {string} absolutePath - The lexically-contained target path.
 * @param {string} source - The compile-gated component source.
 * @param {string} expectedRealParent - The realpath of the parent directory
 *   verified immediately before this function is called.
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function writeComponentFile(absolutePath, source, expectedRealParent) {
  // O_NOFOLLOW is platform-dependent (0 where unavailable), so the flag is
  // ORed conditionally rather than assumed.
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC |
    (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    // Re-verify the parent immediately before the open, narrowing the gap
    // the post-open check below has to cover.
    const realParentBefore = fs.realpathSync(path.dirname(absolutePath));
    if (realParentBefore !== expectedRealParent) {
      return { ok: false, reason: 'The target directory changed while the write was prepared; refusing to write.' };
    }
    try {
      fd = fs.openSync(absolutePath, openFlags, 0o644);
    } catch (error) {
      if (error.code === 'ELOOP') {
        return { ok: false, reason: 'The write target became a symbolic link between the checks and the write; refusing to follow it.' };
      }
      throw error;
    }
    // The open resolved through the current tree: prove the parent still
    // realpaths to the verified location and that the path still names the
    // opened inode before a single byte moves.
    const realParentAfter = fs.realpathSync(path.dirname(absolutePath));
    if (realParentAfter !== expectedRealParent) {
      return { ok: false, reason: 'The target directory changed while the write was prepared; refusing to write.' };
    }
    const fdStats = fs.fstatSync(fd);
    const pathStats = fs.lstatSync(absolutePath);
    if (fdStats.dev !== pathStats.dev || fdStats.ino !== pathStats.ino) {
      return { ok: false, reason: 'The target file changed while the write was prepared; refusing to write.' };
    }
    fs.writeSync(fd, source, null, 'utf8');
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `The write failed: ${error.message}` };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* the fd is best-effort closed */ }
    }
  }
}

/**
 * Read-side gate for `.wizz` components: lexical containment, filesystem
 * containment, and the `.wizz` extension. No denylist — reading is safe
 * anywhere inside the root.
 * @param {string} root - The absolute project root.
 * @param {string} relativePath - The agent-supplied path.
 * @returns {{ ok: true, absolutePath: string, relativePosix: string } | { ok: false, reason: string }}
 */
function assertReadableComponentPath(root, relativePath) {
  const lexical = resolveInsideRoot(root, relativePath);
  if (!lexical.ok) return lexical;
  if (path.extname(lexical.relativePosix) !== '.wizz') {
    return { ok: false, reason: `Path must be a .wizz component file: ${relativePath}` };
  }
  const real = realpathInsideRoot(root, lexical.absolutePath);
  if (!real.ok) return real;
  return lexical;
}

/**
 * Write-side gate: everything the read gate checks, plus the source size
 * cap, the managed-tree denylist, and the symbolic-link refusal (a final
 * segment that is itself a symlink — including a dangling one — is refused;
 * existing symlink targets are caught by the realpath walk).
 * @param {string} root - The absolute project root.
 * @param {string} relativePath - The agent-supplied target path.
 * @param {string} source - The proposed component source.
 * @returns {{ ok: true, absolutePath: string, relativePosix: string } | { ok: false, reason: string }}
 */
function assertWritableComponentPath(root, relativePath, source) {
  const sourceBytes = Buffer.byteLength(source, 'utf8');
  if (sourceBytes > MAX_SOURCE_BYTES) {
    return { ok: false, reason: `Component source exceeds the ${MAX_SOURCE_BYTES} byte limit (${sourceBytes} bytes).` };
  }
  const lexical = resolveInsideRoot(root, relativePath);
  if (!lexical.ok) return lexical;
  if (path.extname(lexical.relativePosix) !== '.wizz') {
    return { ok: false, reason: `Write target must be a .wizz component file: ${relativePath}` };
  }
  const firstSegment = lexical.relativePosix.split('/')[0];
  if (WRITE_DENIED_ROOT_DIRECTORIES.includes(firstSegment)) {
    return { ok: false, reason: `Write target is inside the managed '${firstSegment}/' tree: ${relativePath}` };
  }
  // lstat the final segment unconditionally — existsSync returns false for
  // a dangling symlink, and a write must never follow one out of the root.
  try {
    if (fs.lstatSync(lexical.absolutePath).isSymbolicLink()) {
      return { ok: false, reason: `Write target is a symbolic link: ${relativePath}` };
    }
  } catch {
    // The target does not exist (the usual create case, or it vanished
    // between the checks): the realpath walk below re-establishes the
    // ground truth.
  }
  const real = realpathInsideRoot(root, lexical.absolutePath);
  if (!real.ok) return real;
  return lexical;
}

/**
 * Compiles proposed component source in collect mode. Collect mode never
 * throws for compile failures, so a clean source yields
 * `{ ok: true, diagnostics: [] }` and a broken one yields every
 * error-severity record for the caller to echo. Warning-severity records
 * (WIZZ-G026, WIZZ-G027) follow the errors in `diagnostics` but never make
 * `ok` false: a component that compiles may be written.
 * @param {string} source - The proposed component source.
 * @param {string} filePathLabel - The label diagnostics are qualified with.
 * @returns {{ ok: boolean, diagnostics: Array<{ code, severity, message, file, line, column }> }}
 */
function compileGate(source, filePathLabel) {
  const result = compile(source, { filePath: filePathLabel, diagnostics: 'collect' });
  const errors = result.diagnostics || [];
  return { ok: errors.length === 0, diagnostics: [...errors, ...(result.warnings || [])] };
}

// "no diagnostics", or a count that says how many are warnings.
function diagnosticsSummary(diagnostics) {
  if (diagnostics.length === 0) return 'no diagnostics';
  const warnings = diagnostics.filter((diagnostic) => diagnostic.severity === 'warning').length;
  return warnings === 0
    ? `${diagnostics.length} diagnostic(s)`
    : `${diagnostics.length} diagnostic(s), ${warnings} warning(s)`;
}

/**
 * The init scaffold contract: a Wizz project has an `index.html` document
 * shell or a source directory at its root.
 * @param {string} root - The absolute project root.
 * @returns {boolean}
 */
function looksLikeWizzProject(root) {
  return fs.existsSync(path.join(root, 'index.html')) || fs.existsSync(path.join(root, 'src'));
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

function requireString(value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolExecutionError(`${fieldName} must be a non-empty string.`);
  }
  return value;
}

function optionalString(value, fallback, fieldName) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolExecutionError(`${fieldName} must be a non-empty string.`);
  }
  return value;
}

function resolveInputDirectory(root, rawInputDirectory) {
  const inputDirectory = optionalString(rawInputDirectory, DEFAULT_INPUT_DIRECTORY, 'inputDirectory');
  const guard = resolveInsideRoot(root, inputDirectory);
  if (!guard.ok) throw new ToolExecutionError(guard.reason);
  return guard;
}

function formatDiagnostic(diagnostic) {
  const location = diagnostic.line === null
    ? diagnostic.file || '(unknown file)'
    : `${diagnostic.file || '(unknown file)'}:${diagnostic.line}:${diagnostic.column}`;
  return `${diagnostic.code || 'WIZZ-?'} [${diagnostic.severity}] ${location} — ${diagnostic.message}`;
}

function diagnosticsText(diagnostics) {
  if (diagnostics.length === 0) return 'No diagnostics.';
  return diagnostics.map((diagnostic) => formatDiagnostic(diagnostic)).join('\n');
}

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

/**
 * Surveys the project: components, routes, API routes, document shell,
 * build output, adapters, and the version contract.
 */
async function projectOverviewHandler(args, { root }) {
  const input = resolveInputDirectory(root, args.inputDirectory);
  const components = [];
  // The author error page (milestone 27): `<input>/Error.wizz`, or null.
  let errorPage = null;
  let discoveryError;
  try {
    for (const inputPath of discoverWizzFiles(input.absolutePath)) {
      const file = toPosixPath(path.relative(input.absolutePath, inputPath));
      if (isErrorPagePath(input.absolutePath, inputPath)) errorPage = file;
      components.push({
        file,
        route: getRoutePath(input.absolutePath, inputPath)
      });
    }
  } catch (error) {
    discoveryError = error.message;
  }
  let apiRoutes = [];
  try {
    // The build's own convention: API handlers live below <input>/server/api.
    apiRoutes = [...discoverApiRoutes(path.join(input.absolutePath, 'server', 'api')).values()]
      .map((route) => ({
        routePath: route.routePath,
        filePath: toPosixPath(path.relative(input.absolutePath, route.modulePath))
      }));
  } catch (error) {
    discoveryError = discoveryError ? `${discoveryError}; ${error.message}` : error.message;
  }
  // Milestone 27 step 2: public/ beside the shell the build locates, with
  // the files a build would copy, the entries it would skip, and the files it
  // would refuse (any refusal fails the build). null when there is no such
  // directory.
  let publicFiles = null;
  try {
    const publicDirectory = findPublicDirectory(findDocumentShell(input.absolutePath));
    if (publicDirectory && fs.existsSync(publicDirectory) && fs.statSync(publicDirectory).isDirectory()) {
      const listing = listPublicFiles(publicDirectory);
      const owned = collectOwnedOutputPaths(input.absolutePath);
      publicFiles = {
        directory: toPosixPath(path.relative(root, publicDirectory)),
        files: listing.files.map((file) => file.relativePath),
        skipped: listing.skipped.map((entry) => ({ file: entry.relativePath, reason: entry.reason })),
        refused: listing.files
          .map((file) => ({ file: file.relativePath, reason: publicPathRefusal(file.relativePath, owned) }))
          .filter((entry) => entry.reason !== null)
      };
    }
  } catch (error) {
    discoveryError = discoveryError ? `${discoveryError}; ${error.message}` : error.message;
  }
  const overview = {
    root,
    inputDirectory: input.relativePosix,
    versions: { ...VERSIONS },
    documentShell: fs.existsSync(path.join(root, 'index.html')),
    distPresent: fs.existsSync(path.join(root, DEFAULT_OUTPUT_DIRECTORY)) &&
      fs.statSync(path.join(root, DEFAULT_OUTPUT_DIRECTORY)).isDirectory(),
    adapters: [...KNOWN_ADAPTERS],
    components,
    apiRoutes,
    errorPage,
    publicFiles,
    templateLimits: templateLimitsStructured(),
    ...(discoveryError ? { discoveryError } : {})
  };
  const routed = components.filter((component) => component.route !== null);
  const text = [
    `Wizz ${overview.versions.compiler} (syntax ${overview.versions.syntax}, output ${overview.versions.output})`,
    `Components: ${components.length} (${routed.length} routed: ${routed.map((component) => component.route).join(', ') || 'none'})`,
    `API routes: ${apiRoutes.map((route) => route.routePath).join(', ') || 'none'}`,
    `Error page: ${errorPage ? `${input.relativePosix}/${errorPage} (404 and 500 responses)` : 'none (unknown paths get the shell with 200)'}`,
    `Public files: ${publicFiles
      ? `${publicFiles.directory}/ (${publicFiles.files.length} file${publicFiles.files.length === 1 ? '' : 's'}${publicFiles.refused.length > 0
        // Any refusal fails the build and copies no public file at all.
        ? `; ${publicFiles.refused.length} refused, so the build fails and copies none: ${publicFiles.refused.map((entry) => entry.file).join(', ')}`
        : ', copied to the dist root as is'})`
      : 'none (add a public/ directory beside index.html)'}`,
    `Document shell (index.html): ${overview.documentShell ? 'present' : 'missing'}`,
    `dist/ build output: ${overview.distPresent ? 'present' : 'absent'}`,
    `Known adapters: ${overview.adapters.join(', ')}`,
    ...(discoveryError ? [`Discovery error: ${discoveryError}`] : []),
    // The limits travel with the overview because it is the first tool an
    // agent calls: knowing them before the first write avoids redesigns.
    'Template language limits (full contract: language_contract):',
    ...TEMPLATE_LIMITS.map((row) => `- ${row.area}: ${row.limit} Instead: ${row.workaround}`)
  ].join('\n');
  return { text, structured: overview };
}

/**
 * Compiles a component — from disk, from inline source, or every component
 * in the input directory — and returns the structured diagnostic records.
 * Client-target only by design: full server-eligibility analysis belongs to
 * the build tool, whose envelope reports eligibility per file.
 */
async function componentDiagnosticsHandler(args, { root }) {
  // Target selection: `all` excludes everything else; `source` compiles
  // inline text with an optional `path` label; a bare `path` compiles that
  // project file. The `path` key therefore doubles as a label, not a second
  // target.
  if (args.all !== undefined && (args.path !== undefined || args.source !== undefined)) {
    throw new ToolExecutionError('The all option excludes path and source.');
  }
  if (args.all === undefined && args.source === undefined && args.path === undefined) {
    throw new ToolExecutionError('Provide exactly one of path, source, or all.');
  }

  if (args.all !== undefined) {
    if (args.all !== true) {
      throw new ToolExecutionError('The all option must be true when present.');
    }
    const input = resolveInputDirectory(root, args.inputDirectory);
    const files = [];
    let discoveryError;
    try {
      for (const inputPath of discoverWizzFiles(input.absolutePath)) {
        const relativePosix = toPosixPath(path.relative(input.absolutePath, inputPath));
        let source;
        try {
          source = fs.readFileSync(inputPath, 'utf8');
        } catch (error) {
          files.push({
            file: relativePosix,
            ok: false,
            diagnostics: [{ code: null, severity: 'error', message: error.message, file: relativePosix, line: null, column: null }]
          });
          continue;
        }
        // The same compile cap as the write path: an oversized file is
        // reported as an error record instead of being compiled, so one
        // pathological file cannot turn this call into sustained CPU work
        // while the remaining files still get their diagnostics.
        if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
          files.push({
            file: relativePosix,
            ok: false,
            diagnostics: [{ code: null, severity: 'error', message: `Source exceeds the ${MAX_SOURCE_BYTES} byte compile limit; refusing to compile it in-process.`, file: relativePosix, line: null, column: null }]
          });
          continue;
        }
        const gate = compileGate(source, relativePosix);
        files.push({ file: relativePosix, ok: gate.ok, diagnostics: gate.diagnostics });
      }
    } catch (error) {
      discoveryError = error.message;
    }
    const ok = !discoveryError && files.every((entry) => entry.ok);
    const text = [
      `Compiled ${files.length} component(s) under ${input.relativePosix}: ${ok ? 'all clean' : `${files.filter((entry) => !entry.ok).length} with diagnostics`}${files.some((entry) => entry.diagnostics.some((diagnostic) => diagnostic.severity === 'warning')) ? '; some with warnings' : ''}`,
      ...(discoveryError ? [`Discovery error: ${discoveryError}`] : []),
      ...files.filter((entry) => entry.diagnostics.length > 0).map((entry) => `${entry.file}:\n${diagnosticsText(entry.diagnostics)}`)
    ].join('\n');
    return {
      text,
      structured: {
        target: 'all',
        inputDirectory: input.relativePosix,
        ok,
        files,
        ...(discoveryError ? { discoveryError } : {})
      }
    };
  }

  if (args.source !== undefined) {
    const source = args.source;
    if (typeof source !== 'string') {
      throw new ToolExecutionError('source must be a string.');
    }
    // The inline branch is the one path with no transport-side size bound
    // below the protocol's 2 MiB message cap, and it compiles synchronously
    // in this process on every call: enforce the same source cap as the
    // write tool before the parser ever sees the text.
    const sourceBytes = Buffer.byteLength(source, 'utf8');
    if (sourceBytes > MAX_SOURCE_BYTES) {
      throw new ToolExecutionError(`Inline source exceeds the ${MAX_SOURCE_BYTES} byte compile limit (${sourceBytes} bytes).`);
    }
    // An optional path label qualifies diagnostic locations; it is a label,
    // not a file read, so it is not path-guarded.
    const label = args.path === undefined ? 'inline.wizz' : requireString(args.path, 'path');
    const gate = compileGate(source, label);
    return {
      text: `${label}: ${diagnosticsSummary(gate.diagnostics)}\n${diagnosticsText(gate.diagnostics)}`,
      structured: { target: label, ok: gate.ok, diagnostics: gate.diagnostics }
    };
  }

  const guard = assertReadableComponentPath(root, requireString(args.path, 'path'));
  if (!guard.ok) throw new ToolExecutionError(guard.reason);
  if (!fs.existsSync(guard.absolutePath)) {
    throw new ToolExecutionError(`Component file not found: ${guard.relativePosix}`);
  }
  const source = fs.readFileSync(guard.absolutePath, 'utf8');
  // Same compile cap as `all` mode: an oversized file answers as an error
  // record rather than being compiled in-process.
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
    const diagnostics = [{ code: null, severity: 'error', message: `Source exceeds the ${MAX_SOURCE_BYTES} byte compile limit; refusing to compile it in-process.`, file: guard.relativePosix, line: null, column: null }];
    return {
      text: `${guard.relativePosix}: 1 diagnostic(s)\n${diagnosticsText(diagnostics)}`,
      structured: { target: guard.relativePosix, ok: false, diagnostics }
    };
  }
  const gate = compileGate(source, guard.relativePosix);
  return {
    text: `${guard.relativePosix}: ${diagnosticsSummary(gate.diagnostics)}\n${diagnosticsText(gate.diagnostics)}`,
    structured: { target: guard.relativePosix, ok: gate.ok, diagnostics: gate.diagnostics }
  };
}

/**
 * Runs the project build in-process with the machine-readable envelope.
 * Directories are project-scoped like every other path; the silent logger
 * keeps stdout (and the injected write stream) protocol-pure.
 */
async function buildProjectHandler(args, { root }) {
  const input = resolveInputDirectory(root, args.inputDirectory);
  const outputDirectory = optionalString(args.outputDirectory, DEFAULT_OUTPUT_DIRECTORY, 'outputDirectory');
  const output = resolveInsideRoot(root, outputDirectory);
  if (!output.ok) throw new ToolExecutionError(output.reason);
  const inputReal = realpathInsideRoot(root, input.absolutePath);
  if (!inputReal.ok) throw new ToolExecutionError(inputReal.reason);
  const outputReal = realpathInsideRoot(root, output.absolutePath);
  if (!outputReal.ok) throw new ToolExecutionError(outputReal.reason);
  if (output.absolutePath === input.absolutePath) {
    throw new ToolExecutionError('Input and output directories must be different.');
  }
  let adapter = null;
  if (args.adapter !== undefined) {
    if (typeof args.adapter !== 'string' || !KNOWN_ADAPTERS.includes(args.adapter)) {
      throw new ToolExecutionError(`Unknown adapter '${args.adapter}'. Known adapters: ${KNOWN_ADAPTERS.join(', ')}.`);
    }
    adapter = args.adapter;
  }
  if (args.compact !== undefined && typeof args.compact !== 'boolean') {
    throw new ToolExecutionError('compact must be a boolean.');
  }
  const compact = args.compact === true;
  const result = buildProject(input.absolutePath, output.absolutePath, { log() {}, error() {} }, {
    json: true,
    ...(adapter ? { adapter } : {}),
    ...(compact ? { compact } : {})
  });
  const structured = {
    format: BUILD_DIAGNOSTICS_FORMAT,
    ok: result.ok,
    compiledCount: result.compiledCount,
    failedCount: result.failedCount,
    diagnostics: result.diagnostics,
    files: result.files,
    ...(adapter ? { adapter } : {}),
    ...(compact ? { compact: true } : {})
  };
  const text = [
    `Build ${result.ok ? 'succeeded' : 'failed'}: ${result.compiledCount} compiled, ${result.failedCount} failed.`,
    diagnosticsText(result.diagnostics),
    `Output: ${output.relativePosix}/`
  ].join('\n');
  return { text, structured };
}

/**
 * The template language's current limits, each with how it fails and the
 * pattern that works today. This table is the single source for the
 * language_contract and project_overview tools and for the README's
 * "Template Language at a Glance" table (a test renders it with
 * templateLimitsMarkdown() and requires the README to contain the result
 * verbatim), so the three cannot drift. Every row was verified against the
 * compiler: a row that names a code is a compile error; "Silent" means the
 * source compiles but the DOM does not do what a JS-literate author expects.
 */
const TEMPLATE_LIMITS = Object.freeze([
  {
    area: 'Expressions `{...}`',
    supported: 'Identifiers, member access (`a.b`), number (`1`, `1.5`), string, `true`/`false`/`null` literals, `+ - * /`, `=== !== < > <= >=`, `&&`/`||`, unary `!`/`-`, the conditional `a ? b : c`, calls of a function or method (`plural(n)`, `name.trim()`), and parentheses.',
    limit: 'No indexing (`a[0]`), `==`/`!=`, `??`, `?.`, `++`/`--`, template literals, array/object literals, arrow functions, or calling a call result (`f()()`). A call updates only when a reactive name it is given changes: a function reading state internally is not tracked. `eval`, `Function`, `constructor`, `__proto__`, and the timers cannot appear in an expression that calls.',
    failure: 'Excluded forms: compile error (WIZZ-P033); state read inside a called function: silent',
    workaround: 'Pass the state a function needs as arguments: `{plural(entries.length)}`, not `{plural()}`. For anything outside the grammar, compute the value in a script handler into a reactive `let` and render `{label}`.'
  },
  {
    area: '`{#if}`',
    supported: '`{#if cond}...{:else}...{/if}`, nesting, events, lists, and components inside branches. The test is re-evaluated whenever a reactive `let` or prop it reads changes, and the branch is replaced: the old one leaves the DOM with its listeners and child components, and the new one is built from current state.',
    limit: 'No `{:else if}`. A test that reads only `const` values is evaluated once, at mount. A replaced branch is rebuilt, so DOM state inside it (typed input text, scroll position, a child component\'s own state) is not kept.',
    failure: '`{:else if}`: compile error (WIZZ-P033); `const` test and lost branch state: silent',
    workaround: 'Chain conditions by nesting `{#if}` inside `{:else}`. Keep state that must survive a hidden branch in a script `let`, or keep the element mounted and toggle it with `hidden={flag}`.'
  },
  {
    area: '`{#each}` collection',
    supported: 'A top-level `let` array named directly (`items`) or through a member path (`store.items`; inside a row, the item variable too: `{#each group.tags as tag}`), keyed `(item.id)` or keyless. A member-path list re-renders when its root name is assigned.',
    limit: 'No index alias (`item, i`) and no computed collection (`items[0]`, `items.filter(f)`). A `const` collection renders once. An in-place method (`items.push(x)`) changes the array without an update until the name is assigned.',
    failure: 'Syntax: WIZZ-P002; `const`: silent; an in-place call with no later assignment in its function: warning WIZZ-G027',
    workaround: 'Assign after mutating, `items.push(x); items = items;` (the assignment is the trigger, not a new reference; in-place-changed items re-render too), or assign a copy: `items = [...items, x]`. Store any index or flag you need on the items themselves.'
  },
  {
    area: '`{#each}` body',
    supported: 'Exactly one root per item: a native element or a component tag (`<TodoItem todo={todo} />`), and components anywhere inside the item element. Text, dynamic attributes, component props, and nested blocks update when the collection is assigned. `{#if}` and `{#each}` blocks nest at any depth inside the item, with the item variable in scope for their tests and collections; a closed branch or removed row releases everything it created. Each row gets its own component instance: it mounts with the item, is destroyed with it, and keeps its own state when a keyed item moves (keyless rows reuse instances by position). `on:` handlers anywhere in the item run with the item variable in scope (`on:click={() => remove(item.id)}`); they attach per item and detach when the item is removed.',
    limit: 'One root only (WIZZ-G003), so a block cannot be the item root; the block must sit inside a native element. A row re-renders only when the collection is assigned, so a row prop, text, or nested `{#if}` test that reads other state (`selected={current}`, `{#if editing === item.id}`) keeps its old value until then. A handler expression is evaluated once per item, so `on:click={makeHandler(item)}` keeps the handler built from the item\'s first value.',
    failure: 'Compile error; a stale `makeHandler(item)` or outer-state read: silent',
    workaround: 'Assign the collection after changing state its rows read (`editing = id; items = items;`). Write per-row handlers as inline arrows, which read the item when they run: `on:click={() => pick(item.id)}`. Pass row components the item and a stable callback (`<TodoItem todo={todo} onRemove={remove} />`, the child calls `onRemove(todo.id)`). Arrows are not valid in props (`onRemove={() => remove(todo.id)}` is WIZZ-P032), and a prop that calls a function returning a new one (`onRemove={makeRemover(todo.id)}`) is a new value on every list update, which re-renders its row. Put per-row flags and variants (`selected`, a class suffix) on the items themselves.'
  },
  {
    area: 'Dynamic attributes',
    supported: '`name={expr}` updates reactively; `value`, `checked`, and `disabled` are set as DOM properties. HTML boolean attributes (`hidden`, `required`, `readonly`, `open`, `inert`, `multiple`, ...) are present when the value is truthy and removed when it is falsy, so `hidden={false}` shows the element. Any other attribute is removed when the value is `null` or `undefined`.',
    limit: 'Outside the boolean list, `false` renders the string `"false"` rather than removing the attribute, because `aria-*`, `draggable`, and `spellcheck` give `"false"` its own meaning.',
    failure: 'Silent',
    workaround: 'Hold `null` in state to drop a non-boolean attribute (`let tip = null;` with `title={tip}`).'
  },
  {
    area: 'Quoted attribute values',
    supported: 'Static text: `class="card"`.',
    limit: 'Braces inside quotes are not interpolated, so `class="card {kind}"` is rejected instead of rendering literal text. Braces that hold no expression (`data-x=\'{"a":1}\'`) stay literal.',
    failure: 'Compile error (WIZZ-P055)',
    workaround: 'Use one expression for the whole value: `class={\'card \' + kind}`.'
  },
  {
    area: 'Event handlers',
    supported: '`on:<event>={handler}` with a named script function or an inline arrow; assignments inside inline arrows update the DOM, parenthesized or not (`on:input={(e) => (name = e.target.value)}`).',
    limit: 'An assignment nested inside an expression (`ok ? a = 1 : 0`, `g(a = 1)`, an unbraced `if (x) a = 1`), in a handler or in the script, does not schedule an update.',
    failure: 'Compiles with warning WIZZ-G026 (build output, MCP diagnostics, `compile().warnings`)',
    workaround: 'Write each mutation as its own statement (`a = 1; g(a);`, `if (x) { a = 1; }`), or move the logic into a named function.'
  },
  {
    area: 'Bindings',
    supported: '`bind:value={name}` on `<input>`, `<textarea>`, and `<select>`, and `bind:checked={done}` on `<input type="checkbox">`, two-way with a top-level `let` (persistent state included). `type="number"`/`"range"` inputs bind numbers, with an empty field as `null`.',
    limit: 'No `bind:group`, `bind:this`, or other properties; no member targets (`user.name`), props, or `const`s; not on component tags or inside `{#each}` bodies; a bound `<input>` needs a static `type`; no explicit `value`/`checked` beside the binding.',
    failure: 'Compile error (WIZZ-P062, WIZZ-P063, WIZZ-P064)',
    workaround: 'Pair `value={...}` with an `on:input` handler for anything a binding does not cover, such as a per-row field: `on:input={(e) => rename(item.id, e.target.value)}`.'
  },
  {
    area: 'Component tags',
    supported: 'Default `.wizz` imports rendered inside a native element, as an `{#each}` item, or as the template root (`<Card title={t} />`; a page whose root is `<Layout title="Home">…</Layout>`); attributes, including functions, pass as props. Content between `<Card>` and `</Card>` renders where the child places `<wizz:slot />`, in the parent\'s scope: it reads the parent\'s state, runs the parent\'s handlers, and updates with the parent. `<wizz:slot>fallback</wizz:slot>` renders when the parent passes nothing (whitespace counts as nothing).',
    limit: 'One default slot per component: no named slots and no slot props (a second `<wizz:slot>` is WIZZ-P065, attributes on it WIZZ-P066), and no `<wizz:slot>` at the template root or inside an `{#each}` body (WIZZ-P067). Content passed to a child without a `<wizz:slot>` is not rendered. No `on:` directives on component tags (WIZZ-G011). A component whose root is a component tag owns no element of its own: its `<wizz:style>` reaches only the content it passes, never the child\'s root.',
    failure: 'Compile error; content passed to a slot-less child: silent',
    workaround: 'Pass callbacks as props (`onSelect={select}`) instead of `on:`. To hand the child more than one region, pass the extra pieces as props (strings or values), or split the child into components the parent composes.'
  }
].map((row) => Object.freeze(row)));

/** Renders TEMPLATE_LIMITS as the GitHub-flavored table the README embeds. */
function templateLimitsMarkdown() {
  // A literal pipe would split a table cell, so escape it everywhere.
  const cell = (value) => value.replace(/\|/g, '\\|');
  return [
    '| Area | Supported | Current limit | How it fails | Working pattern |',
    '| --- | --- | --- | --- | --- |',
    ...TEMPLATE_LIMITS.map((row) => `| ${[row.area, row.supported, row.limit, row.failure, row.workaround].map(cell).join(' | ')} |`)
  ].join('\n');
}

/** Renders TEMPLATE_LIMITS as plain text for the tool responses. */
function templateLimitsText() {
  return TEMPLATE_LIMITS.map((row) => [
    `- ${row.area}`,
    `  Supported: ${row.supported}`,
    `  Limit: ${row.limit}`,
    `  Fails as: ${row.failure}`,
    `  Instead: ${row.workaround}`
  ].join('\n')).join('\n');
}

function templateLimitsStructured() {
  return TEMPLATE_LIMITS.map((row) => ({ ...row }));
}

/**
 * The component language contract: what a .wizz file may contain, the
 * lifecycle hooks, and where the stable diagnostic codes live. The content
 * is an inline string — it ships in the CLI tarball by construction, needs
 * no file resolution, and its tests pin the version triple so a version
 * bump cannot silently desync the documentation from the compiler.
 */
function languageContractHandler() {
  return {
    text: `Wizz component language contract (compiler ${VERSIONS.compiler}, syntax ${VERSIONS.syntax}, output ${VERSIONS.output})

A .wizz component has a template and an optional <script> block. The template
must contain exactly one root: a native element or a component tag. Top-level optional blocks: <wizz:style>
(one, raw CSS, scoped per component) and <wizz:head> (one; only <title>,
<meta>, and <link> children).

Script boundary (inside <script>):
- let declarations are reactive state: template expressions update when a
  handler mutates them (batched, applied on the next microtask). Only an
  assignment that is a statement of its own schedules the update; one nested
  in an expression (g(count = 1), an unbraced if body) compiles with
  warning WIZZ-G026.
- Assignment is the only trigger, and there is no identity check: a
  self-assignment re-renders. Mutate an array in place, then assign it:
  items.push(x); items = items; (or assign a copy: items = [...items, x]).
  Keyed and keyless lists re-run each item's update, so items changed in
  place re-render. A member write (user.name = x; items[0] = y;) schedules
  the update for the root name. An in-place array method call (push, pop,
  shift, unshift, splice, sort, reverse, fill, copyWithin) in a function
  with no later assignment of that name compiles with warning WIZZ-G027;
  aliases (const a = items; a.push(x)) and Map/Set methods are not detected.
- export let declares a prop the parent passes as an attribute on the
  component tag; props are reactive and read-only in the child. A bare
  declaration defaults to undefined.
- let initialized with persist(key, default) survives refreshes and stays
  reactive across browser tabs via localStorage; only a top-level let may
  use it.
- Named functions are handlers; onMount(fn) and onDestroy(fn) register
  lifecycle hooks (no import needed). onMount runs after the component is
  attached and its children mounted; onDestroy runs before teardown.
  Assignments inside statement-level hook callbacks are reactive.
- Ordinary names are free at the top level of a script, including target,
  props, state, update, and value. Reserved there (WIZZ-G025): names starting
  with __wizz, onMount, onDestroy, document, console, queueMicrotask, Array,
  Error, JSON, Map, Object, Set, and String. Inside a function or block any
  name is allowed. Generated names are private: a script cannot read them.

Template expressions ({...}) use a safe subset: identifiers, member access,
number, string, true/false/null literals, + - * /, strict equality (===)
and !==, < > <= >=, && ||, unary ! and -, the conditional a ? b : c,
calls of a function or method (plural(n)), and parentheses — no
arbitrary JS. A call re-renders only when a reactive name passed to it
changes. Text output escapes &, <, >; attribute values
additionally escape ".

Directives:
- on:<event>={handler} — native browser event names; client-only.
  on:input={(e) => (name = e.target.value)} updates the DOM.
- bind:value={name} on <input>, <textarea>, <select>, and
  bind:checked={done} on <input type="checkbox"> — two-way with a top-level
  let; number and range inputs bind numbers (empty field: null). Not on
  component tags or inside {#each} bodies (compile errors).
- {#if condition} ... {:else} ... {/if} — the branch is replaced when a
  reactive let or prop the condition reads changes.
- {#each items as item (item.id)} ... {/each} — keyed, or keyless for
  positional identity. The collection is a reactive let or a member path
  (store.items; inside a row, row.cells), and the block must sit inside a
  native element. The body must contain exactly one
  root: a native element or a component tag. Inside that root, {#if} and
  {#each} nest at any depth and see the item variable. on: handlers inside
  the body see the item variable: on:click={() => remove(item.id)}. A row,
  and every block nested in it, updates only when the collection is
  assigned.

Components:
- Import a component with a default import from a .wizz path and render it
  inside a native element (<Counter />), as an {#each} item
  (<TodoItem todo={todo} onRemove={remove} />), or as the template root
  (<Layout title="Home">...</Layout>), where the child's root element is
  this component's root. Each row owns its own
  instance: destroyed with its item, kept (with its state) when a keyed item
  moves. Attributes pass as props; event directives are not allowed on
  component tags. Import-shaped lines inside strings, template literals,
  and comments are not imports, and importing one name twice is WIZZ-P068.
- Default slot: content between <Card> and </Card> renders where Card's
  template places <wizz:slot />, compiled in the parent's scope (parent
  state, handlers, and updates). <wizz:slot>fallback</wizz:slot> renders
  when the parent passes no content. One slot per component, no attributes,
  not at the template root or inside an {#each} body.

Warnings (compile().warnings, build output, component_diagnostics records
with severity "warning") never fail a compile.

Stable diagnostics: every author-facing compile failure carries a code —
WIZZ-P### (parse stage) or WIZZ-G### (generate stage; the WIZZ-A### analyzer
namespace is reserved and empty). The catalog in src/compiler/diagnostics.js
is the single source of truth; tooling switches on codes without parsing
prose. See the component_diagnostics tool for structured records.

Template language at a glance — current limits and working patterns. Design
around these before writing a component; rows marked silent compile cleanly
but do not update the DOM:
${templateLimitsText()}`,
    structured: { versions: { ...VERSIONS }, templateLimits: templateLimitsStructured() }
  };
}

/**
 * The development and deployment workflow: the real commands, their
 * defaults, and the secrets rule.
 */
function devWorkflowHandler() {
  return {
    text: `Wizz development and deployment workflow

wizz init [directory] [--force] [--sample | --bare]
    Scaffold a starter project: the full sample (index.html shell, App.css,
    src/App.wizz, pages, components, a server API handler) or the bare
    canonical shape (--bare: README.md, stylesheet-free index.html,
    placeholder src/App.wizz). Prompts on a TTY; defaults to --sample
    without a TTY. Existing files are never overwritten.

wizz dev [--port <n>] [--host <addr>]
    Build src into dist, serve at http://127.0.0.1:3000 (or --port), watch
    .wizz sources, and live-reload connected tabs over a dev-only SSE
    channel (/_wizz/reload). Requires an index.html document shell in the
    project directory and fails cleanly when the port is taken. Server-
    renderable routes receive the shell with rendered markup inside the
    mount point plus the serialized state script, and the router hydrates
    it. Missing assets return 404; /server/** is never served as static
    files. The server has no authentication or TLS, so it binds to
    127.0.0.1 (loopback) by default; HOST=<addr> or --host <addr> opts the
    bind out of loopback for remote development.

wizz build [input-directory] [output-directory] [--json] [--adapter node] [--compact]
    Compile src into dist (defaults), preserving paths. Writes
    dist/package.json ({"type":"module"}), extracts scoped styles into
    dist/wizz.css, and writes the route and API manifests. --json prints the
    machine-parsable wizz-build-diagnostics@1 envelope; --adapter node
    additionally emits dist/server.mjs. --compact strips comments and
    insignificant whitespace from every emitted module, stylesheet, the
    shell, and server.mjs, and writes no source maps (rebuild without it to
    debug); authored API handlers are copied unchanged. Compact modules also
    omit the [wizz] development warnings (duplicate <title>, hydration
    mismatch) and head source locations; behavior is unchanged, and the
    runtime's "[wizz] Route failed:" report and server logs stay.

Deploying (node adapter): deploy the dist/ directory and run
    node dist/server.mjs        # serves http://localhost:8080
    PORT=3000 node dist/server.mjs
The host serves traversal-guarded static files, server-renders the route
manifest, runs /api/** handlers behind the same request context as wizz
dev, and never serves /server/**. Secrets load from a .env.server in the
directory the host is started in (real environment values are never
overridden) — secret files live in the project root, never in src/.

Error page: an optional src/Error.wizz (beside App.wizz, never a route)
receives export let status and export let message. wizz dev and the node
adapter answer an extensionless path that matches no page with 404 and the
rendered page (status 404, "Page not found"), and a request that fails
outright with 500 ("Something went wrong"). The message is fixed per status
and never carries error detail, which goes to the server log. The client
router mounts the page for an unmatched path and when a route fails to load.
A page whose server render throws still gets the shell with 200. Without
Error.wizz, unknown paths get the shell with 200 and a bare "Not found".

Static files: a public/ directory beside index.html is copied into the dist
root byte for byte (also under --compact), so public/favicon.svg is served
at /favicon.svg. wizz dev serves it from source, so edits show on the next
request. Dotfiles and dot-directories are never copied or served, and a
symlink leaving public/ or pointing at a dot entry is skipped with a note. A
public path the build writes or reserves, as a file or a directory
(index.html, App.css, wizz.css, package.json, server.mjs, runtime, components,
pages, api, _wizz, server, a compiled module or map, a directory modules are
written into, or a page route), fails the build, naming both paths, and no
public file is copied. Deleting a public file does not remove its old copy
from dist/; clean dist/ to drop it.

Server API routes: place handlers below src/server/api/*.js. Each handler
exports a function receiving a frozen request context and returns the
response shape wizz dev and the node adapter share. A route collision fails
the build and routes nothing rather than guessing.

wizz update
    Fetch the latest release and swap the managed installation in place.
    When developing Wizz itself, reinstall the working tree with
    ./scripts/install-cli.sh --local after compiler/runtime/CLI changes.

wizz --version
    Print the version triple: wizz <compiler> (compiler <c>, syntax <s>,
    output <o>).`
  };
}

/**
 * Creates or updates a .wizz component inside the project. The full gate
 * chain runs before any write: write permission, size, path guards,
 * scaffold check, compile gate, overwrite coherence — a refusal leaves the
 * file byte-identical.
 */
async function createOrUpdateComponentHandler(args, { root, allowWrite }) {
  if (!allowWrite) {
    throw new ToolExecutionError('Writes are disabled. Start the server with `wizz mcp --allow-write` to enable component writes.');
  }
  const relativePath = requireString(args.path, 'path');
  const source = args.source;
  if (typeof source !== 'string' || source === '') {
    throw new ToolExecutionError('source must be a non-empty string.');
  }
  if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') {
    throw new ToolExecutionError('overwrite must be a boolean.');
  }
  const overwrite = args.overwrite === true;

  const guard = assertWritableComponentPath(root, relativePath, source);
  if (!guard.ok) return refusalResult('path-refused', relativePath, guard.reason);

  if (!looksLikeWizzProject(root)) {
    return refusalResult(
      'no-project',
      relativePath,
      'This does not look like a Wizz project (no index.html document shell and no src directory). Run `wizz init <directory>` first.'
    );
  }

  // The compile gate runs before the existence check so a refused write is
  // indistinguishable from a refused create: diagnostics first, disk never.
  const gate = compileGate(source, guard.relativePosix);
  if (!gate.ok) {
    return {
      isError: true,
      text: `Refusing to write ${guard.relativePosix}: the proposed source does not compile (${gate.diagnostics.length} diagnostic(s)).\n${diagnosticsText(gate.diagnostics)}`,
      structured: {
        ok: false,
        refused: 'compile-gate',
        file: guard.relativePosix,
        diagnostics: gate.diagnostics
      }
    };
  }

  const exists = fs.existsSync(guard.absolutePath);
  if (exists && !overwrite) {
    return refusalResult(
      'exists',
      relativePath,
      `${guard.relativePosix} already exists. Pass overwrite: true to replace it.`
    );
  }
  if (!exists && overwrite) {
    return refusalResult(
      'missing-file',
      relativePath,
      `${guard.relativePosix} does not exist, so there is nothing to overwrite. Call again without overwrite.`
    );
  }

  // The write itself is race-hardened: the guard's containment checks and
  // this write are not atomic, so the target is opened with O_NOFOLLOW and
  // the parent directory is re-verified against its realpath immediately
  // before and after the open — a planted ancestor symlink cannot redirect
  // agent-controlled bytes out of the root. See writeComponentFile.
  fs.mkdirSync(path.dirname(guard.absolutePath), { recursive: true });
  const parentGuard = realpathInsideRoot(root, path.dirname(guard.absolutePath));
  if (!parentGuard.ok) {
    return refusalResult('path-refused', relativePath, parentGuard.reason);
  }
  const write = writeComponentFile(guard.absolutePath, source, parentGuard.realPath);
  if (!write.ok) {
    return refusalResult('path-refused', relativePath, write.reason);
  }
  const action = exists ? 'updated' : 'created';
  // The write succeeded; warnings (never errors, the gate refused those)
  // ride along so the agent sees an untracked assignment immediately.
  return {
    text: `${action === 'created' ? 'Created' : 'Updated'} ${guard.relativePosix}.${gate.diagnostics.length > 0 ? `\n${diagnosticsText(gate.diagnostics)}` : ''}`,
    structured: { action, file: guard.relativePosix, diagnostics: gate.diagnostics }
  };
}

function refusalResult(refused, file, message) {
  return {
    isError: true,
    text: message,
    structured: { ok: false, refused, file, diagnostics: [] }
  };
}

// ---------------------------------------------------------------------------
// Tool descriptors and registry
// ---------------------------------------------------------------------------

const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'project_overview',
    title: 'Wizz project overview',
    description: 'Survey a Wizz application: its .wizz components and routes, server API routes, document shell, build output presence, known adapters, and the compiler version contract.',
    inputSchema: {
      type: 'object',
      properties: {
        inputDirectory: { type: 'string', description: 'Source directory relative to the project root. Default "src".' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'component_diagnostics',
    title: 'Wizz component diagnostics',
    description: 'Compile a .wizz component and return structured WIZZ-P/WIZZ-G diagnostic records without writing anything. Targets exactly one of: a project file (path), inline source text (source, with an optional path label), or every component under the input directory (all).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Component file relative to the project root (.wizz).' },
        source: { type: 'string', description: 'Compile this source text instead of reading a file; pair with path to label diagnostic locations.' },
        all: { type: 'boolean', description: 'Compile every .wizz file under inputDirectory.' },
        inputDirectory: { type: 'string', description: 'Source directory relative to the project root, used with all. Default "src".' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'build_project',
    title: 'Wizz project build',
    description: 'Run the project build (the wizz build equivalent) in-process and return the machine-readable wizz-build-diagnostics@1 envelope: ok, per-file diagnostics, compiled/failed counts, and the files manifest with server-renderability.',
    inputSchema: {
      type: 'object',
      properties: {
        inputDirectory: { type: 'string', description: 'Source directory relative to the project root. Default "src".' },
        outputDirectory: { type: 'string', description: 'Output directory relative to the project root. Default "dist".' },
        adapter: { type: 'string', enum: ['node'], description: 'Also generate the node adapter host (dist/server.mjs).' },
        compact: { type: 'boolean', description: 'Compact every emitted artifact for production and write no source maps (wizz build --compact).' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'language_contract',
    title: 'Wizz language contract',
    description: 'The .wizz component language contract: file structure, reactive script boundary, template expressions, directives, component imports and props, the version triple, and the stable diagnostic code catalog. Read this before authoring or editing a component.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'dev_workflow',
    title: 'Wizz development workflow',
    description: 'The development and deployment workflow: wizz init/dev/build, the node adapter deploy recipe, server API routes and the .env.server secrets rule, and the managed-install update flow.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'create_or_update_component',
    title: 'Create or update a Wizz component',
    description: 'Create or update a .wizz component inside the project. The proposed source is compiled first and the write is refused with the diagnostic records echoed when it does not compile. Requires the server to run with --allow-write; targets are confined to the project root and may not reach managed trees.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file relative to the project root. Must end in .wizz.' },
        source: { type: 'string', description: 'The complete component source to write.' },
        overwrite: { type: 'boolean', description: 'Allow replacing an existing file. Default false.' }
      },
      required: ['path', 'source'],
      additionalProperties: false
    }
  }
]);

function createToolRegistry({ root, allowWrite }) {
  if (typeof root !== 'string' || root === '') {
    throw new TypeError('The tool registry requires a project root string.');
  }
  const resolvedRoot = path.resolve(root);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Project root does not exist or is not a directory: ${resolvedRoot}`);
  }
  const context = { root: resolvedRoot, allowWrite: allowWrite === true };
  const handlers = {
    project_overview: projectOverviewHandler,
    component_diagnostics: componentDiagnosticsHandler,
    build_project: buildProjectHandler,
    language_contract: languageContractHandler,
    dev_workflow: devWorkflowHandler,
    create_or_update_component: createOrUpdateComponentHandler
  };
  return {
    list() {
      return TOOL_DEFINITIONS.map((definition) => ({
        name: definition.name,
        title: definition.title,
        description: definition.description,
        inputSchema: definition.inputSchema
      }));
    },
    has(name) {
      return Object.prototype.hasOwnProperty.call(handlers, name);
    },
    call(name, args) {
      const handler = handlers[name];
      if (!handler) {
        throw new TypeError(`Unknown tool: ${name}`);
      }
      return handler(args, context);
    }
  };
}

module.exports = {
  DEFAULT_INPUT_DIRECTORY,
  DEFAULT_OUTPUT_DIRECTORY,
  MAX_SOURCE_BYTES,
  TEMPLATE_LIMITS,
  WRITE_DENIED_ROOT_DIRECTORIES,
  TOOL_DEFINITIONS,
  ToolExecutionError,
  assertReadableComponentPath,
  assertWritableComponentPath,
  compileGate,
  createToolRegistry,
  looksLikeWizzProject,
  realpathInsideRoot,
  resolveInsideRoot,
  templateLimitsMarkdown,
  writeComponentFile
};