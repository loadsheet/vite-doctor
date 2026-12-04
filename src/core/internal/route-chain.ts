/** A page route that names its parent route's file. */
interface ChainedRoute {
  file: string;
  parent: string | null;
}

/** `route` and its parents, outermost first, or `undefined` when a parent is unknown or loops. */
export function routeChain<R extends ChainedRoute>(
  route: R,
  byFile: ReadonlyMap<string, R | null>,
): R[] | undefined {
  const chain = [route];
  const seen = new Set([route.file]);
  while (route.parent) {
    const parent = byFile.get(route.parent);
    if (!parent || seen.has(parent.file)) return undefined;
    seen.add(parent.file);
    chain.unshift(parent);
    route = parent;
  }
  return chain;
}
