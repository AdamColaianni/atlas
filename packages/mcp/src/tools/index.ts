import type { Tool } from '../tool.js';
import { batchTools } from './batch.js';
import { inboxTools } from './inbox.js';
import { listTools } from './lists.js';
import { readTools } from './read.js';
import { structureTools } from './structure.js';
import { timeTools } from './time.js';

/** Every tool, in the order an agent should meet them. */
export const allTools: readonly Tool[] = [...readTools, ...inboxTools, ...structureTools, ...timeTools, ...listTools, ...batchTools];
