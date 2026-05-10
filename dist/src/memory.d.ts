export type Logger = {
    log(message: string): void;
    warn(message: string): void;
    error(message: string): void;
};
export type UpdateMemoryOptions = {
    rootDir?: string;
    logger?: Logger;
};
/**
 * AI Project Memory exists so AI agents can cheaply understand the stable
 * architecture of a project before choosing which source files to inspect.
 *
 * Agent workflow:
 * 1. Read .project-memory/core.dsl.gz.
 * 2. Decompress it.
 * 3. Use M: records for module relationships and S: records for exports.
 * 4. Open only the files relevant to the current task.
 *
 * Developers should run `npm run update-memory` after changing module
 * boundaries, imports, exports, or other architecture-level structure.
 */
export declare function updateMemory(options?: UpdateMemoryOptions): Promise<void>;
export declare function initMemoryProject(options?: UpdateMemoryOptions): Promise<void>;
