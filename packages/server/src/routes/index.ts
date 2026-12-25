import { captureRoutes } from './capture.js';
import { historyRoutes } from './history.js';
import { listRoutes } from './lists.js';
import { miscRoutes } from './misc.js';
import { timeRoutes } from './time.js';
import { treeRoutes } from './tree.js';
import type { RouteDef } from './types.js';

export type { RouteDef, RouteContext, HttpMethod } from './types.js';

/** Every route that calls a core function. The app adds `/health`, `/me`, `/openapi.json`, and `/events/stream`. */
export const routes: readonly RouteDef[] = [
  ...treeRoutes,
  ...captureRoutes,
  ...timeRoutes,
  ...listRoutes,
  ...historyRoutes,
  ...miscRoutes,
];
