import { loadConfig } from '../../src/config.mjs';

// Pre-flight checks are registered per route name in the config. A route other
// than "direct" that nobody registered is never queried, so a missing config
// cannot send an account over the wrong line.
export const lineOf = route => loadConfig().lines[route] ?? null;
export const registeredRoute = route => route === 'direct' || Boolean(lineOf(route));
export const clientLine = (client, route) => lineOf(route)?.clients?.[client] ?? null;

export function linkFailure({ tool, route }, connected) {
  if (!registeredRoute(route)) return '线路没有登记，未查询';
  if (connected === true) return null;
  const line = lineOf(route), own = clientLine(tool, route);
  return connected === false ? own?.down ?? line?.down ?? '线路未就绪' : own?.unknown ?? line?.unknown ?? '线路状态未知';
}
