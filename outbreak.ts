import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { basename, dirname, extname, join, relative } from "node:path";
import pc from "picocolors";
import moment from "moment";
import {
  formatProperties,
  parseFrontmatter,
  renameAndFilterProperties,
  translate,
} from "./translate.ts";
import { outlineChunks, splitIntoChunks } from "./outline.ts";

const { blue, cyan, dim, green, red, yellow } = pc;

interface ObsidianDailyNotesConfig {
  format?: string;
  folder?: string;
}

interface ObsidianAppConfig {
  attachmentFolderPath?: string;
}

interface MigrationConfig {
  useNamespaces: boolean;
  extraDailyNotesFormats: string[];
  journalDateFormat: string;
  ignoredPaths: string[];
  dryRun: boolean;
}

interface MigrationPlan {
  inputPath: string;
  outputPath: string;
  renamed?: { oldName: string; newName: string };
  type: "journals" | "assets" | "pages";
  message?: string;
}

// Minimal TTY spinner — replaces @std/cli/unstable-spinner.
class Spinner {
  private interval?: ReturnType<typeof setInterval>;
  private frameIdx = 0;
  private readonly frames = [
    "⠋",
    "⠙",
    "⠹",
    "⠸",
    "⠼",
    "⠴",
    "⠦",
    "⠧",
    "⠇",
    "⠏",
  ];
  message: string;
  private readonly paint?: (s: string) => string;

  constructor(opts: { message: string; color?: "cyan" }) {
    this.message = opts.message;
    const palette: Record<string, (s: string) => string> = { cyan };
    this.paint = opts.color ? palette[opts.color] : undefined;
  }

  start() {
    if (!process.stdout.isTTY) {
      process.stdout.write(`${this.message}\n`);
      return;
    }
    this.render();
    this.interval = setInterval(() => this.render(), 80);
  }

  private render() {
    const frame = this.frames[this.frameIdx];
    this.frameIdx = (this.frameIdx + 1) % this.frames.length;
    const painted = this.paint ? this.paint(frame) : frame;
    process.stdout.write(`\r\x1b[K${painted} ${this.message}`);
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
    }
    if (process.stdout.isTTY) {
      process.stdout.write("\r\x1b[K");
    }
  }
}

async function confirm(message: string): Promise<boolean> {
  process.stdout.write(`${message} [y/N] `);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<boolean>((resolve) => {
    rl.once("line", (line) => {
      rl.close();
      resolve(/^y(es)?$/i.test(line.trim()));
    });
  });
}

// Recursive file walk that prunes matching directories entirely (avoids
// descending into .git, .obsidian, etc). Hidden directories are always
// pruned — they're plugin state, not notes. I/O errors on a specific
// subtree are captured into `errors` rather than aborting the scan.
async function* walkFiles(
  dir: string,
  skip: RegExp[],
  errors: { path: string; reason: string }[],
): AsyncIterable<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    errors.push({ path: dir, reason: e.code ?? e.message });
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (skip.some((rx) => rx.test(full))) continue;
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".")) continue;
      yield* walkFiles(full, skip, errors);
    } else if (entry.isFile()) {
      yield full;
    }
  }
}

// Function to read and parse Obsidian's daily notes configuration
async function readDailyNotesConfig(
  vaultPath: string,
): Promise<ObsidianDailyNotesConfig> {
  try {
    const configPath = join(vaultPath, ".obsidian", "daily-notes.json");
    const content = await readFile(configPath, "utf8");
    return JSON.parse(content);
  } catch (_error) {
    console.warn(
      yellow("⚠️  Could not read daily notes config, using defaults"),
    );
    return {};
  }
}

// Function to check if a file matches the daily notes format
function isDailyNote(
  filePath: string,
  dailyNotesConfig: ObsidianDailyNotesConfig,
  migrationConfig: MigrationConfig,
): boolean {
  const format = dailyNotesConfig.format || "YYYY-MM-DD";
  const folder = dailyNotesConfig.folder || ""; // Default to root if not specified

  // Construct full format including the folder
  const fullFormat = folder ? `[${folder}]/${format}` : format;
  // Drop the extension
  const notePath = filePath.slice(0, -extname(filePath).length);
  // Try to parse it with moment.js (strict mode)
  const parsedMoment = moment(notePath, [
    fullFormat,
    ...migrationConfig.extraDailyNotesFormats,
  ], true);
  return parsedMoment.isValid();
}

