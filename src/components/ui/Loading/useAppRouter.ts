"use client";

import { useEffect, useMemo, useRef, useTransition } from "react";
import { useRouter } from "next/navigation";
import { beginLoading, finishNavigation, startNavigation } from "./store";

/** The pathname of a router href (`/tenants?x=1` → `/tenants`). */
function pathOf(href: string): string {
  return new URL(href, window.location.href).pathname;
}

/**
 * `useRouter()` whose push / replace / refresh / back run in a transition, so
 * the navigation progress bar shows until the new route has rendered, and for
 * a push / replace to another path, or a back, the full-screen spinner too
 * (A38). A refresh, or a push / replace that keeps the path (a flash param,
 * a filter), never shows it. Use it instead of `next/navigation`'s
 * `useRouter` for anything the user triggered.
 *
 * A page change is recorded in the loading store, as a link click is, not in
 * this component: it ends when the new route renders (NavigationProgress) or
 * the transition ends, so it survives the caller unmounting on the way - the
 * phone search, which closes itself as it opens a tenant.
 */
export function useAppRouter() {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  // Whether the pending transition opened another page; a refresh in the same transition (the usual
  // `router.push(…); router.refresh()` after a save) doesn't clear it.
  const changesPage = useRef(false);

  useEffect(() => {
    if (!isPending) {
      // A page change that ended without a new path (a redirect back here) stops waiting too.
      if (changesPage.current) finishNavigation();
      changesPage.current = false;
      return;
    }
    return beginLoading();
  }, [isPending]);

  return useMemo(() => {
    const opens = (href: string) => {
      const path = pathOf(href);
      if (path === window.location.pathname) return;
      changesPage.current = true;
      startNavigation(path);
    };
    return {
      ...router,
      isPending,
      push: (...args: Parameters<typeof router.push>) => {
        opens(args[0]);
        startTransition(() => router.push(...args));
      },
      replace: (...args: Parameters<typeof router.replace>) => {
        opens(args[0]);
        startTransition(() => router.replace(...args));
      },
      refresh: () => {
        startTransition(() => router.refresh());
      },
      back: () => {
        changesPage.current = true;
        startNavigation(null);
        startTransition(() => router.back());
      },
    };
  }, [router, isPending]);
}
