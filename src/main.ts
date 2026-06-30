import {
  App,
  FileSystemAdapter,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting
} from 'obsidian';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

interface CodexSessionArchiveSettings {
  codexHome: string;
  outputFolder: string;
  includeActiveSessions: boolean;
  overwriteExisting: boolean;
  includeTools: boolean;
  includeSystem: boolean;
  toolSummaries: boolean;
  classicFormat: boolean;
}

interface SessionRow {
  file: string;
  id: string;
  created: string;
  updated: string;
  cwd: string;
  title: string;
  mtimeMs: number;
  projectName: string;
  projectFolder: string;
}

interface SessionChunk {
  kind: 'message' | 'tool_call' | 'tool_output';
  role?: string;
  phase?: string;
  name?: string;
  callId?: string;
  text: string;
}

interface SessionData {
  meta: Record<string, unknown>;
  indexed: Record<string, unknown>;
  chunks: SessionChunk[];
  title: string;
}

interface ExportStats {
  totalFound: number;
  wrote: number;
  skipped: number;
  images: number;
}

const DEFAULT_SETTINGS: CodexSessionArchiveSettings = {
  codexHome: '~/.codex',
  outputFolder: 'Archive/Codex Sessions',
  includeActiveSessions: false,
  overwriteExisting: false,
  includeTools: false,
  includeSystem: false,
  toolSummaries: true,
  classicFormat: false
};
const LEGACY_DEFAULT_OUTPUT_FOLDER = '\u5f52\u6863/Codex \u4f1a\u8bdd';

export default class CodexSessionArchivePlugin extends Plugin {
  settings: CodexSessionArchiveSettings;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.addCommand({
      id: 'export-archived-sessions',
      name: 'Export archived sessions',
      callback: () => {
        void this.exportSessions({ overwrite: this.settings.overwriteExisting });
      }
    });

    this.addCommand({
      id: 'rebuild-archived-sessions',
      name: 'Rebuild archived sessions',
      callback: () => {
        void this.exportSessions({ overwrite: true });
      }
    });

    this.addRibbonIcon('archive', 'Export archived sessions', () => {
      void this.exportSessions({ overwrite: this.settings.overwriteExisting });
    });

