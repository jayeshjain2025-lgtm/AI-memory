import { constants } from "node:fs";
import { access, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { Node, Project, SourceFile, SyntaxKind } from "ts-morph";
import type { ExportedDeclarations } from "ts-morph";

const gzipAsync = promisify(gzip);

const MEMORY_DIR_NAME = ".project-memory";
const CORE_MEMORY_FILE = "core.dsl.gz";
const DECISIONS_LOG_FILE = "decisions.log";
const MAX_TEXT_FILE_BYTES = 2_000_000;

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".git",
  "target",
  "vendor",
  "__pycache__",
  MEMORY_DIR_NAME,
]);

const JS_TS_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
const SOURCE_EXTENSIONS = new Set([
  ...JS_TS_EXTENSIONS,
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".kts",
  ".scala",
  ".cs",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".cxx",
  ".hpp",
  ".hh",
  ".hxx",
  ".php",
  ".rb",
  ".swift",
  ".dart",
  ".lua",
  ".ex",
  ".exs",
  ".erl",
  ".hrl",
  ".fs",
  ".fsx",
]);

export type Logger = {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
};

export type UpdateMemoryOptions = {
  rootDir?: string;
  logger?: Logger;
};

type MemoryRecord = {
  modules: string[];
  symbols: string[];
};

type SourceTextFile = {
  absolutePath: string;
  projectPath: string;
  extension: string;
  text: string;
};

type SourceIndex = {
  absolutePaths: Set<string>;
  projectPaths: Set<string>;
  projectPathByAbsolutePath: Map<string, string>;
};

type RuntimeContext = {
  rootDir: string;
  memoryDir: string;
  coreMemoryPath: string;
  decisionsLogPath: string;
  tsconfigPath: string;
  logger: Logger;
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
export async function updateMemory(options: UpdateMemoryOptions = {}): Promise<void> {
  const context = createContext(options);

  context.logger.log("[project-memory] scanning files");
  await ensureMemoryFiles(context);

  const sourcePaths = await discoverSourceFiles(context, context.rootDir);
  if (sourcePaths.length === 0) {
    context.logger.warn("[project-memory] no supported source files found; writing empty memory");
  }

  context.logger.log(`[project-memory] generating memory from ${sourcePaths.length} file(s)`);
  const memory = await generateMemory(context, sourcePaths);
  const output = serializeMemory(memory);

  context.logger.log("[project-memory] compressing output");
  const compressed = await gzipAsync(Buffer.from(output, "utf8"));
  await writeFile(context.coreMemoryPath, compressed);

  context.logger.log(`[project-memory] completed: ${toForwardSlash(path.relative(context.rootDir, context.coreMemoryPath))}`);
}

export async function initMemoryProject(options: UpdateMemoryOptions = {}): Promise<void> {
  const context = createContext(options);
  await ensureMemoryFiles(context);
  await ensurePackageScript(context);
  context.logger.log("[project-memory] initialized .project-memory/");
}

function createContext(options: UpdateMemoryOptions): RuntimeContext {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const memoryDir = path.join(rootDir, MEMORY_DIR_NAME);

  return {
    rootDir,
    memoryDir,
    coreMemoryPath: path.join(memoryDir, CORE_MEMORY_FILE),
    decisionsLogPath: path.join(memoryDir, DECISIONS_LOG_FILE),
    tsconfigPath: path.join(rootDir, "tsconfig.json"),
    logger: options.logger ?? console,
  };
}

async function ensureMemoryFiles(context: RuntimeContext): Promise<void> {
  await mkdir(context.memoryDir, { recursive: true });

  if (!(await pathExists(context.decisionsLogPath))) {
    await writeFile(
      context.decisionsLogPath,
      [
        "# AI Project Memory Decisions",
        "",
        "Record architecture decisions that explain why modules are shaped the way they are.",
        "Keep entries short, dated, and useful for future developers and AI agents.",
        "",
      ].join("\n"),
      "utf8",
    );
  }

  if (!(await pathExists(context.coreMemoryPath))) {
    const compressed = await gzipAsync(Buffer.from("\n", "utf8"));
    await writeFile(context.coreMemoryPath, compressed);
  }
}

async function ensurePackageScript(context: RuntimeContext): Promise<void> {
  const packageJsonPath = path.join(context.rootDir, "package.json");

  if (!(await pathExists(packageJsonPath))) {
    context.logger.warn("[project-memory] package.json not found; skipping npm script setup");
    return;
  }

  try {
    const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8")) as {
      scripts?: Record<string, string>;
    };

    packageJson.scripts = packageJson.scripts ?? {};
    if (!packageJson.scripts["update-memory"]) {
      packageJson.scripts["update-memory"] = "ai-project-memory update";
      await writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, "utf8");
      context.logger.log("[project-memory] added npm script: update-memory");
    }
  } catch (error) {
    context.logger.warn(`[project-memory] could not update package.json (${formatError(error)})`);
  }
}

