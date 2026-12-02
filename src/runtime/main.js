import { createRouter } from './router.js';
import { pageModules, errorModule } from './routes.js';

const target = document.getElementById('app');

if (!target) {
  throw new Error('Wizz could not find mount target "#app".');
}

const routes = Object.fromEntries(
  pageModules.map(({ routePath, modulePath }) => [routePath, () => import(modulePath)])
);

// Server-renderable pages ship a hydratable client build; the router uses it
// on the first render to adopt the markup the dev server delivered instead
// of mounting a second root beside it.
const hydratableRoutes = Object.fromEntries(
  pageModules
    .filter(({ hydratableModulePath }) => hydratableModulePath)
    .map(({ routePath, hydratableModulePath }) => [routePath, () => import(hydratableModulePath)])
);

// The optional author error page (src/Error.wizz): mounted for an unmatched
// path (404) and when a route fails to load or mount (500).
const errorPage = errorModule
  ? {
      load: () => import(errorModule.modulePath),
      loadHydratable: errorModule.hydratableModulePath ? () => import(errorModule.hydratableModulePath) : null
    }
  : null;

// A route that fails to load or mount is handled by the router (the error
// page shows); the failure is still reported for debugging.
const router = createRouter({
  routes,
  hydratableRoutes,
  errorPage,
  onError: (error) => console.error('[wizz] Route failed:', error),
  target,
  window,
  document
});
void router.render();