    this.addSettingTab(new CodexSessionArchiveSettingTab(this.app, this));
  }

  async loadSettings(): Promise<void> {
    const savedData: unknown = await this.loadData();
    this.settings = normalizeSettings(savedData);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async exportSessions(options: { overwrite: boolean }): Promise<void> {
    try {
      const vaultBasePath = getVaultBasePath(this.app);
      const codexHome = expandHome(this.settings.codexHome);
      const outputRoot = vaultPath(vaultBasePath, this.settings.outputFolder);
      fs.mkdirSync(outputRoot, { recursive: true });

      const stats = exportCodexSessions({
        codexHome,
        outputRoot,
        includeActiveSessions: this.settings.includeActiveSessions,
        overwriteExisting: options.overwrite,
        includeTools: this.settings.includeTools,
        includeSystem: this.settings.includeSystem,
        toolSummaries: this.settings.toolSummaries,
        classicFormat: this.settings.classicFormat
      });

      new Notice(
        `Codex export complete: ${stats.wrote} written, ${stats.skipped} skipped, ${stats.images} images, ${stats.totalFound} found.`
      );
    } catch (error) {
      console.error('[codex-session-archive] export failed', error);
      new Notice(`Codex export failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

class CodexSessionArchiveSettingTab extends PluginSettingTab {
  plugin: CodexSessionArchivePlugin;

  constructor(app: App, plugin: CodexSessionArchivePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName('Session export').setHeading();

    new Setting(containerEl)
      .setName('Codex home')
      .setDesc('Path to the Codex data directory, usually ~/.codex.')
      .addText((text) => {
        text
          .setPlaceholder('~/.codex')
          .setValue(this.plugin.settings.codexHome)
          .onChange(async (value) => {
            this.plugin.settings.codexHome = value.trim() || DEFAULT_SETTINGS.codexHome;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('Output folder')
      .setDesc('Vault-relative folder where Markdown exports are written.')
      .addText((text) => {
        text
          .setPlaceholder('Archive/Codex Sessions')
          .setValue(this.plugin.settings.outputFolder)
          .onChange(async (value) => {
            this.plugin.settings.outputFolder = value.trim() || DEFAULT_SETTINGS.outputFolder;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('Include active sessions')
      .setDesc('Also scan ~/.codex/sessions in addition to archived_sessions.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.includeActiveSessions).onChange(async (value) => {
          this.plugin.settings.includeActiveSessions = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Overwrite existing exports')
      .setDesc('Rewrite existing Markdown files instead of skipping matching codex_session_id values.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.overwriteExisting).onChange(async (value) => {
          this.plugin.settings.overwriteExisting = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Tool summaries')
      .setDesc('Include collapsed summaries for shell commands and file edits.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.toolSummaries).onChange(async (value) => {
          this.plugin.settings.toolSummaries = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Include full tool details')
      .setDesc('Include full tool call arguments and outputs. This can create very large notes.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.includeTools).onChange(async (value) => {
          this.plugin.settings.includeTools = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Include system messages')
      .setDesc('Include system, developer, and environment messages.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.includeSystem).onChange(async (value) => {
          this.plugin.settings.includeSystem = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Classic role headings')
      .setDesc('Use explicit User/Assistant headings instead of the copy-as-Markdown style.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.classicFormat).onChange(async (value) => {
          this.plugin.settings.classicFormat = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Export now')
      .setDesc('Run the export using the current settings.')
      .addButton((button) => {
        button.setButtonText('Export').setCta().onClick(() => {
          void this.plugin.exportSessions({ overwrite: this.plugin.settings.overwriteExisting });
        });
      });
  }
}

function normalizeSettings(value: unknown): CodexSessionArchiveSettings {
  if (!isRecord(value)) return { ...DEFAULT_SETTINGS };
  const savedOutputFolder = typeof value.outputFolder === 'string' ? value.outputFolder : DEFAULT_SETTINGS.outputFolder;
  return {
    codexHome: typeof value.codexHome === 'string' ? value.codexHome : DEFAULT_SETTINGS.codexHome,
    outputFolder: savedOutputFolder === LEGACY_DEFAULT_OUTPUT_FOLDER ? DEFAULT_SETTINGS.outputFolder : savedOutputFolder,
    includeActiveSessions: typeof value.includeActiveSessions === 'boolean'
      ? value.includeActiveSessions
      : DEFAULT_SETTINGS.includeActiveSessions,
    overwriteExisting: typeof value.overwriteExisting === 'boolean'
      ? value.overwriteExisting
      : DEFAULT_SETTINGS.overwriteExisting,
    includeTools: typeof value.includeTools === 'boolean' ? value.includeTools : DEFAULT_SETTINGS.includeTools,
    includeSystem: typeof value.includeSystem === 'boolean' ? value.includeSystem : DEFAULT_SETTINGS.includeSystem,
    toolSummaries: typeof value.toolSummaries === 'boolean' ? value.toolSummaries : DEFAULT_SETTINGS.toolSummaries,
    classicFormat: typeof value.classicFormat === 'boolean' ? value.classicFormat : DEFAULT_SETTINGS.classicFormat
  };
}

function exportCodexSessions(options: {
  codexHome: string;
  outputRoot: string;
  includeActiveSessions: boolean;
  overwriteExisting: boolean;
  includeTools: boolean;
  includeSystem: boolean;
  toolSummaries: boolean;
  classicFormat: boolean;
}): ExportStats {
  const rows = sessionRows(options.codexHome, options.includeActiveSessions);
  const existingBySessionId = options.overwriteExisting
    ? new Map<string, string>()
    : existingExportsBySessionId(options.outputRoot);
  const stats: ExportStats = { totalFound: rows.length, wrote: 0, skipped: 0, images: 0 };

  for (const row of rows) {
    const existingFile = existingBySessionId.get(row.id);
    if (existingFile) {
      stats.skipped += 1;
      continue;
    }

    const markdown = renderMarkdown(row.file, {
      codexHome: options.codexHome,
      includeTools: options.includeTools,
      includeSystem: options.includeSystem,
      toolSummaries: options.toolSummaries,
      classicFormat: options.classicFormat
    });
    const title = firstMarkdownHeading(markdown) || row.title || row.id;
    const outFile = outputPath(row, title, options.outputRoot);

    if (fs.existsSync(outFile) && !options.overwriteExisting) {
      stats.skipped += 1;
      continue;
    }

    const withFrontmatter = `${frontmatter(row, title)}${markdown}`;
    const processed = materializeBase64Images(withFrontmatter, outFile);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, processed.markdown, 'utf8');
    stats.wrote += 1;
    stats.images += processed.imageCount;
  }

  return stats;
}

function getVaultBasePath(app: App): string {
  if (!(app.vault.adapter instanceof FileSystemAdapter)) {
    throw new Error('This plugin requires the desktop file system adapter.');
  }
  return app.vault.adapter.getBasePath();
}

function vaultPath(vaultBasePath: string, vaultRelativePath: string): string {
  const relative = vaultRelativePath.trim().replace(/^[/\\]+/, '');
  const fullPath = path.resolve(vaultBasePath, relative);
  const resolvedVault = path.resolve(vaultBasePath);
  if (fullPath !== resolvedVault && !fullPath.startsWith(`${resolvedVault}${path.sep}`)) {
    throw new Error('Output folder must stay inside the current vault.');
  }
  return fullPath;
}

function expandHome(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function safeJson(line: string, source: string, lineNumber: number): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    throw new Error(`${source}:${lineNumber}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readJsonl(file: string): Record<string, unknown>[] {
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => safeJson(line, file, index + 1) as Record<string, unknown>);
}

function listJsonlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listJsonlFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push(fullPath);
    }
  }
  return files;
}

function listMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(fullPath);
    }
  }
  return files;
}

function readIndex(codexHome: string): Map<string, Record<string, unknown>> {
  const indexPath = path.join(codexHome, 'session_index.jsonl');
  const byId = new Map<string, Record<string, unknown>>();
  if (!fs.existsSync(indexPath)) return byId;

  for (const item of readJsonl(indexPath)) {
    const id = stringProp(item, 'id');
    if (!id) continue;
    const previous = byId.get(id);
    const updatedAt = stringProp(item, 'updated_at');
    if (!previous || updatedAt >= stringProp(previous, 'updated_at')) {
      byId.set(id, item);
    }
  }

  return byId;
}

function sessionMeta(file: string): Record<string, unknown> {
  for (const item of readJsonl(file).slice(0, 30)) {
    if (stringProp(item, 'type') === 'session_meta') {
      const payload = item.payload;
      return isRecord(payload) ? payload : {};
    }
  }
  return {};
}

function sessionRows(codexHome: string, includeActiveSessions: boolean): SessionRow[] {
  const index = readIndex(codexHome);
  const files = [
    ...listJsonlFiles(path.join(codexHome, 'archived_sessions')),
    ...(includeActiveSessions ? listJsonlFiles(path.join(codexHome, 'sessions')) : [])
  ];

  const rows = files.map((file) => {
    const meta = sessionMeta(file);
    const id = stringProp(meta, 'id') || path.basename(file, '.jsonl');
    const indexed = index.get(id) || {};
    const stat = fs.statSync(file);
    return {
      file,
      id,
      created: stringProp(meta, 'timestamp'),
      updated: stringProp(indexed, 'updated_at'),
      cwd: stringProp(meta, 'cwd'),
      title: stringProp(indexed, 'thread_name'),
      mtimeMs: stat.mtimeMs,
      projectName: '',
      projectFolder: ''
    };
  }).sort((a, b) => String(a.created || a.updated || a.file).localeCompare(String(b.created || b.updated || b.file)));

  attachProjectFolders(rows);
  return rows;
}