async function discoverSourceFiles(context: RuntimeContext, rootDir: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(currentDir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      context.logger.warn(`[project-memory] skipped unreadable directory: ${toProjectPath(context, currentDir)} (${formatError(error)})`);
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          await walk(fullPath);
        }
        continue;
      }

      if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        results.push(fullPath);
      }
    }
  }

  await walk(rootDir);
  return results.sort((a, b) => toProjectPath(context, a).localeCompare(toProjectPath(context, b)));
}

async function generateMemory(context: RuntimeContext, sourcePaths: string[]): Promise<MemoryRecord> {
  const modules = new Set<string>();
  const symbols = new Set<string>();
  const sourceIndex = createSourceIndex(context, sourcePaths);
  const jsTsPaths = sourcePaths.filter((sourcePath) => JS_TS_EXTENSIONS.has(path.extname(sourcePath)));
  const textPaths = sourcePaths.filter((sourcePath) => !JS_TS_EXTENSIONS.has(path.extname(sourcePath)));

  await collectJsTsMemory(context, jsTsPaths, modules, symbols);

  for (const sourcePath of textPaths) {
    const sourceFile = await readSourceTextFile(context, sourcePath);
    if (!sourceFile) {
      continue;
    }

    collectTextLanguageMemory(sourceFile, sourceIndex, modules, symbols);
  }

  return {
    modules: [...modules].sort(),
    symbols: [...symbols].sort(),
  };
}

function createSourceIndex(context: RuntimeContext, sourcePaths: string[]): SourceIndex {
  const projectPathByAbsolutePath = new Map<string, string>();
  for (const sourcePath of sourcePaths) {
    projectPathByAbsolutePath.set(path.resolve(sourcePath), toProjectPath(context, sourcePath));
  }

  return {
    absolutePaths: new Set(sourcePaths.map((sourcePath) => path.resolve(sourcePath))),
    projectPaths: new Set(sourcePaths.map((sourcePath) => toProjectPath(context, sourcePath))),
    projectPathByAbsolutePath,
  };
}

async function readSourceTextFile(context: RuntimeContext, sourcePath: string): Promise<SourceTextFile | undefined> {
  try {
    const stats = await stat(sourcePath);
    if (stats.size > MAX_TEXT_FILE_BYTES) {
      context.logger.warn(`[project-memory] skipped large source file: ${toProjectPath(context, sourcePath)}`);
      return undefined;
    }

    return {
      absolutePath: sourcePath,
      projectPath: toProjectPath(context, sourcePath),
      extension: path.extname(sourcePath),
      text: await readFile(sourcePath, "utf8"),
    };
  } catch (error) {
    context.logger.warn(`[project-memory] skipped unreadable file: ${toProjectPath(context, sourcePath)} (${formatError(error)})`);
    return undefined;
  }
}

async function collectJsTsMemory(
  context: RuntimeContext,
  sourcePaths: string[],
  modules: Set<string>,
  symbols: Set<string>,
): Promise<void> {
  const hasTsConfig = await pathExists(context.tsconfigPath);
  const project = hasTsConfig
    ? new Project({
        tsConfigFilePath: context.tsconfigPath,
        skipAddingFilesFromTsConfig: true,
        skipFileDependencyResolution: true,
      })
    : new Project({
        compilerOptions: {
          allowJs: true,
          checkJs: false,
          esModuleInterop: true,
          moduleResolution: 2,
          skipLibCheck: true,
        },
        skipFileDependencyResolution: true,
      });

  if (sourcePaths.length > 0 && !hasTsConfig) {
    context.logger.warn("[project-memory] tsconfig.json not found; using safe JS/TS defaults");
  }

  for (const sourcePath of sourcePaths) {
    try {
      project.addSourceFileAtPath(sourcePath);
    } catch (error) {
      context.logger.warn(`[project-memory] skipped malformed or unreadable file: ${toProjectPath(context, sourcePath)} (${formatError(error)})`);
    }
  }

  for (const sourceFile of project.getSourceFiles()) {
    if (isExternalFile(context, sourceFile)) {
      continue;
    }

    collectJsTsModuleDependencies(context, sourceFile, modules);
    collectJsTsExportedSymbols(context, sourceFile, symbols);
  }
}

