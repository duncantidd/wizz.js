// Fixed props for the author error page (src/Error.wizz). The servers render
// it with the same values, so a delivered error page hydrates. The message
// never carries a failure's detail.
const ERROR_PAGE_PROPS = Object.freeze({
  404: Object.freeze({ status: 404, message: 'Page not found' }),
  500: Object.freeze({ status: 500, message: 'Something went wrong' })
});

export function createRouter({ routes, hydratableRoutes = {}, errorPage = null, onError = null, target, window, document }) {
  let currentComponent = null;
  let fallbackNode = null;
  // Only the first render can hydrate: the dev server delivers server markup
  // with a serialized state script for the initial document load, while later
  // navigations always mount fresh.
  let isFirstRender = true;
  // Renders are async and un-awaited, so a render whose import resolves after
  // a newer render started must not touch the DOM. Each render captures a
  // monotonic token and abandons itself if a newer render superseded it.
  let renderSequence = 0;

  function clearCurrentView() {
    if (currentComponent) {
      currentComponent.destroy();
      currentComponent = null;
    }

    if (fallbackNode) {
      target.removeChild(fallbackNode);
      fallbackNode = null;
    }
  }

  function clearTarget() {
    for (const node of [...target.childNodes]) {
      target.removeChild(node);
    }
  }

  // Reads the serialized initial state the dev server places beside the mount
  // point and removes the script, whose payload is consumed by this read.
  // Malformed payloads behave like an absent state so the route mounts fresh.
  function findInitialState() {
    const stateScript = document.querySelector('script[type="application/wizz-state"]');
    if (!stateScript) return null;

    let state = null;
    try {
      state = JSON.parse(stateScript.textContent);
    } catch {
      state = null;
    }
    stateScript.remove();
    return { state };
  }

  // The bare fallback when the project has no error page, or the error page
  // itself fails: a <main> carrying fixed text through textContent.
  function renderFallback(status) {
    fallbackNode = document.createElement('main');
    fallbackNode.textContent = status === 404 ? 'Not found' : 'Something went wrong';
    target.appendChild(fallbackNode);
  }

  function reportError(error) {
    if (typeof onError !== 'function') return;
    try {
      onError(error);
    } catch {
      // A failing reporter must not turn a handled failure into an unhandled one.
    }
  }

  // Mounts the error page for a status, hydrating the delivered markup on the
  // first render when the server sent it. Never retried: if the error page
  // fails to load or mount, the bare fallback shows instead.
  async function renderError(status, delivery, token) {
    const props = ERROR_PAGE_PROPS[status];

    if (!errorPage) {
      // A document delivered for a route the router cannot claim must not
      // keep its server markup beside the fallback message.
      if (delivery) clearTarget();
      renderFallback(status);
      return;
    }

    try {
      if (delivery && delivery.state !== null && typeof errorPage.loadHydratable === 'function') {
        try {
          const hydrateModule = await errorPage.loadHydratable();
          if (token !== renderSequence) return;
          if (hydrateModule && typeof hydrateModule.hydrateComponent === 'function') {
            currentComponent = hydrateModule.hydrateComponent(target, { ...props }, delivery.state);
            return;
          }
        } catch {
          // Adoption is best-effort, as for routes: fall through to a fresh
          // client mount.
          if (token !== renderSequence) return;
        }
      }

      const module = await errorPage.load();
      if (token !== renderSequence) return;
      // Delivered markup that was not adopted must not sit beside the mount.
      if (delivery) clearTarget();
      currentComponent = module.default(target, { ...props });
    } catch (error) {
      if (token !== renderSequence) return;
      reportError(error);
      currentComponent = null;
      clearTarget();
      renderFallback(status);
    }
  }

  async function render() {
    const isHydrationCandidate = isFirstRender;
    isFirstRender = false;
    const token = ++renderSequence;

    clearCurrentView();

    const pathname = window.location.pathname;
    const loadComponent = routes[pathname];
    if (!loadComponent) {
      await renderError(404, isHydrationCandidate ? findInitialState() : null, token);
      return;
    }

    try {
      if (isHydrationCandidate) {
        const delivery = findInitialState();
        const loadHydratable = hydratableRoutes[pathname];

        if (delivery && loadHydratable && delivery.state !== null) {
          try {
            const hydrateModule = await loadHydratable();
            if (token !== renderSequence) return;
            // Hydratable modules self-fallback: on any adoption mismatch they
            // warn once, clear the target, and remount internally.
            if (hydrateModule && typeof hydrateModule.hydrateComponent === 'function') {
              currentComponent = hydrateModule.hydrateComponent(target, {}, delivery.state);
              return;
            }
          } catch {
            // Adoption is best-effort: anything that fails below falls through
            // to a fresh client mount.
          }
        }

        // Server markup that will not be hydrated must be dropped before the
        // client mounts, or the fresh root would appear beside it.
        if (delivery) {
          if (token !== renderSequence) return;
          clearTarget();
        }
      }

      const module = await loadComponent();
      if (token !== renderSequence) return;
      currentComponent = module.default(target);
    } catch (error) {
      // A route module that fails to import (a stale chunk after a redeploy)
      // or whose mount throws shows the 500 error page instead of leaving an
      // unhandled rejection. Whatever a failed mount left behind is cleared.
      if (token !== renderSequence) return;
      reportError(error);
      currentComponent = null;
      clearTarget();
      await renderError(500, null, token);
    }
  }

  async function navigate(pathname) {
    window.history.pushState({}, '', pathname);
    await render();
  }

  function onPopState() {
    void render();
  }

  window.addEventListener('popstate', onPopState);

  return {
    destroy() {
      window.removeEventListener('popstate', onPopState);
      // Abandon any render still awaiting an import.
      renderSequence += 1;
      clearCurrentView();
    },
    navigate,
    render
  };
}