// TODO: this might come handy in the future, but isn't used right now
async function _readObsidianAppConfig(
  vaultPath: string,
): Promise<ObsidianAppConfig> {
  try {
    const configPath = join(vaultPath, ".obsidian", "app.json");
    const content = await readFile(configPath, "utf8");
    return JSON.parse(content);
  } catch (_error) {
    console.warn(
      yellow("⚠️  Could not read Obsidian config, using defaults"),
    );
    return {};
  }
}

// Function to check if a file is an asset
function isAsset(filePath: string): boolean {
  // const attachmentFolder = config.attachmentFolderPath || "attachments";
  // return dirname(filePath).startsWith(attachmentFolder);
  return extname(filePath) !== ".md";
}

function newPageName(filePath: string, useNamespaces: boolean): string {
  const filename = useNamespaces
    ? filePath.replace(/[/]/g, "___") // Replace slashes with triple underscores (Logseq convention)
    : basename(filePath); // Keep only the filename (note names should be unique in Obsidian)
  return filename;
}

// Function to create migration plan for a single file
function planFileMigration(
  inputPath: string,
  inputDir: string,
  outputDir: string,
  dailyNotesConfig: ObsidianDailyNotesConfig,
  config: MigrationConfig,
): MigrationPlan {
  const relativePath = relative(inputDir, inputPath);

  if (isDailyNote(relativePath, dailyNotesConfig, config)) {
    const inputFilename = basename(relativePath, extname(relativePath));
    const inputFormat = basename(dailyNotesConfig.format || "YYYY-MM-DD");
    const outputFormat = config.journalDateFormat;

    // Reformat the date string according to the configured format
    const parsedDate = moment(inputFilename, [
      inputFormat,
      ...config.extraDailyNotesFormats.map((f) => basename(f)),
    ]);
    const reformattedDate = parsedDate.isValid()
      ? parsedDate.format(outputFormat)
      : inputFilename;
    const renamed = reformattedDate === inputFilename ? undefined : {
      oldName: inputFilename,
      newName: reformattedDate,
    };

    return {
      inputPath: inputPath,
      outputPath: join(outputDir, "journals", `${reformattedDate}.md`),
      type: "journals",
      renamed: renamed,
      message: parsedDate.isValid()
        ? undefined
        : yellow("⚠️  Could not parse as a date"),
    };
  }

  // Handle assets
  if (isAsset(relativePath)) {
    return {
      inputPath: inputPath,
      outputPath: join(outputDir, "assets", basename(relativePath)),
      type: "assets",
    };
  }

  // Handle regular pages
  return {
    inputPath: inputPath,
    outputPath: join(
      outputDir,
      "pages",
      newPageName(relativePath, config.useNamespaces),
    ),
    type: "pages",
  };
}

// Function to print migration plan
function printMigrationPlan(
  plans: MigrationPlan[],
  inputDir: string,
  outputDir: string,
): void {
  const counts = {
    journals: 0,
    assets: 0,
    pages: 0,
    warnings: 0,
  };

  console.log("\n📋 Migration Plan:");

  function sourceColor(t: string) {
    return t === "journals" ? blue : t === "assets" ? cyan : green;
  }

  for (const plan of plans) {
    counts[plan.type]++;
    if (plan.message) counts.warnings++;

    const logEntry = [
      sourceColor(plan.type)(relative(inputDir, plan.inputPath)),
      "\n   ",
      dim(relative(outputDir, plan.outputPath)),
      plan.message ? plan.message : "",
    ].join(" ");
    console.log(logEntry);
  }

  console.log("\nSummary:");
  console.log(sourceColor("journals")(`📅 ${counts.journals} journals`));
  console.log(sourceColor("assets")(`📎 ${counts.assets} assets`));
  console.log(sourceColor("pages")(`📝 ${counts.pages} pages`));

  if (counts.warnings > 0) {
    console.log("\nWarnings:");
    console.log(
      yellow(
        `⚠️  ${counts.warnings} files could not be parsed as dates (see above)`,
      ),
    );
  }
}