function collectTextLanguageMemory(
  sourceFile: SourceTextFile,
  sourceIndex: SourceIndex,
  modules: Set<string>,
  symbols: Set<string>,
): void {
  switch (sourceFile.extension) {
    case ".py":
      collectPython(sourceFile, modules, symbols);
      return;
    case ".rs":
      collectRust(sourceFile, sourceIndex, modules, symbols);
      return;
    case ".go":
      collectGo(sourceFile, modules, symbols);
      return;
    case ".java":
    case ".kt":
    case ".kts":
    case ".scala":
    case ".cs":
      collectJvmDotnet(sourceFile, modules, symbols);
      return;
    case ".c":
    case ".h":
    case ".cc":
    case ".cpp":
    case ".cxx":
    case ".hpp":
    case ".hh":
    case ".hxx":
      collectCFamily(sourceFile, modules, symbols);
      return;
    case ".php":
      collectPhp(sourceFile, modules, symbols);
      return;
    case ".rb":
      collectRuby(sourceFile, modules, symbols);
      return;
    case ".swift":
      collectSwift(sourceFile, modules, symbols);
      return;
    case ".dart":
      collectDart(sourceFile, modules, symbols);
      return;
    case ".lua":
      collectLua(sourceFile, modules, symbols);
      return;
    case ".ex":
    case ".exs":
      collectElixir(sourceFile, modules, symbols);
      return;
    case ".erl":
    case ".hrl":
      collectErlang(sourceFile, modules, symbols);
      return;
    case ".fs":
    case ".fsx":
      collectFSharp(sourceFile, modules, symbols);
      return;
  }
}

function collectPython(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*(?:from\s+([A-Za-z_][\w.]*)\s+import|import\s+([A-Za-z_][\w.]*))/gm)) {
    addModule(modules, sourceFile.projectPath, match[1] ?? match[2]);
  }

  for (const match of matchAllLines(sourceFile.text, /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(|^class\s+([A-Za-z_]\w*)\s*[:(]/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1] ?? match[2]);
  }
}

function collectRust(sourceFile: SourceTextFile, sourceIndex: SourceIndex, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm)) {
    addModule(modules, sourceFile.projectPath, resolveRustModule(sourceFile, sourceIndex, match[1]));
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/gm)) {
    addModule(modules, sourceFile.projectPath, normalizeRustUse(match[1]));
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_]\w*)/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1]);
  }
}

function collectGo(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*import\s+"([^"]+)"/gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  const blockMatch = sourceFile.text.match(/^\s*import\s*\(([\s\S]*?)\)/m);
  if (blockMatch) {
    for (const match of matchAllLines(blockMatch[1], /"([^"]+)"/gm)) {
      addModule(modules, sourceFile.projectPath, match[1]);
    }
  }

  for (const match of matchAllLines(sourceFile.text, /^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)\s*\(|^type\s+([A-Z]\w*)\s+/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1] ?? match[2]);
  }
}

function collectJvmDotnet(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*(?:import|using)\s+([^;\n]+);?/gm)) {
    addModule(modules, sourceFile.projectPath, match[1].trim());
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:public|protected|internal|private|open|abstract|sealed|static|final|\s)*\s*(?:class|interface|enum|record|object|trait|struct)\s+([A-Za-z_]\w*)/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:public|protected|internal|open|static|final|suspend|async|\s)+[\w<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\(/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1]);
  }
}

function collectCFamily(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*#\s*include\s+[<"]([^>"]+)[>"]/gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:extern\s+)?(?:[A-Za-z_][\w:*<>\s]+)\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*\{/gm)) {
    if (!CONTROL_WORDS.has(match[1])) {
      addSymbol(symbols, sourceFile.projectPath, match[1]);
    }
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:typedef\s+)?(?:struct|enum|class)\s+([A-Za-z_]\w*)/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1]);
  }
}