function attachProjectFolders(rows: SessionRow[]): void {
  const cwdByBaseName = new Map<string, Set<string>>();

  for (const row of rows) {
    const projectName = projectNameFromCwd(row.cwd);
    row.projectName = projectName;
    const cwdKey = row.cwd || '(unknown)';
    const seen = cwdByBaseName.get(projectName) || new Set<string>();
    seen.add(cwdKey);
    cwdByBaseName.set(projectName, seen);
  }

  for (const row of rows) {
    const safeProjectName = safeFileName(row.projectName || 'unknown-workdir', 80);
    const cwdKeyCount = cwdByBaseName.get(row.projectName)?.size || 0;
    row.projectFolder = cwdKeyCount > 1 && row.cwd
      ? `${safeProjectName}-${shortHash(row.cwd)}`
      : safeProjectName;
  }
}

function projectNameFromCwd(cwd: string): string {
  if (!cwd) return 'unknown-workdir';
  const normalized = path.normalize(cwd);
  const baseName = path.basename(normalized);
  return baseName || safeFileName(normalized, 80) || 'unknown-workdir';
}

function outputPath(row: SessionRow, title: string, outputRoot: string): string {
  const date = String(row.created || row.updated || new Date(row.mtimeMs).toISOString()).slice(0, 10);
  const shortId = safeFileName(row.id).slice(0, 8) || 'no-id';
  const slug = safeFileName(row.title || title || row.id, 64);
  return path.join(outputRoot, row.projectFolder || 'unknown-workdir', `${date} ${slug} ${shortId}.md`);
}

function existingExportsBySessionId(outputRoot: string): Map<string, string> {
  const byId = new Map<string, string>();
  for (const file of listMarkdownFiles(outputRoot)) {
    const header = fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(0, 40).join('\n');
    const match = header.match(/^codex_session_id:\s*"?([^"\n]+)"?\s*$/m);
    if (match) byId.set(match[1], file);
  }
  return byId;
}

function renderMarkdown(file: string, options: {
  codexHome: string;
  includeTools: boolean;
  includeSystem: boolean;
  toolSummaries: boolean;
  classicFormat: boolean;
}): string {
  return options.classicFormat ? renderClassicMarkdown(file, options) : renderCodexMarkdown(file, options);
}

function renderClassicMarkdown(file: string, options: {
  codexHome: string;
  includeTools: boolean;
  includeSystem: boolean;
  toolSummaries: boolean;
}): string {
  const { meta, indexed, chunks, title } = sessionData(file, options);
  const lines: string[] = [`# ${title}`, ''];

  for (const chunk of chunks) {
    if (chunk.kind === 'message') {
      const suffix = chunk.phase ? ` (${chunk.phase})` : '';
      lines.push(`## ${roleLabel(chunk.role)}${suffix}`, '', chunk.text.trimEnd(), '');
    } else if (chunk.kind === 'tool_call') {
      if (!options.includeTools) continue;
      lines.push(`## Tool Call: ${chunk.name || 'tool'}`, '', fenced(prettyJson(chunk.text), 'json'), '');
    } else if (chunk.kind === 'tool_output') {
      if (!options.includeTools) continue;
      lines.push(`## Tool Output${chunk.callId ? `: ${chunk.callId}` : ''}`, '', fenced(chunk.text, 'text'), '');
    }
  }

  void meta;
  void indexed;
  return lines.join('\n').replace(/\n{4,}/g, '\n\n\n').trimEnd() + '\n';
}

function renderCodexMarkdown(file: string, options: {
  codexHome: string;
  includeTools: boolean;
  includeSystem: boolean;
  toolSummaries: boolean;
}): string {
  const { chunks, title } = sessionData(file, options);
  const lines: string[] = [`# ${title}`, ''];

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (chunk.kind === 'message') {
      if (chunk.role === 'user') {
        lines.push(asBlockquote(chunk.text));
      } else if (chunk.role === 'assistant') {
        lines.push(chunk.text.trimEnd());
      } else if (options.includeSystem) {
        lines.push(renderCallout(roleLabel(chunk.role), fenced(chunk.text, 'text'), 'info'));
      }
      lines.push('');
      continue;
    }

    if (chunk.kind === 'tool_call') {
      const calls: SessionChunk[] = [];
      while (i < chunks.length && chunks[i].kind === 'tool_call') {
        calls.push(chunks[i]);
        i += 1;
      }
      i -= 1;

      if (options.toolSummaries) {
        const summary = renderToolCallSummary(calls);
        if (summary) lines.push(summary, '');
      }
      continue;
    }

    if (chunk.kind === 'tool_output' && options.includeTools) {
      lines.push(renderCallout('Tool output', fenced(chunk.text, 'text'), 'example'), '');
    }
  }

  return lines.join('\n').replace(/\n{4,}/g, '\n\n\n').trimEnd() + '\n';
}