export function markdownToLogseq(
  content: string,
  plan?: MigrationPlan,
) {
  // First process frontmatter
  const { frontmatter, body } = parseFrontmatter(content);
  const filteredFrontmatter = renameAndFilterProperties(frontmatter);
  if (plan?.type === "journals") {
    // remove "created" from frontmatter
    delete filteredFrontmatter["created"];
    // if the journals date format is not the same, add the old file name as an alias
    if (plan.renamed) {
      const aliases = new Set([
        plan.renamed.oldName,
        ...(filteredFrontmatter["alias"] || []),
      ]);
      aliases.delete(plan.renamed.newName);
      filteredFrontmatter["alias"] = Array.from(aliases);
    }
  }

  const properties = formatProperties(filteredFrontmatter);

  const propertiesBlock = properties.length
    ? properties.join("\n") + "\n\n"
    : "";

  // Then split the body into chunks and apply conversion
  const chunks = splitIntoChunks(body).map((chunk) => {
    const translated = translate(chunk.content);
    return { ...chunk, content: translated };
  });

  // Now outline translated chunks
  const outline = outlineChunks(chunks, { listNesting: "paragraph" });

  // Reconstruct the final content
  const outlinedContent = propertiesBlock + outline;
  return outlinedContent;
}

// Function to execute migration plan
async function executeMigrationPlan(
  plans: MigrationPlan[],
): Promise<{ failures: { plan: MigrationPlan; error: Error }[] }> {
  const spinner = new Spinner({
    message: "Executing migration plan...",
    color: "cyan",
  });
  spinner.start();

  let processed = 0;
  const total = plans.length;
  const failures: { plan: MigrationPlan; error: Error }[] = [];

  for (const plan of plans) {
    spinner.message = `Processing (${processed + 1}/${total}): ${
      dim(relative("", plan.inputPath))
    }`;

    try {
      // Ensure destination directory exists
      await mkdir(dirname(plan.outputPath), { recursive: true });

      if (plan.type === "assets") {
        // Simple copy for assets
        await copyFile(plan.inputPath, plan.outputPath);
      } else {
        // Process markdown files
        const content = await readFile(plan.inputPath, "utf8");
        let convertedContent: string;
        try {
          convertedContent = markdownToLogseq(content, plan);
        } catch (err) {
          // Conversion failed (typically bad YAML frontmatter). Fall back to
          // copying the raw content so the file lands in the output and the
          // user can fix it manually. Record the failure for the summary.
          failures.push({ plan, error: err as Error });
          convertedContent = content;
        }
        await writeFile(plan.outputPath, convertedContent, "utf8");
      }
    } catch (err) {
      failures.push({ plan, error: err as Error });
    }

    processed++;
  }

  spinner.stop();
  return { failures };
}

const defaultConfig: MigrationConfig = {
  useNamespaces: false,
  extraDailyNotesFormats: [
    "[journal]/YYYY/YYYY-MM-DD",
    "[journal]/YYYY/MM/YYYY-MM-DD",
  ],
  journalDateFormat: "YYYY-MM-DD",
  ignoredPaths: [
    // "archive/**",
    "**/*.txt",
    "**/*.json",
    ".*/**", // any hidden directories in the root
    "**/.*", // hidden files (anywhere)
  ],
  dryRun: false,
};

