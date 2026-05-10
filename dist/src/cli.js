#!/usr/bin/env node
import { initMemoryProject, updateMemory } from "./memory.js";
export async function runCli(argv = process.argv.slice(2)) {
    const command = parseCommand(argv);
    try {
        if (command === "init") {
            await initMemoryProject();
            return;
        }
        if (command === "update") {
            await updateMemory();
            return;
        }
        printHelp();
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[project-memory] failed: ${message}`);
        process.exitCode = 1;
    }
}
function parseCommand(argv) {
    const command = argv[0];
    if (command === "init" || command === "update") {
        return command;
    }
    return "help";
}
function printHelp() {
    console.log(`AI Project Memory

Usage:
  ai-project-memory init
  ai-project-memory update

Commands:
  init    Create .project-memory/ and add npm run update-memory when package.json exists.
  update  Scan the current project and overwrite .project-memory/core.dsl.gz.
`);
}
void runCli();