function sessionData(file: string, options: {
  codexHome: string;
  includeTools: boolean;
  includeSystem: boolean;
  toolSummaries: boolean;
}): SessionData {
  const items = readJsonl(file);
  let meta: Record<string, unknown> = {};
  const chunks: SessionChunk[] = [];

  for (const item of items) {
    if (stringProp(item, 'type') === 'session_meta') {
      meta = isRecord(item.payload) ? item.payload : {};
      continue;
    }

    if (stringProp(item, 'type') !== 'response_item' || !isRecord(item.payload)) continue;
    const payload = item.payload;
    const payloadType = stringProp(payload, 'type');

    if (payloadType === 'message') {
      const text = textFromContent(payload.content);
      const role = stringProp(payload, 'role');
      if (shouldSkipMessage(role, text, options.includeSystem)) continue;
      chunks.push({
        kind: 'message',
        role,
        phase: stringProp(payload, 'phase'),
        text
      });
      continue;
    }

    if ((options.includeTools || options.toolSummaries) && payloadType === 'function_call') {
      chunks.push({
        kind: 'tool_call',
        name: stringProp(payload, 'name') || 'tool',
        text: stringProp(payload, 'arguments')
      });
      continue;
    }

    if ((options.includeTools || options.toolSummaries) && payloadType === 'function_call_output') {
      chunks.push({
        kind: 'tool_output',
        callId: stringProp(payload, 'call_id'),
        text: stringProp(payload, 'output')
      });
    }
  }

  const index = readIndex(options.codexHome);
  const indexed = index.get(stringProp(meta, 'id')) || {};
  const title = firstUserTitle(chunks) || stringProp(indexed, 'thread_name') || stringProp(meta, 'id') || path.basename(file, '.jsonl');
  return { meta, indexed, chunks, title };
}

function textFromContent(content: unknown): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!isRecord(part)) return '';
      if (typeof part.text === 'string') return part.text;
      if (typeof part.input_text === 'string') return part.input_text;
      if (typeof part.output_text === 'string') return part.output_text;
      if (typeof part.image_url === 'string') return `![image](${part.image_url})`;
      if (typeof part.path === 'string') return part.path;
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function shouldSkipMessage(role: string, text: string, includeSystem: boolean): boolean {
  if (!includeSystem && role !== 'user' && role !== 'assistant') return true;
  const trimmed = text.trim();
  if (!includeSystem && trimmed.startsWith('<environment_context>')) return true;
  if (!includeSystem && trimmed.startsWith('<permissions instructions>')) return true;
  if (!includeSystem && trimmed.startsWith('<app-context>')) return true;
  return trimmed.length === 0;
}