function collectPhp(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*(?:require|require_once|include|include_once)\s*\(?\s*['"]([^'"]+)['"]/gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*use\s+([^;]+);/gm)) {
    addModule(modules, sourceFile.projectPath, match[1].trim());
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)|^\s*function\s+([A-Za-z_]\w*)\s*\(/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1] ?? match[2]);
  }
}

function collectRuby(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*require(?:_relative)?\s+['"]([^'"]+)['"]/gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:class|module)\s+([A-Z]\w*(?:::[A-Z]\w*)*)|^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1] ?? match[2]);
  }
}

function collectSwift(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*import\s+([A-Za-z_]\w*)/gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:public|open|internal)?\s*(?:class|struct|enum|protocol|actor|func)\s+([A-Za-z_]\w*)/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1]);
  }
}

function collectDart(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*(?:import|export|part)\s+['"]([^'"]+)['"]/gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:class|mixin|enum|extension|typedef)\s+([A-Za-z_]\w*)|^\s*(?:[A-Za-z_][\w<>?]*\s+)+([A-Za-z_]\w*)\s*\(/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1] ?? match[2]);
  }
}

function collectLua(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /require\s*\(?\s*['"]([^'"]+)['"]/gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:local\s+)?function\s+([A-Za-z_][\w.:]*)/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1]);
  }
}

function collectElixir(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*(?:alias|import|require|use)\s+([A-Z][\w.]+)/gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*defmodule\s+([A-Z][\w.]+)|^\s*def(?:p)?\s+([a-z_]\w*[!?]?)/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1] ?? match[2]);
  }
}

function collectErlang(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^-(?:include|include_lib)\("([^"]+)"\)\./gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^-module\(([^)]+)\)\.|^-export\(\[([^\]]+)\]\)\./gm)) {
    const moduleName = match[1];
    if (moduleName) {
      addSymbol(symbols, sourceFile.projectPath, moduleName);
      continue;
    }

    for (const exported of match[2].split(",")) {
      addSymbol(symbols, sourceFile.projectPath, exported.trim());
    }
  }
}

function collectFSharp(sourceFile: SourceTextFile, modules: Set<string>, symbols: Set<string>): void {
  for (const match of matchAllLines(sourceFile.text, /^\s*open\s+([A-Za-z_][\w.]*)/gm)) {
    addModule(modules, sourceFile.projectPath, match[1]);
  }

  for (const match of matchAllLines(sourceFile.text, /^\s*(?:module|namespace|type)\s+([A-Za-z_][\w.]*)|^\s*let\s+([A-Za-z_]\w*)/gm)) {
    addSymbol(symbols, sourceFile.projectPath, match[1] ?? match[2]);
  }
}

function collectJsTsModuleDependencies(context: RuntimeContext, sourceFile: SourceFile, modules: Set<string>): void {
  const sourcePath = toProjectPath(context, sourceFile.getFilePath());

  for (const declaration of sourceFile.getImportDeclarations()) {
    addJsTsDependency(context, modules, sourcePath, declaration.getModuleSpecifierValue(), declaration.getModuleSpecifierSourceFile());
  }

  for (const declaration of sourceFile.getExportDeclarations()) {
    const specifier = declaration.getModuleSpecifierValue();
    if (specifier) {
      addJsTsDependency(context, modules, sourcePath, specifier, declaration.getModuleSpecifierSourceFile());
    }
  }

  sourceFile.forEachDescendant((node) => {
    if (!Node.isCallExpression(node)) {
      return;
    }

    const expression = node.getExpression();
    if (expression.getText() === "require" || expression.getKind() === SyntaxKind.ImportKeyword) {
      const firstArg = node.getArguments()[0];
      if (Node.isStringLiteral(firstArg)) {
        const dependency = resolveJsTsDependency(context, sourceFile, firstArg.getLiteralText());
        if (dependency) {
          modules.add(`M:${sourcePath}->${dependency}`);
        }
      }
    }
  });
}

