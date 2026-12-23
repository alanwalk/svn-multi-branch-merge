import { withEngine } from './engine-client.js';

export const loadMergeIgnores = (root: string) => withEngine(engine => engine.loadMergeIgnores(root));
export const isMergeIgnored = (path: string, ignores: string[]) => withEngine(engine => engine.isMergeIgnored(path, ignores));