function materializeBase64Images(markdown: string, outFile: string): { markdown: string; imageCount: number } {
  const mediaDir = path.join(path.dirname(outFile), 'media');
  const markdownStem = safeFileName(path.basename(outFile, '.md'), 48);
  const dataImagePattern = `data:image\\/[A-Za-z0-9.+-]+(?:;[^,\\s)>"']*)*;base64,[A-Za-z0-9+/=_-]+`;
  const markdownImageRe = new RegExp(`!\\[([^\\]]*)\\]\\(<?(${dataImagePattern})>?\\)`, 'g');
  const markdownLinkRe = new RegExp(`(?<!!)\\[([^\\]]*)\\]\\(<?(${dataImagePattern})>?\\)`, 'g');
  const htmlImageRe = new RegExp(`(<img\\b[^>]*?\\bsrc=)(["'])(${dataImagePattern})\\2([^>]*>)`, 'gi');
  const bareImageRe = new RegExp(`(^|[\\s>])(${dataImagePattern})(?=$|[\\s<])`, 'g');
  let imageCount = 0;

  function writeImage(dataUri: string): string | null {
    const parsed = parseDataImageUri(dataUri);
    if (!parsed) return null;
    imageCount += 1;
    const hash = crypto.createHash('sha1').update(parsed.buffer).digest('hex').slice(0, 10);
    const fileName = `${markdownStem}-image-${String(imageCount).padStart(2, '0')}-${hash}.${parsed.extension}`;
    const imagePath = path.join(mediaDir, fileName);
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(imagePath, parsed.buffer);
    return `media/${fileName}`;
  }

  let replaced = markdown.replace(markdownImageRe, (full: string, alt: string, dataUri: string) => {
    const imagePath = writeImage(dataUri);
    return imagePath ? `![${alt}](<${imagePath}>)` : full;
  });

  replaced = replaced.replace(markdownLinkRe, (full: string, label: string, dataUri: string) => {
    const imagePath = writeImage(dataUri);
    return imagePath ? `![${label}](<${imagePath}>)` : full;
  });

  replaced = replaced.replace(htmlImageRe, (full: string, prefix: string, quote: string, dataUri: string, suffix: string) => {
    const imagePath = writeImage(dataUri);
    return imagePath ? `${prefix}${quote}${imagePath}${quote}${suffix}` : full;
  });

  replaced = replaced.replace(bareImageRe, (full: string, prefix: string, dataUri: string) => {
    const imagePath = writeImage(dataUri);
    return imagePath ? `${prefix}![](<${imagePath}>)` : full;
  });

  return { markdown: replaced, imageCount };
}

function parseDataImageUri(dataUri: string): { extension: string; buffer: Buffer } | null {
  const match = dataUri.match(/^data:image\/([A-Za-z0-9.+-]+)(?:;[^,]*)*;base64,([A-Za-z0-9+/=_-]+)$/);
  if (!match) return null;
  const base64 = match[2].replace(/-/g, '+').replace(/_/g, '/');
  return {
    extension: imageExtension(match[1]),
    buffer: Buffer.from(base64, 'base64')
  };
}

function imageExtension(mimeSubtype: string): string {
  const subtype = mimeSubtype.toLowerCase();
  if (subtype === 'jpeg' || subtype === 'pjpeg') return 'jpg';
  if (subtype === 'svg+xml') return 'svg';
  if (/^[a-z0-9]+$/.test(subtype)) return subtype;
  return 'img';
}

function frontmatter(row: SessionRow, title: string): string {
  const lines = ['---', `title: ${yamlQuote(title)}`];
  if (row.created) lines.push(`created: ${yamlQuote(row.created)}`);
  if (row.updated) lines.push(`updated: ${yamlQuote(row.updated)}`);
  lines.push(`codex_session_id: ${yamlQuote(row.id)}`);
  if (row.projectName) lines.push(`codex_project: ${yamlQuote(row.projectName)}`);
  if (row.cwd) lines.push(`codex_cwd: ${yamlQuote(row.cwd)}`);
  lines.push(`codex_source: ${yamlQuote(row.file)}`);
  lines.push('tags:', '  - codex', '  - codex/archived', '---', '');
  return lines.join('\n');
}

function renderToolCallSummary(calls: SessionChunk[]): string {
  const patchSummary = summarizePatchCalls(calls);
  if (patchSummary) return patchSummary;

  const commandCalls = calls.filter((call) => call.name === 'exec_command');
  if (commandCalls.length === calls.length && commandCalls.length > 0) {
    const entries: string[] = [];
    for (let index = 0; index < commandCalls.length; index += 1) {
      const call = commandCalls[index];
      const args = parseMaybeJson(call.text);
      entries.push(renderCommandEntry(stringProp(args, 'cmd') || call.text || '', index + 1, commandCalls.length));
    }
    return renderCallout(
      `Ran ${commandCalls.length} command${commandCalls.length === 1 ? '' : 's'}`,
      entries.join('\n\n'),
      'example'
    );
  }

  return '';
}

