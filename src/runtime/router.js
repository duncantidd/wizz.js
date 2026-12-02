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
      const component = currentComponent;
      currentComponent = null;
      try {
        component.destroy();
      } catch (error) {
        // A destroy that throws (an author onDestroy hook, say) is reported,
        // and whatever it left in the mount point is cleared, so the next
        // view never mounts beside half-torn-down markup.
        reportError(error);
        clearTarget();
      }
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

  // Removes the server-delivered head run (<!--wizz:head-start-->…
  // <!--wizz:head-end--> in document.head). A hydrating module consumes it
  // itself; when the router drops delivered markup without hydrating, the
  // run would otherwise stay beside the fresh mount's own head nodes. A
  // no-op when there is no run (it was consumed, or never delivered).
  function stripHeadRun() {
    const head = document.head;
    if (!head || !head.childNodes) return;
    let inside = false;
    const run = [];
    for (const node of [...head.childNodes]) {
      if (node.nodeType === 8 && node.nodeValue === 'wizz:head-start') inside = true;
      if (inside) run.push(node);
      if (inside && node.nodeType === 8 && node.nodeValue === 'wizz:head-end') {
        for (const runNode of run) head.removeChild(runNode);
        return;
      }
    }
  }

  // Drops delivered server markup that will not be hydrated: the mount
  // point's content and its head run.
  function dropDelivery() {
    clearTarget();
    stripHeadRun();
  }

  // The statuses a server-delivered error page may declare. Anything else on
  // the attribute is ignored, so the delivery is treated as a page.
  const DELIVERED_ERROR_STATUSES = Object.freeze({ 404: 404, 500: 500 });

  // Reads the serialized initial state the dev server places beside the mount
  // point and removes the script, whose payload is consumed by this read.
  // Malformed payloads behave like an absent state so the route mounts fresh.
  // A delivered error page carries data-wizz-status, so the router hydrates
  // it as the error page whatever the pathname (a 500 can be delivered for
  // a registered route).
  function findInitialState() {
    const stateScript = document.querySelector('script[type="application/wizz-state"]');
    if (!stateScript) return null;

    let state = null;
    try {
      state = JSON.parse(stateScript.textContent);
    } catch {
      state = null;
    }
    const declared = typeof stateScript.getAttribute === 'function'
      ? stateScript.getAttribute('data-wizz-status')
      : null;
    const errorStatus = Object.prototype.hasOwnProperty.call(DELIVERED_ERROR_STATUSES, declared)
      ? DELIVERED_ERROR_STATUSES[declared]
      : null;
    stateScript.remove();
    return { state, errorStatus };
  }

  // Own-property lookup, so a pathname such as `constructor` from a custom
  // navigate() call never resolves to an Object.prototype member.
  function lookup(table, pathname) {
    return Object.prototype.hasOwnProperty.call(table, pathname) ? table[pathname] : undefined;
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
      if (delivery) dropDelivery();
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
      if (delivery) dropDelivery();
      currentComponent = module.default(target, { ...props });
    } catch (error) {
      if (token !== renderSequence) return;
      reportError(error);
      currentComponent = null;
      dropDelivery();
      renderFallback(status);
    }
  }

  // render() never rejects: main.js and popstate call it without awaiting,
  // so a failure that escaped it would surface as an `Uncaught (in promise)`
  // in the browser console. The failures it expects are handled inside; the
  // catch here reports anything else through onError.
  function render() {
    return renderView().catch(reportError);
  }

  async function renderView() {
    const isHydrationCandidate = isFirstRender;
    isFirstRender = false;
    const token = ++renderSequence;

    clearCurrentView();

    const pathname = window.location.pathname;
    const delivery = isHydrationCandidate ? findInitialState() : null;
    // A delivered error page outranks the route table: the server answered
    // this request with it (a 500 can be delivered for a registered route),
    // so the router adopts it as the error page for that status.
    if (delivery && delivery.errorStatus !== null) {
      await renderError(delivery.errorStatus, delivery, token);
      return;
    }
    const loadComponent = lookup(routes, pathname);
    if (!loadComponent) {
      await renderError(404, delivery, token);
      return;
    }

    try {
      if (delivery) {
        const loadHydratable = lookup(hydratableRoutes, pathname);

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
        if (token !== renderSequence) return;
        dropDelivery();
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
      dropDelivery();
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
