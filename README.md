# AI Project Memory

AI Project Memory is a lightweight multi-language architecture-memory generator. It records deterministic structural facts so AI agents can understand a project quickly without scanning the full repository every session.

It deliberately avoids vector databases, embeddings, machine learning, semantic search, cloud services, and external APIs.

## Install

Use it in any project as a dev tool:

```bash
npm install --save-dev ai-project-memory
npx ai-project-memory init
npm run update-memory
```

You can also run it without adding the npm script:

```bash
npx ai-project-memory update
```

For local development of this package:

```bash
npm install
npm run build
npm run update-memory
```

## Commands

```bash
ai-project-memory init
```

Creates `.project-memory/`, creates `decisions.log` if missing, creates an initial `core.dsl.gz`, and adds this script to `package.json` when one exists:

```json
{
  "scripts": {
    "update-memory": "ai-project-memory update"
  }
}
```

```bash
ai-project-memory update
```

Scans the current repository, extracts module relationships and exported symbols, then overwrites:

```text
.project-memory/core.dsl.gz
```

Run it after architectural changes such as moving modules, changing imports, adding public exports, or reshaping package boundaries.

## Language Support

The extractor is language-aware where it can be and conservative everywhere else. It currently supports:

- TypeScript and JavaScript via `ts-morph`
- Rust
- Python
- Go
- Java, Kotlin, Scala, and C#
- C and C++
- PHP
- Ruby
- Swift
- Dart
- Lua
- Elixir
- Erlang
- F#

The output format is intentionally language-neutral. Each extractor records structural module relationships and exported or public symbols using the same `M:` and `S:` records.

## AI Project Memory

### Purpose

The memory file gives AI agents a compact structural map of the project. Agents should read this first, then inspect only the files that matter for the current task.

### File Format

The gzip file decompresses to newline-delimited records:

```text
M:<source-file>-><dependency>
S:<source-file>::<symbol>
```

Examples:

```text
M:src/api/auth.ts->src/db/user.ts
S:src/core/executor.ts::executeTask
```

Paths use forward slashes across platforms. Local dependencies resolve to project-relative paths when possible. Package dependencies remain as package names.

`.project-memory/decisions.log` is a small human-written companion file for architecture decisions that explain why modules are shaped the way they are.

### Agent Workflow

1. Read `.project-memory/core.dsl.gz`.
2. Decompress it.
3. Use `M:` records to understand module dependencies.
4. Use `S:` records to find exported symbols.
5. Read only the relevant source files.
6. After architectural changes, run `npm run update-memory`.

The updater automatically uses `tsconfig.json` when present for JS/TS projects. If a project has no TypeScript config, it falls back to safe JS/TS defaults while still scanning other supported languages.