function addJsTsDependency(
  context: RuntimeContext,
  modules: Set<string>,
  sourcePath: string,
  specifier: string,
  resolvedSourceFile: SourceFile | undefined,
): void {
  if (resolvedSourceFile && !isExternalFile(context, resolvedSourceFile)) {
    modules.add(`M:${sourcePath}->${toProjectPath(context, resolvedSourceFile.getFilePath())}`);
    return;
  }

  const dependency = resolveJsTsDependencyFromSpecifier(context, sourcePath, specifier);
  if (dependency) {
    modules.add(`M:${sourcePath}->${dependency}`);
  }
}

function collectJsTsExportedSymbols(context: RuntimeContext, sourceFile: SourceFile, symbols: Set<string>): void {
  const sourcePath = toProjectPath(context, sourceFile.getFilePath());
  const exportedDeclarations = sourceFile.getExportedDeclarations();

  for (const [name, declarations] of exportedDeclarations) {
    if (name !== "default") {
      addSymbol(symbols, sourcePath, name);
      continue;
    }

    addSymbol(symbols, sourcePath, getDefaultExportName(declarations));
  }
}

function getDefaultExportName(declarations: ExportedDeclarations[]): string {
  for (const declaration of declarations) {
    const namedNode = declaration.asKind(SyntaxKind.FunctionDeclaration)
      ?? declaration.asKind(SyntaxKind.ClassDeclaration)
      ?? declaration.asKind(SyntaxKind.InterfaceDeclaration)
      ?? declaration.asKind(SyntaxKind.TypeAliasDeclaration)
      ?? declaration.asKind(SyntaxKind.EnumDeclaration);

    const name = namedNode?.getName();
    if (name) {
      return `default:${name}`;
    }
  }

  return "default";
}

function resolveJsTsDependency(context: RuntimeContext, sourceFile: SourceFile, specifier: string): string | undefined {
  return resolveJsTsDependencyFromSpecifier(context, toProjectPath(context, sourceFile.getFilePath()), specifier);
}

function resolveJsTsDependencyFromSpecifier(context: RuntimeContext, sourcePath: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) {
    return specifier;
  }

  return normalizeUnresolvedLocalDependency(context, sourcePath, specifier);
}

function resolveRustModule(sourceFile: SourceTextFile, sourceIndex: SourceIndex, moduleName: string): string {
  const baseDir = path.dirname(sourceFile.absolutePath);
  const candidates = [
    path.join(baseDir, `${moduleName}.rs`),
    path.join(baseDir, moduleName, "mod.rs"),
  ];

  for (const candidate of candidates) {
    const absolute = path.resolve(candidate);
    if (sourceIndex.absolutePaths.has(absolute)) {
      return normalizeProjectPathFromAbsolute(sourceIndex, absolute) ?? moduleName;
    }
  }

  return moduleName;
}

function normalizeRustUse(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function normalizeUnresolvedLocalDependency(context: RuntimeContext, sourcePath: string, specifier: string): string {
  const absolutePath = path.resolve(context.rootDir, path.dirname(sourcePath), specifier);
  return toProjectPath(context, absolutePath);
}

function normalizeProjectPathFromAbsolute(sourceIndex: SourceIndex, absolutePath: string): string | undefined {
  return sourceIndex.projectPathByAbsolutePath.get(absolutePath);
}

function addModule(modules: Set<string>, sourcePath: string, dependency: string | undefined): void {
  const cleanDependency = dependency?.trim();
  if (cleanDependency) {
    modules.add(`M:${sourcePath}->${toForwardSlash(cleanDependency)}`);
  }
}

function addSymbol(symbols: Set<string>, sourcePath: string, symbol: string | undefined): void {
  const cleanSymbol = symbol?.trim();
  if (cleanSymbol) {
    symbols.add(`S:${sourcePath}::${cleanSymbol}`);
  }
}

function matchAllLines(text: string, regex: RegExp): RegExpMatchArray[] {
  return [...text.matchAll(regex)];
}

function serializeMemory(memory: MemoryRecord): string {
  return [...memory.modules, ...memory.symbols].join("\n") + "\n";
}

function isExternalFile(context: RuntimeContext, sourceFile: SourceFile): boolean {
  const projectPath = toProjectPath(context, sourceFile.getFilePath());
  return projectPath.startsWith("node_modules/") || projectPath.startsWith("../");
}

function toProjectPath(context: RuntimeContext, filePath: string): string {
  return toForwardSlash(path.relative(context.rootDir, filePath));
}

function toForwardSlash(value: string): string {
  return value.split(path.sep).join("/");
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch"]);
