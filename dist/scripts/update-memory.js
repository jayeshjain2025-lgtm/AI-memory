import { updateMemory } from "../src/memory.js";
void updateMemory().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[project-memory] failed: ${message}`);
    process.exitCode = 1;
});