export async function migrateVault(
  inputDir: string,
  outputDir: string,
  options: Partial<MigrationConfig> = {},
) {
  const prepSpinner = new Spinner({
    message: "🦠 Outbreak: Migrating Obsidian vault to Logseq...",
    color: "cyan",
  });
  prepSpinner.start();

  const migrationConfig: MigrationConfig = {
    ...defaultConfig,
    ...options,
  };

  prepSpinner.stop();

  // Initialize spinner for file discovery
  const scanSpinner = new Spinner({
    message: `📦 Finding files in ${dim(inputDir)}...`,
    color: "cyan",
  });
  scanSpinner.start();

  // Read Obsidian configuration
  const dailyNotesConfig = await readDailyNotesConfig(inputDir);

  // Precompile ignore globs (these match the path relative to inputDir).
  const ignoreGlobs = migrationConfig.ignoredPaths.map((pattern) => ({
    pattern,
    glob: new Bun.Glob(pattern),
  }));

  // Hard-ignored directory patterns (pruned during walk).
  const hardSkip = [
    /\.DS_Store/,
    /\.git/,
    /\.obsidian/,
    /\.trash/,
    /\.vscode/,
  ];

  const files: string[] = [];
  const ignored: Record<string, number> = {};
  const walkErrors: { path: string; reason: string }[] = [];
  for await (const filePath of walkFiles(inputDir, hardSkip, walkErrors)) {
    const relPath = relative(inputDir, filePath);
    const match = ignoreGlobs.find(({ glob }) => glob.match(relPath));
    if (match) {
      ignored[match.pattern] = (ignored[match.pattern] || 0) + 1;
      continue;
    }
    files.push(filePath);
  }

  scanSpinner.stop();

  if (walkErrors.length) {
    console.log(
      yellow(`\n⚠️  Could not read ${walkErrors.length} path(s):`),
    );
    for (const { path, reason } of walkErrors) {
      console.log(yellow(`  - ${relative(inputDir, path) || path} (${reason})`));
    }
  }

  if (files.length === 0) {
    console.log(yellow("\n⚠️  No files found in the specified directory.\n"));
    return;
  }

  console.log(`\n🔄 Found ${green(files.length.toString())} files to process`);

  // Create migration plans for all files
  const plans = files.map((file) =>
    planFileMigration(
      file,
      inputDir,
      outputDir,
      dailyNotesConfig,
      migrationConfig,
    )
  );

  // Print migration plan
  printMigrationPlan(plans, inputDir, outputDir);

  const ignoredTotal = Object.values(ignored).reduce((a, b) => a + b, 0);
  console.log(dim(`\nIgnored: ${ignoredTotal} files`));
  for (const [pattern, count] of Object.entries(ignored)) {
    console.log(dim(`- ${pattern} (${count} files)`));
  }

  if (migrationConfig.dryRun) {
    console.log(yellow("\n🔍 Dry run completed. No files were modified.\n"));
    return;
  }

  // Ask for confirmation
  const confirmed = await confirm(
    "\nDo you want to proceed with the migration?",
  );
  if (!confirmed) {
    console.log(red("\n❌ Operation cancelled by user\n"));
    return;
  }

  // Execute migration
  const { failures } = await executeMigrationPlan(plans);

  if (failures.length) {
    console.log(
      yellow(
        `\n⚠️  ${failures.length} file(s) had issues (written as-is, fix manually):`,
      ),
    );
    for (const { plan, error } of failures) {
      const firstLine = (error.message ?? String(error)).split("\n")[0];
      console.log(
        yellow(`  - ${relative(inputDir, plan.inputPath)}: ${firstLine}`),
      );
    }
  }

  console.log(
    green(
      `\n✅ Migration completed: ${plans.length - failures.length}/${plans.length} files converted${
        failures.length ? ` (${failures.length} copied raw)` : ""
      }.\n`,
    ),
  );
}

// CLI handler
if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const inputDir = args[0];
  const outputDir = args[1];

  const flags = new Set(args.slice(2));

  if (!inputDir || !outputDir) {
    console.log(
      "Usage: bun run outbreak.ts <input-dir> <output-dir> [options]",
    );
    console.log("\nOptions:");
    console.log(
      "  --use-namespaces    Convert folder structure to Logseq namespaces",
    );
    console.log(
      "  --dry-run           Show what would be migrated without making changes",
    );
    process.exit(1);
  }

  // Parse options
  const options: Partial<MigrationConfig> = {
    useNamespaces: flags.has("--use-namespaces"),
    dryRun: flags.has("--dry-run"),
  };

  await migrateVault(inputDir, outputDir, options)
    .catch((error) => {
      console.error("\n❌ Error during migration:", error);
      process.exit(1);
    });
}