function renderCommandEntry(cmd: string, index: number, total: number): string {
  const text = cmd.trim();
  const label = total === 1 ? '**Command**' : `**Command ${index}**`;
  return [label, '', fenced(text, 'bash')].join('\n');
}

function summarizePatchCalls(calls: SessionChunk[]): string | null {
  if (!calls.every((call) => call.name === 'apply_patch')) return null;

  const files: { action: string; file: string }[] = [];
  for (const call of calls) {
    const patch = call.text || '';
    for (const match of patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)) {
      files.push({ action: match[1], file: match[2].trim() });
    }
  }

  if (files.length === 0) return null;

  const added = files.filter((file) => file.action === 'Add');
  const updated = files.filter((file) => file.action === 'Update');
  const deleted = files.filter((file) => file.action === 'Delete');
  const parts: string[] = [];
  if (added.length) parts.push(`Created ${added.length} file${added.length === 1 ? '' : 's'}`);
  if (updated.length) parts.push(`edited ${updated.length} file${updated.length === 1 ? '' : 's'}`);
  if (deleted.length) parts.push(`deleted ${deleted.length} file${deleted.length === 1 ? '' : 's'}`);

  const lines: string[] = [];
  for (const item of files) {
    const verb = item.action === 'Add' ? 'Wrote' : item.action === 'Update' ? 'Edited' : 'Deleted';
    lines.push(`- ${verb} \`${escapeInlineCode(item.file)}\``);
  }
  return renderCallout(parts.join(', '), lines.join('\n'), 'example');
}

function renderCallout(title: string, body: string, type: string): string {
  const cleanTitle = title.replace(/\r?\n/g, ' ').trim() || 'Details';
  const cleanType = type.replace(/[^a-zA-Z0-9_-]/g, '') || 'info';
  const bodyLines = body.trimEnd().split(/\r?\n/);
  return [`> [!${cleanType}]- ${cleanTitle}`, ...bodyLines.map((line) => (line ? `> ${line}` : '>'))].join('\n');
}

function firstMarkdownHeading(markdown: string): string {
  const match = markdown.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : '';
}

function firstUserTitle(chunks: SessionChunk[]): string {
  const first = chunks.find((chunk) => chunk.kind === 'message' && chunk.role === 'user');
  if (!first) return '';
  return normalizeHeadingText(first.text) || '';
}

function normalizeHeadingText(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\/#:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function safeFileName(value: string, maxLength = 80): string {
  const cleaned = replaceControlCharacters(String(value || ''))
    .replace(/[\\/:*?"<>|#^[\]]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .replace(/[ .-]+$/g, '');
  return cleaned || 'untitled';
}

function roleLabel(role?: string): string {
  if (role === 'user') return 'User';
  if (role === 'assistant') return 'Assistant';
  if (role === 'system') return 'System';
  if (role === 'developer') return 'Developer';
  return role || 'Message';
}

function asBlockquote(text: string): string {
  const lines = text.trimEnd().split(/\r?\n/);
  return lines.map((line) => (line ? `> ${line}` : '>')).join('\n');
}

function fenced(value: string, language: string): string {
  const text = String(value || '');
  const fence = text.includes('```') ? '````' : '```';
  return `${fence}${language || ''}\n${text.replace(/\s+$/, '')}\n${fence}`;
}

function yamlQuote(value: string): string {
  return `"${String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function escapeInlineCode(text: string): string {
  return String(text || '').replace(/`/g, '\\`').replace(/\r?\n/g, ' ');
}

function prettyJson(value: string): string {
  if (!value) return '';
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function parseMaybeJson(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value || '{}');
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function replaceControlCharacters(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.charCodeAt(index);
    result += codePoint < 32 || codePoint === 127 ? ' ' : value[index];
  }
  return result;
}

function shortHash(value: string): string {
  return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 8);
}

function stringProp(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
