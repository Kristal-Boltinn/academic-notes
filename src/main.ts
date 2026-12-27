import { ReferencePreviews } from './ui/reference-preview';
import { Knowledge } from './ui/knowledge';
import { printRules } from './export/publication';
import { reviewPdf } from './ui/pdf-review';
import { typographyValues } from './typography/preferences';
import { patchNativeBlocks, restoreNativeBlocks, type NativeBlockSave } from './indexing/native-blocks';
import { maintainRenamedPaths } from './workspace/refactor';
import { RenameReferencePicker } from './ui/rename-reference';
import { prepareMathLinks } from './export/math-links';
import { markMathContinuations } from './typography/continuations';
import { paletteValues, selectedPalette, basePalette, appearanceRoles, migratePaletteSettings } from './rendering/palettes';
import { algorithmProcessor, algorithmRecord, finishAlgorithms } from './algorithms/render';
import algorithmCss from './styles/algorithms.css';
import { t, setLanguage, language } from './i18n';
import type { EditorView } from '@codemirror/view';
import { Prec, type StateEffectType } from '@codemirror/state';
import type { ParsedNote, SourceRecord, NoteGraph } from './indexing/engine';
import type { Editor, MarkdownPostProcessorContext } from 'obsidian';
export interface ExportSelection { files: { file: TFile; title: string }[]; options: { book: boolean; title: string; subtitle: string; tocDepth: number } }
import * as Obs from 'obsidian';
import { Plugin, Setting, Notice, TFile, MarkdownView, MarkdownRenderer, Component, MarkdownRenderChild, Modal, normalizePath } from 'obsidian';
import Engine from './indexing/engine';
import DocCore from './export/document';
import { DEFAULTS, type AcademicSettingsData } from './settings';
import { titleRecord, mediaRecord, renderFragment, createLiveExtension, allNodes } from './rendering/adapters';
import { createLiveParagraphExtension } from './typography/live';
import { updateFigureImageRatio } from './rendering/figure-layout';
import { appearanceVariables } from './rendering/custom-appearance';
import { reviewBookReferences } from './ui/book';
import { ProgressModal, ReferencePicker, ReferenceSuggest, BookPicker, EnvironmentModal } from './ui/modals';
import { AcademicSettings } from './ui/settings-tab';
import { exportPdf, pdfAvailability } from './export/pdf';
import { waitForTikz } from './export/tikz';
import { openDiagramEditor, diagramProcessor } from './ui/diagram-modal';
import { createParagraphLayoutController, hasParagraphSelection, restoreParagraphs } from './typography/dom';
import { editorFragment } from './rendering/editor-dom';
import { LayoutRecorder, traceLayout, type LayoutReport } from './diagnostics/layout';
import { frontmatter, noteEditor, editNote, replaceBuffer, currentRecord, labelInsertion } from './workspace/notes';
import { visibleTypographyStatus } from './typography/status';
import { ReferenceAuditModal, CatalogModal, ProfileModal, refreshCatalog, renameCatalogSources, showCatalogStatus } from './ui/workspace-tools';
import diagramCss from './styles/diagrams.css';
import typographyCss from './styles/typography.css';
import calloutCss from './styles/callouts.css';
import layoutCss from '../snippets/academic-layout.css';
import documentCss from './styles/document.css';
const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));
const jsonSafe = (obj: unknown) => JSON.stringify(obj).replace(/</g, '\\u003c').replace(/&/g, '\\u0026');
function safeFolder(value: unknown) {
    const raw = (typeof value === 'string' ? value : '').trim().replace(/\\/g, '/');
        // eslint-disable-next-line no-control-regex -- Reject Windows filename control characters.
    if (!raw || raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.split('/').some(p => p === '..') || /[<>:"|?*\x00-\x1f]/.test(raw))
        throw new Error(t("导出目录须为库内相对路径，不允许 .. 或绝对路径。"));
    return normalizePath(raw);
}
function dataUrl(blob: Blob) { return new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(typeof r.result === 'string' ? r.result : ''); r.onerror = () => reject(r.error || new Error('Unable to read image data')); r.readAsDataURL(blob); }); }
export default class AcademicNotes extends Plugin {
    knowledge = new Knowledge(this);
    errors: { time: string; where: string; message: string; stack: string }[] = [];
    graph: NoteGraph | null = null;
    revision = 0;
    active = false;
    liveExtension = false;
    busy = false;
    indexRunning = false;
    rerun = false;
    indexPromise: Promise<void> | undefined;
    indexTimer: number | undefined;
    catalogRenameQueue: Promise<void> = Promise.resolve();
    indexReady = false;
    previewPaused = false;
    indexMetrics = { files: 0, parsed: 0, reused: 0, read: 0, refreshed: 0, durationMs: 0, graphRebuilt: false };
    private graphKey = '';
    private renderKey = '';
    private renderStates = new Map<string, { source: string; labels: string }>();
    private readerPaths = new Map<() => void, string>();
    appearanceBefore: { palette: string | null; profile?: string | null; classes: Record<string, boolean>; variables: Record<string, [string, string]> };
    editorViews = new Set<EditorView>();
    readers = new Set<() => void>();
    readerUnloads = new Set<() => void>();
    paragraphLayouts = new Set<ReturnType<typeof createParagraphLayoutController>>();
    parsed = new Map<string, ParsedNote>();
    nativeBlockSaves = new Map<string, NativeBlockSave>();
    private refreshRetries = new Map<EditorView, { revision: number; timer: number }>();
    dirty = new Map<string, true>();
    pdfJobs = new Set<AbortController>();
    themeObserver: MutationObserver;
    refreshEffect: StateEffectType<number>;
    lastPdfExport?: { status: string; time: string; output?: string; message?: string; report?: unknown };
    settings: AcademicSettingsData;
    layoutDiagnostics?: LayoutRecorder;
    layoutDiagnosticPath?: string;
    private layoutReport?: LayoutReport;
    private layoutWrite: Promise<void> = Promise.resolve();
    async onload() {
        setLanguage(Obs.getLanguage());
        this.errors = [];
        this.graph = null;
        this.revision = 0;
        this.active = true;
        this.indexReady = false;
        this.busy = false;
        this.indexRunning = false;
        this.appearanceBefore = { palette: document.body.getAttribute('data-an-palette'), profile: document.body.getAttribute('data-an-profile'), classes: Object.fromEntries(['an-active', 'an-prose-indent', 'an-match-paragraph-spacing', 'phb-neutral-body', 'phb-no-motif'].map(c => [c, document.body.classList.contains(c)])), variables: Object.fromEntries(appearanceVariables.map(k => [k, [document.body.style.getPropertyValue(k), document.body.style.getPropertyPriority(k)]])) };
        this.editorViews = new Set();
        this.readers = new Set();
        this.readerUnloads = new Set();
        this.paragraphLayouts = new Set();
        this.parsed = new Map();
        this.nativeBlockSaves = new Map();
        this.refreshRetries = new Map();
        this.dirty = new Map();
        this.pdfJobs = new Set();
        try {
            const loaded: unknown = await this.loadData();
            const data = loaded && typeof loaded === 'object' ? loaded as Record<string, unknown> : {};
            this.settings = Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, typeof data[key] === typeof value ? data[key] : value])) as AcademicSettingsData;
        }
        catch (e) {
            this.settings = { ...DEFAULTS };
            this.recordError(t("读取 data.json（已回退默认值）"), e);
        }
        try {
            const referencesMigrated=Engine.migrateReferenceFormats(this.settings), palettesMigrated=migratePaletteSettings(this.settings);
            if (referencesMigrated || palettesMigrated) await this.saveData(this.settings);
        }
        catch (error) { this.recordError(t('保存配色迁移'), error); }
        // Registration does not depend on the PDF runtime or other plugins.
        if (Obs.Platform.isDesktopApp) {
            this.addCommand({ id: 'export-current-pdf', name: t("直接导出当前笔记为 PDF"), callback: () => this.exportActive(false, true) });
            this.addCommand({ id: 'export-selected-pdf', name: t("选择多篇笔记并导出合订本 PDF"), callback: () => new BookPicker(this).open() });
            this.addCommand({ id: 'export-book-pdf', name: t("按 phb-book 清单导出 PDF"), callback: () => this.exportActive(true, true) });
        }
        this.addCommand({ id: 'export-current', name: t("导出当前笔记为 HTML 快照"), callback: () => this.exportActive(false, false) });
        this.addCommand({ id: 'export-book', name: t("按 phb-book 清单导出 HTML 快照"), callback: () => this.exportActive(true, false) });
        this.addCommand({ id: 'diagnostics', name: t("检查插件状态与导出环境"), callback: () => this.diagnostics() });
        this.knowledge.start();
        this.addCommand({ id: 'check-references', name: t('检查学术引用'), callback: () => new ReferenceAuditModal(this).open() });
        this.addCommand({ id: 'edit-book-manifest', name: t('新建或编辑合订本清单'), callback: () => new BookPicker(this).open() });
        this.addCommand({ id: 'create-academic-index', name: t('生成学术索引笔记'), callback: () => new CatalogModal(this).open() });
        this.addCommand({ id: 'update-academic-index', name: t('更新当前学术索引笔记'), callback: () => { void refreshCatalog(this).catch(error => this.fail(t('更新当前学术索引笔记'), error)); } });
        this.addCommand({ id: 'share-style-profile', name: t('分享配色与环境方案'), callback: () => new ProfileModal(this).open() });
        this.addCommand({ id: 'toggle-preview-pause', name: t('暂停或恢复实时预览增强（本次会话）'), callback: () => this.togglePreviewPause() });
        this.addCommand({ id: 'start-layout-diagnostics', name: t('开始记录排版与滚动诊断（90 秒）'), callback: () => { void this.startLayoutDiagnostics().catch(e => this.fail(t('排版与滚动诊断'), e)); } });
        this.addCommand({ id: 'stop-layout-diagnostics', name: t('停止并保存排版与滚动诊断'), callback: () => { void this.stopLayoutDiagnostics().catch(e => this.fail(t('排版与滚动诊断'), e)); } });
        this.addCommand({ id: 'refresh', name: t("重建定理公式索引并刷新引用"), callback: () => { this.parsed.clear(); this.rebuild().then(() => new Notice(t("索引已重建。"))).catch(e => this.fail(t("重建索引"), e)); } });
        this.addCommand({ id: 'rename-reference-label', name:t('重命名学术标签'),callback:()=>{void this.rebuild().then(()=>new RenameReferencePicker(this).open()).catch(e=>this.fail(t('重命名学术标签'),e));} });
        this.addCommand({ id: 'insert-reference', name: t("插入定理、公式或图表引用"), editorCallback: (editor, view) => new ReferencePicker(this, editor, view.file).open() });
        this.addCommand({ id: 'label-block', name: t("为光标所在公式、定理或图表添加块 ID"), editorCallback: (editor, view) => this.labelBlock(editor, view.file) });
        this.addCommand({ id: 'insert-environment', name: t('插入学术环境'), editorCallback: editor => new EnvironmentModal(this.app, editor, Engine.environments(this.settings)).open() });
        this.addCommand({ id: 'edit-diagram', name: t('插入或编辑交换图（Beta）'), editorCallback: editor => { try { openDiagramEditor(this.app, editor); } catch (error) { this.fail(t('编辑交换图'), error); } } });
        this.registerMarkdownCodeBlockProcessor('academic-diagram', (source, el, ctx) => diagramProcessor(this.app, source, el, ctx));
        this.registerMarkdownCodeBlockProcessor('algorithm', (source, el) => algorithmProcessor(source, el, this.settings.algorithmLineNumbers));
        this.addSettingTab(new AcademicSettings(this.app, this));
        this.registerMarkdownPostProcessor((el, ctx) => this.postprocess(el, ctx), 110);
        const tocProcessor = (source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) => {
            if (el.closest('.phb-export-stage')) {
                el.className = 'phb-toc-placeholder';
                return;
            }
            const depth = Number(source.match(/[1-6]/)?.[0]) || this.settings.tocDepth;
            return this.renderToc(el, ctx, depth);
        };
        try {
            this.registerMarkdownCodeBlockProcessor('academic-toc', tocProcessor);
        }
        catch (e) {
            if (!/already registered/i.test(String(e instanceof Error ? e.message : String(e))))
                throw e;
            this.recordError(t("academic-toc 已被占用；保留 [toc] 和编号功能"), e);
        }
        try {
            // Obsidian's own Live Preview link decorations hide `[[` / `]]` with higher default
            // precedence; a partially covered replace decoration loses its widget, leaving an empty
            // gap after the first edit. Give the reference widgets the highest precedence.
            this.registerEditorExtension([Prec.highest(createLiveExtension(this)), createLiveParagraphExtension(this)]);
            this.liveExtension = true;
        }
        catch (e) {
            this.liveExtension = false;
            this.recordError(t("加载实时预览扩展（阅读模式仍可用）"), e);
        }
        if (Obs.EditorSuggest)
            this.registerEditorSuggest(new ReferenceSuggest(this));
        this.registerEvent(this.app.metadataCache.on('changed', file => { if (file && !this.included(file)) return;
            if (file) this.dirty.set(file.path, true); this.scheduleIndex(); }));
        this.registerEvent(this.app.vault.on('create', file => { if (file instanceof TFile && file.extension === 'md' && this.included(file)) this.scheduleIndex(); }));
        this.registerEvent(this.app.vault.on('delete', file => { if (file instanceof TFile && file.extension === 'md') this.scheduleIndex(); }));
        this.registerEvent(this.app.vault.on('rename', (file, oldPath) => { const newPath = file.path; if(file instanceof TFile && file.extension !== 'md')return; this.catalogRenameQueue = this.catalogRenameQueue.then(async () => {
            await this.knowledge.renamed(oldPath,newPath);
            if(this.settings.maintainReferencePaths)await maintainRenamedPaths(this,oldPath,newPath);
            await renameCatalogSources(this,oldPath,newPath);
        }).catch(e => this.fail(t('维护改名引用'),e)); if (!(file instanceof TFile) || file.extension === 'md') { this.graphKey = ''; this.scheduleIndex(); } }));
        this.registerEvent(this.app.workspace.on('editor-change', (editor, info) => {
            if (info?.file) {
                this.dirty.set(info.file.path, true);
                this.scheduleIndex();
            }
        }));
        if (typeof this.settings.excludedFolders !== 'string')
            this.settings.excludedFolders = '';
        this.applyAppearance();
        new ReferencePreviews(this);
        this.registerDomEvent(document, 'click', event => this.followEquationReference(event), true);
        this.registerDomEvent(document, 'keydown', event => {
            if (event.key === 'Enter' || event.key === ' ')
                this.followEquationReference(event);
        }, true);
        this.themeObserver = new MutationObserver(() => this.applyAppearance());
        this.themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        this.register(() => this.themeObserver.disconnect());
        this.app.workspace.onLayoutReady(() => { if (this.active) {
            this.indexReady = true; this.rebuild().catch(e => this.fail(t("建立索引"), e)); } });
    }
    onunload() {
        this.active = false;
        for (const pending of this.refreshRetries.values()) window.clearTimeout(pending.timer);
        this.refreshRetries.clear();
        for (const path of [...this.nativeBlockSaves.keys()]) this.restoreNativeBlockSave(path);
        if (this.layoutDiagnostics?.running && this.layoutDiagnosticPath) {
            void this.saveLayoutDiagnostics(this.layoutDiagnostics.stop(), this.layoutDiagnosticPath).catch(() => {});
        }
        window.clearTimeout(this.indexTimer);
        for (const unload of this.readerUnloads) unload();
        this.readerUnloads.clear();
        this.readers.clear();
        this.readerPaths.clear();
        for (const layout of this.paragraphLayouts) layout.dispose();
        this.paragraphLayouts.clear();
        for (const job of this.pdfJobs)
            job.abort();
        this.themeObserver?.disconnect();
        const before = this.appearanceBefore;
        if (before) {
            if (before.profile == null) document.body.removeAttribute('data-an-profile'); else document.body.setAttribute('data-an-profile', before.profile);
            if (before.palette === null)
                document.body.removeAttribute('data-an-palette');
            else
                document.body.setAttribute('data-an-palette', before.palette);
            for (const [c, v] of Object.entries(before.classes))
                document.body.classList.toggle(c, Boolean(v));
            for (const [key, [value, priority]] of Object.entries(before.variables)) {
                if (value) document.body.style.setProperty(key, value, priority);
                else document.body.style.removeProperty(key);
            }
        }
        // Restoring native render trees is left to Obsidian when notes are reopened.
    }
    recordError(where: string, error: unknown) { const entry = { time: new Date().toISOString(), where, message: String(error instanceof Error ? error.message : error), stack: error instanceof Error ? error.stack || '' : '' }; this.errors.push(entry); if (this.errors.length > 40)
        this.errors.shift(); console.error('[Academic Notes]', where, error); }
    fail(where: string, error: unknown) { this.recordError(where, error); new Notice(t('{0}失败：{1}\n可运行“检查插件状态与导出环境”。', where, error instanceof Error ? error.message : String(error)), 13000); }
    async saveSettings() { await this.saveData(this.settings); this.applyAppearance(); for (const layout of this.paragraphLayouts) layout.refresh(); this.scheduleIndex(); }
    togglePreviewPause() {
        this.previewPaused = !this.previewPaused;
        for (const view of this.editorViews) this.refreshEditor(view, ++this.revision);
        new Notice(t(this.previewPaused ? '已暂停本次会话的实时预览增强；阅读与导出不受影响。' : '已恢复实时预览增强。'));
    }
    /** Never dispatch while an IME composition is active: the host commits it on compositionend. */
    refreshEditor(view: EditorView, revision: number) {
        if (!this.active) return;
        const pending = this.refreshRetries.get(view);
        if (pending) { pending.revision = revision; return; }
        const run = () => {
            if (!this.active || !this.editorViews.has(view)) return;
            try { view.dispatch({ effects: this.refreshEffect.of(revision) }); }
            catch (error) { this.recordError(t('刷新编辑器'), error); }
        };
        if (!view.composing && !view.compositionStarted) { run(); return; }
        // A composition can last for seconds. Keep one retry chain per editor
        // instead of dropping the refresh after a single 50 ms attempt.
        const entry = { revision, timer: 0 };
        const step = () => {
            if (!this.active || !this.editorViews.has(view)) { this.refreshRetries.delete(view); return; }
            if (view.composing || view.compositionStarted) { entry.timer = window.setTimeout(step, 50); return; }
            this.refreshRetries.delete(view);
            try { view.dispatch({ effects: this.refreshEffect.of(entry.revision) }); }
            catch (error) { this.recordError(t('刷新编辑器'), error); }
        };
        entry.timer = window.setTimeout(step, 50);
        this.refreshRetries.set(view, entry);
    }
    applyAppearance() {
        if (!this.active)
            return;
        const b = document.body, dark = b.classList.contains('theme-dark'), profile = selectedPalette(this.settings, dark ? 'dark' : 'light'), palette = basePalette(this.settings, profile);
        if (b.dataset.anProfile !== profile) b.dataset.anProfile = profile;
        if (b.dataset.anPalette !== palette)
            b.dataset.anPalette = palette;
        const set = (c: string, v: boolean) => { if (b.classList.contains(c) !== v)
            b.classList.toggle(c, v); };
        set('an-active', true);
        set('an-prose-indent', !!this.settings.paragraphIndent);
        set('an-match-paragraph-spacing', !!(this.settings.kpReading && this.settings.kpLivePreview));
        set('phb-neutral-body', !!this.settings.neutralBody);
        set('phb-no-motif', !!this.settings.hideMotif);
        const values:Record<string,string> = { ...paletteValues(this.settings, dark ? 'dark' : 'light'), ...typographyValues(this.settings.typography) };
        this.appearanceBefore.classes ??= {};
        for(const [key,cls] of [['--an-prose-font','an-text-font'],['--an-prose-height','an-text-leading'],['--an-math-size','an-math-scale']]) {
            if(!Object.hasOwn(this.appearanceBefore.classes,cls))this.appearanceBefore.classes[cls]=b.classList.contains(cls);
            set(cls,!!values[key]);
        }
        const keys = new Set([...appearanceVariables, ...Object.keys(values), ...Object.keys(this.appearanceBefore.variables), ...Object.keys(appearanceRoles(this.settings)).flatMap(role => ['color','ink','motif-color','symbol','motif-display'].map(part=>`--an-${part}-${role}`))]);
        for (const key of keys) {
            if (!Object.hasOwn(this.appearanceBefore.variables,key)) this.appearanceBefore.variables[key] = [b.style.getPropertyValue(key), b.style.getPropertyPriority(key)];
            if (values[key]) { if (b.style.getPropertyValue(key) !== values[key]) b.style.setProperty(key,values[key]); }
            else if (b.style.getPropertyValue(key)) b.style.removeProperty(key);
        }
    }
    scheduleIndex() { if (!this.active || !this.indexReady)
        return; window.clearTimeout(this.indexTimer); this.indexTimer = window.setTimeout(() => { void this.rebuild().catch(e => this.fail(t("更新索引"), e)); }, Math.max(150, this.settings.indexDelay || 450)); }
    included(file: TFile) {
        const path = file.path;
        // Generated recordings must not trigger indexing or enter the note graph.
        if (/(?:^|\/)academic-layout-diagnostics-\d+\.md$/.test(path)) return false;
        const excluded = this.settings.excludedFolders.split(/\n/).map(x => x.trim().replace(/\/$/, '')).filter(Boolean);
        return !excluded.some(p => path === p || path.startsWith(p + '/'));
    }
    resolver(name: string, here: string) { return this.app.metadataCache.getFirstLinkpathDest(name, here)?.path || null; }
    async rebuild(): Promise<void> {
        window.clearTimeout(this.indexTimer);
        if (this.indexRunning) {
            this.rerun = true;
            await this.indexPromise;
            return this.rebuild();
        }
        this.indexRunning = true;
        this.indexPromise = (async () => {
            const started = performance.now(), dirty = this.dirty; this.dirty = new Map();
            const metrics = { files: 0, parsed: 0, reused: 0, read: 0, refreshed: 0, durationMs: 0, graphRebuilt: false };
            const graphKey = JSON.stringify(Object.keys(Engine.DEFAULTS).map(key => this.settings[key as keyof AcademicSettingsData]));
            const renderKey = JSON.stringify([graphKey, this.settings.livePreview, this.settings.kpReading, this.settings.kpLivePreview, this.settings.paragraphIndent, this.previewPaused, this.settings.proofTools,this.settings.typography,this.settings.excludedDependencies,this.settings.pendingProofs]);
            let changed = !this.graph || graphKey !== this.graphKey;
            const files = this.app.vault.getMarkdownFiles().filter(f => this.included(f)), notes: ParsedNote[] = [];
            metrics.files = files.length;
            // Open buffers win over a disk read: numbering does not force a save.
            const open = new Map<string, string>();
            for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
                if (leaf.view instanceof MarkdownView && leaf.view.file && leaf.view.getMode() === 'source')
                    open.set(leaf.view.file.path, leaf.view.editor.getValue());
            }
            for (let i = 0; i < files.length; i++) {
                if (!this.active) return;
                const f = files[i], cache = this.app.metadataCache.getFileCache(f) || {};
                const old = this.parsed.get(f.path), fromEditor = open.has(f.path), blocks = JSON.stringify(cache.blocks || {});
                let text: string;
                if (fromEditor) text = open.get(f.path)!;
                else if (old && old._mtime === f.stat.mtime && !old._fromEditor && !dirty.has(f.path)) text = old.source;
                else { text = await this.app.vault.cachedRead(f); metrics.read++; }
                const n = old?.source === text && old._environments === this.settings.customEnvironments && old._blocks === blocks ? old : Engine.parse(f.path, text, cache, this.settings);
                if (n === old) metrics.reused++; else { metrics.parsed++; changed = true; }
                n._blocks = blocks;
                n._mtime = f.stat.mtime;
                n._fromEditor = fromEditor;
                this.parsed.set(f.path, n);
                notes.push(n);
                if (i % 40 === 39)
                    await sleep(0);
            }
            if (!this.active)
                return;
            const paths = new Set(files.map(f => f.path));
            for (const p of [...this.parsed.keys()])
                if (!paths.has(p)) { this.parsed.delete(p); changed = true; this.renderStates.delete(p); this.restoreNativeBlockSave(p); }
            if (changed) { this.graph = Engine.graph(notes, this.settings, (n, h) => this.resolver(n, h)); metrics.graphRebuilt = true; }
            for (const note of notes) this.patchNoteBlocks(note);
            const affected = new Set<string>(), allViews = renderKey !== this.renderKey;
            if(changed||allViews)this.knowledge?.rebuild();
            for (const note of notes) {
                const labels = JSON.stringify([
                    note.records.map(r => [r.key, r.id, r.number, r.referenced, r.rowNumbers, r.rowTags,
                        this.knowledge?.data.proofs.get(r)?.map(proof=>[proof.path,proof.line]),this.knowledge?.data.needs.get(r)?.length,this.knowledge?.data.references.get(r),this.knowledge?.data.proves.get(r)?.line]),
                    note.refs.map(r => {
                        const key = r.block;
                        return [r.targetPath, r.target && Engine.refText(r.target, this.settings, key), r.target ? r.target.rowNumbers?.[key] ?? null : null];
                    })
                ]);
                const previous = this.renderStates.get(note.path);
                if (allViews || changed && note.source.includes('<!-- academic-notes:index:start') || !previous || previous.source !== note.source || previous.labels !== labels) affected.add(note.path);
                this.renderStates.set(note.path, { source: note.source, labels });
            }
            this.graphKey = graphKey; this.renderKey = renderKey;
            if (!changed && !allViews) { metrics.durationMs = Math.round(performance.now() - started); this.indexMetrics = metrics; return; }
            this.revision++;
            for (const refresh of this.readers) {
                const path = this.readerPaths.get(refresh); if (path && !affected.has(path)) continue;
                try {
                    refresh(); metrics.refreshed++;
                }
                catch (e) {
                    this.recordError(t("刷新阅读片段"), e);
                }
            }
            for (const view of this.editorViews) {
                const path = view.state.field(Obs.editorInfoField, false)?.file?.path;
                if (path && !affected.has(path)) continue;
                this.refreshEditor(view, this.revision);
            }
            metrics.durationMs = Math.round(performance.now() - started); this.indexMetrics = metrics;
        })();
        try {
            await this.indexPromise;
        }
        finally {
            this.indexRunning = false;
            if (this.rerun || this.dirty.size) {
                this.rerun = false;
                this.scheduleIndex();
            }
        }
    }
    /**
     * Obsidian's metadata cache attaches an ID in a callout to the outermost
     * callout, and omits IDs on callout title lines and standalone quoted lines.
     * Align its block positions with our records so Page preview and native block
     * navigation show the lemma/equation instead of the enclosing theorem.
     */
    patchNoteBlocks(note: ParsedNote) {
        const file = this.app.vault.getAbstractFileByPath(note.path);
        if (!(file instanceof TFile))
            return;
        const cache = this.app.metadataCache.getFileCache(file);
        if (!cache)
            return;
        let save = this.nativeBlockSaves.get(note.path);
        const hasRecords = [...note.blocks.values()].some(Boolean);
        // Unchanged notes are by far the common case in large vaults; only the
        // first parse or a real cache/file change needs the per-ID walk.
        if (hasRecords && note._blocks !== undefined && save && save.cache === cache && save.blocks === cache.blocks && save.patched === note._blocks && note._nativePatched === note._blocks)
            return;
        if (!hasRecords && !save) {
            note._nativePatched = note._blocks;
            return;
        }
        // A metadata wrapper may be replaced while keeping the same blocks map;
        // keep the original positions in that case. A new map is a new host state.
        if (save && save.cache !== cache) {
            if (save.blocks === cache.blocks) save.cache = cache;
            else save = undefined;
        }
        if (!save || save.blocks !== cache.blocks) {
            save = { cache, blocks: cache.blocks, entries: new Map() };
            this.nativeBlockSaves.set(note.path, save);
        }
        if (hasRecords && note._blocks !== undefined && save.patched === note._blocks && note._nativePatched === note._blocks)
            return;
        try {
            if (patchNativeBlocks(cache, note, save))
                note._blocks = JSON.stringify(cache.blocks || {});
            save.patched = note._blocks;
            note._nativePatched = note._blocks;
            if (!save.entries.size)
                this.nativeBlockSaves.delete(note.path);
        }
        catch (error) { this.recordError(t('修正原生块位置'), error); }
    }
    private restoreNativeBlockSave(path: string) {
        const save = this.nativeBlockSaves.get(path);
        if (!save)
            return;
        this.nativeBlockSaves.delete(path);
        try { restoreNativeBlocks(save); }
        catch (error) { this.recordError(t('恢复原生块位置'), error); }
    }
    postprocess(el: HTMLElement, ctx: MarkdownPostProcessorContext) {
        if (el.closest('.phb-export-stage') || editorFragment(el))
            return;
        let layout: ReturnType<typeof createParagraphLayoutController> | undefined;
        let selectionDeferred = false;
        const refresh = () => {
            // Native callouts also invoke Markdown postprocessors. Only the Live
            // Preview extension may manage their layout after they enter an editor.
            if (editorFragment(el)) {
                traceLayout(el, 'reading.editor-skip');
                if (layout) { layout.dispose(); this.paragraphLayouts.delete(layout); layout = undefined; }
                return;
            }
            if (layout && hasParagraphSelection(el)) { selectionDeferred = true; return; }
            selectionDeferred = false;
            if (layout && !this.settings.kpReading) { layout.dispose(); this.paragraphLayouts.delete(layout); layout = undefined; }
            if (!layout && this.active && this.settings.kpReading) {
                layout = createParagraphLayoutController(el, { enabled: () => this.active && this.settings.kpReading, onError: error => this.recordError(t('段落排版（Beta）'), error) });
                this.paragraphLayouts.add(layout);
            }
            restoreParagraphs(el);
            traceLayout(el, 'reading.render');
            const n = this.graph?.notes.get(ctx.sourcePath);
            if (n) renderFragment(el, n, this.graph, node => ctx.getSectionInfo(node) || ctx.getSectionInfo(el));
            if (n) this.knowledge?.decorate(el,ctx.sourcePath);
            void showCatalogStatus(this, el, ctx).catch(e => this.recordError(t('检查索引状态'), e));
            layout?.refresh();
        };
        class Reader extends MarkdownRenderChild {
            constructor(el: HTMLElement, private owner: AcademicNotes) { super(el); }
            follow: (event: MouseEvent | KeyboardEvent) => void;
            resumeSelection: () => void;
            unloadReader = () => this.unload();
            onload() {
                this.owner.readerUnloads.add(this.unloadReader);
                this.owner.readers.add(refresh);
                this.owner.readerPaths.set(refresh, ctx.sourcePath);
                refresh();
                this.resumeSelection = () => { if (selectionDeferred && !hasParagraphSelection(el)) refresh(); };
                el.ownerDocument.addEventListener('selectionchange', this.resumeSelection);
                this.follow = event => {
                    if (editorFragment(el)) return;
                    if (event.defaultPrevented || ('button' in event && event.button !== 0) || ('key' in event && event.key !== 'Enter'))
                        return;
                    const target = event.target as Element | null;
                    const a = typeof target?.closest === 'function' ? target.closest<HTMLElement>('a.internal-link,a[data-href]') : null;
                    if (!a || !el.contains(a))
                        return;
                    const raw = a.dataset.href || a.getAttribute('href') || '';
                    if (!this.owner.graph?.resolve(raw, ctx.sourcePath))
                        return;
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    this.owner.openReference(raw, ctx.sourcePath, !!(event.ctrlKey || event.metaKey)).catch(e => this.owner.fail(t("打开块引用"), e));
                };
                el.addEventListener('click', this.follow, true);
                el.addEventListener('keydown', this.follow, true);
            }
            onunload() { this.owner.readerUnloads.delete(this.unloadReader); this.owner.readers.delete(refresh); this.owner.readerPaths.delete(refresh); if (layout) { layout.dispose(); this.owner.paragraphLayouts.delete(layout); } el.ownerDocument.removeEventListener('selectionchange', this.resumeSelection); el.removeEventListener('click', this.follow, true); el.removeEventListener('keydown', this.follow, true); }
        }
        ctx.addChild(new Reader(el, this));
        for (const p of allNodes(el, 'p'))
            if (/^\[toc\]$/i.test(p.textContent.trim()) && !p.closest('.callout'))
                this.renderToc(p, ctx, this.settings.tocDepth).catch(e => this.recordError(t("目录渲染"), e));
    }
    async renderToc(el: HTMLElement, ctx: MarkdownPostProcessorContext, depth: number) {
        const hs = (this.app.metadataCache.getCache(ctx.sourcePath)?.headings || []).filter(h => h.level <= depth);
        const list = hs.filter((h, i) => i !== 0 || h.level !== 1), entries = list.map((h, i) => ({ id: 'an-toc-' + i, title: h.heading, level: h.level }));
        const nav = DocCore.makeToc(el.ownerDocument, entries);
        nav.classList.add('an-live-toc');
        nav.querySelectorAll('.phb-toc-page,.phb-toc-leader').forEach(e => e.remove());
        [...nav.querySelectorAll<HTMLAnchorElement>('[data-phb-target]')].forEach((a, i) => { a.href = '#' + encodeURIComponent(list[i].heading); a.addEventListener('click', e => { e.preventDefault(); void this.app.workspace.openLinkText(ctx.sourcePath + '#' + list[i].heading, ctx.sourcePath); }); });
        if (el.tagName === 'P')
            el.replaceWith(nav);
        else
            el.replaceChildren(nav);
        const child = new MarkdownRenderChild(nav);
        ctx.addChild(child);
        const links = [...nav.querySelectorAll<HTMLAnchorElement>('[data-phb-target]')];
        for (let i = 0; i < links.length; i++) {
            const a = links[i];
            a.replaceChildren();
            await MarkdownRenderer.render(this.app, list[i].heading, a, ctx.sourcePath, child);
            if (a.firstElementChild?.tagName === 'P')
                a.replaceChildren(...a.firstElementChild.childNodes);
        }
        await Obs.finishRenderMath();
    }
    labelBlock(editor: Editor, file: TFile | null) {
        if (!file)
            return;
        const note = Engine.parse(file.path, editor.getValue(), {}, this.settings), line = editor.getCursor().line;
        const r = note.records.filter(r => r.line <= line && r.endLine >= line).sort((a, b) => b.line - a.line)[0];
        if (!r) {
            new Notice(t("请把光标放到 $$ 公式块或定理、figure、subfigure、table callout 内。"));
            return;
        }
        if (r.id) {
            new Notice(t("该块已有 ID：^") + r.id);
            return;
        }
        const insertion = labelInsertion(editor.getValue(), r, this.settings), id = insertion.id;
        editor.replaceRange(insertion.text, { line: r.endLine, ch: note.lines[r.endLine].length });
        this.scheduleIndex();
        new Notice(t('已添加 ^{0}；可用 [[#^{0}]] 引用。', id));
    }
    async openRecord(rec: SourceRecord, newLeaf = false) {
        const file = this.app.vault.getAbstractFileByPath(rec.path);
        if (!(file instanceof TFile))
            throw new Error(t("引用目标文件不存在：") + rec.path);
        // Native metadata need not expose IDs of nested callouts. Navigate by our source location.
        const leaf = this.app.workspace.getLeaf(newLeaf ? 'tab' : false);
        await leaf.openFile(file, { active: true, eState: { line: rec.line } });
        if (leaf.view instanceof MarkdownView) {
            leaf.view.setEphemeralState({ line: rec.line });
            if (leaf.view.getMode() === 'source') {
                const from = { line: rec.line, ch: 0 };
                leaf.view.editor.setCursor(from);
                leaf.view.editor.scrollIntoView({ from, to: from }, true);
            }
        }
    }
    async openReference(raw: string, sourcePath: string, newLeaf = false) {
        const rec = this.graph?.resolve(raw, sourcePath);
        if (!rec)
            return this.app.workspace.openLinkText(raw, sourcePath, newLeaf);
        return this.openRecord(rec, newLeaf);
    }
    async openReferenceLabel(label: string, sourcePath: string, newLeaf = false) {
        const rec = this.graph?.resolveLabel(label, sourcePath);
        if (rec)
            return this.openRecord(rec, newLeaf);
    }
    followEquationReference(event: MouseEvent | KeyboardEvent) {
        const link = (event.target as Element | null)?.closest?.<HTMLElement>('[data-an-eqref]'), host = link?.closest<HTMLElement>('[data-an-path]');
        const label = link?.dataset.anEqref, path = host?.dataset.anPath;
        if (!label || !path)
            return;
        event.preventDefault();
        event.stopImmediatePropagation();
        void this.openReferenceLabel(label, path, !!(event.ctrlKey || event.metaKey)).catch(error => this.fail(t("打开公式引用"), error));
    }
    makeReference(record: SourceRecord, sourcePath: string) { const target = record.path === sourcePath ? '' : record.path.replace(/\.md$/i, ''); return '[[' + target + '#^' + record.id + ']]'; }
    async insertReference(editor: Editor, file: TFile, target: SourceRecord, from = editor.getCursor('from'), to = editor.getCursor('to'), command?: 'eqref' | 'ref', label?: string) {
        const format = (r: SourceRecord) => command ? this.makeLatexReference(r, file.path, command, label) : this.makeReference({ ...r, id: label || r.id }, file.path);
        const initial = editor.getValue(), start = editor.posToOffset(from), end = editor.posToOffset(to);
        const original = this.graph?.notes.get(target.path)?.source;
        const targetFile = this.app.vault.getAbstractFileByPath(target.path);
        if (original === undefined || !(targetFile instanceof TFile)) throw new Error(t('目标笔记不存在'));
        let resolved: SourceRecord;
        const update = (source: string) => {
            resolved = currentRecord(source, original, target, this.settings);
            if (label && (!resolved.ids.includes(label) || Engine.parse(target.path, source, {}, this.settings).blocks.get(label)?.from !== resolved.from)) throw new Error(t('目标块标签重复'));
            const insertion = resolved.id ? undefined : labelInsertion(source, resolved, this.settings);
            if (insertion) resolved = { ...resolved, id: insertion.id, ids: [insertion.id] };
            const edits = insertion ? [{ from: insertion.at, to: insertion.at, text: insertion.text }] : [];
            if (target.path === file.path) edits.push({ from: start, to: end, text: format(resolved) });
            for (const edit of edits.sort((a,b) => b.from - a.from)) source = source.slice(0, edit.from) + edit.text + source.slice(edit.to);
            return source;
        };
        if (target.path === file.path) replaceBuffer(editor, update(initial));
        else {
            await editNote(this, targetFile, update);
            const attached = this.app.workspace.getLeavesOfType('markdown').some(leaf => leaf.view instanceof MarkdownView && leaf.view.editor === editor && leaf.view.file?.path === file.path);
            if (!attached || editor.getValue() !== initial) throw new Error(t('目标标签已准备好，但当前笔记已变化，请重新插入引用。'));
            editor.replaceRange(format({ ...resolved!, path: targetFile.path }), from, to);
        }
        this.dirty.set(target.path, true); this.dirty.set(file.path, true); this.scheduleIndex();
    }
    makeLatexReference(record: SourceRecord, sourcePath: string, command: 'eqref' | 'ref' = 'eqref', label?: string) { const target = record.path === sourcePath ? '' : record.path.replace(/\.md$/i, '') + '#^'; return '\\' + command + '{' + target + (label || record.id) + '}'; }
    targets(labelledOnly = true) { return this.graph ? [...this.graph.notes.values()].flatMap(n => n.records.filter(r => !labelledOnly || r.id).flatMap(r => r.rowGroups ? [...new Set([...(r.id ? [r.id] : []), ...r.rowGroups.flat()])].filter(id => n.blocks.get(id) === r).map(id => ({ ...r, id })) : [r])) : []; }
    pluginDir() { return this.manifest.dir || normalizePath(this.app.vault.configDir + '/plugins/' + this.manifest.id); }
    async mkdir(folder: string) { let p = ''; for (const part of safeFolder(folder).split('/')) {
        p += (p ? '/' : '') + part;
        if (!await this.app.vault.adapter.exists(p))
            await this.app.vault.adapter.mkdir(p);
    } }
    async resolveSelection(isBook: boolean, sourceFile?: TFile): Promise<ExportSelection> {
        const file = sourceFile || this.app.workspace.getActiveFile();
        if (!(file instanceof TFile) || file.extension !== 'md')
            throw new Error(t("请先打开一篇 Markdown 笔记。"));
        const source = noteEditor(this, file)?.getValue() ?? await this.app.vault.cachedRead(file);
        const fm = frontmatter(source).data;
        const rawBook = isBook ? fm['phb-book'] : null;
        const book = rawBook && typeof rawBook === 'object' ? rawBook as Record<string, unknown> : undefined;
        if (isBook && !Array.isArray(book?.files))
            throw new Error(t("当前文件缺少 phb-book.files 清单。"));
        const items: unknown[] = isBook && Array.isArray(book?.files) ? book.files : [file.path], seen = new Set<string>();
        const files = items.map(item => {
            const entry = item && typeof item === 'object' ? item as Record<string, unknown> : undefined;
            const raw = typeof item === 'string' ? item : entry?.path;
            if (typeof raw !== 'string')
                throw new Error(t("章节路径格式不正确。"));
            const path = raw.replace(/^\[\[|\]\]$/g, '').split('|')[0];
            const f = this.app.vault.getAbstractFileByPath(path) || this.app.metadataCache.getFirstLinkpathDest(path, file.path);
            if (!(f instanceof TFile) || f.extension !== 'md')
                throw new Error(t("找不到章节：") + path);
            if (seen.has(f.path))
                throw new Error(t("重复章节：") + f.path);
            seen.add(f.path);
            return { file: f, title: typeof entry?.title === 'string' ? entry.title : f.basename };
        });
        if (!files.length)
            throw new Error(t("章节清单为空。"));
        return { files, options: { book: isBook, title: typeof book?.title === 'string' ? book.title : typeof fm.title === 'string' ? fm.title : file.basename, subtitle: typeof book?.subtitle === 'string' ? book.subtitle : '', tocDepth: typeof book?.tocDepth === 'number' ? book.tocDepth : this.settings.tocDepth } };
    }
    async exportActive(isBook: boolean, pdf: boolean) { try {
        const selection = await this.resolveSelection(isBook);
        await this.exportSelection(selection, pdf);
    }
    catch (e) {
        this.fail(t("导出"), e);
    } }
    async exportSelection(selection: ExportSelection, pdf = true) {
        if (pdf && !Obs.Platform.isDesktopApp) {
            new Notice(t('PDF 导出仅在 Obsidian 桌面版可用。'));
            return;
        }
        if (this.busy) {
            new Notice(t("已有导出任务正在运行。"));
            return;
        }
        if (selection.options.book) {
            try { if (!await reviewBookReferences(this, selection)) return; } catch (e) { this.fail(t('检查学术引用'), e); return; }
            if (this.busy) { new Notice(t('已有导出任务正在运行。')); return; }
        }
        this.busy = true;
        if (pdf) this.lastPdfExport = { status: 'running', time: new Date().toISOString() };
        const controller = new AbortController(); this.pdfJobs.add(controller);
        const check = () => { if (controller.signal.aborted) throw new Error(t('导出已取消。')); };
        const log = new ProgressModal(this.app, pdf ? t("导出 PDF") : t("生成 HTML 快照"), () => controller.abort());
        log.open();
        try {
            await this.rebuild();
            log.line(t("正在完整渲染所选章节…"));
            check();
            const snapshot = await this.snapshot(selection, log, controller.signal,pdf);
            check();
            const extras=this.settings.pdfArtifacts;
            const saveSnapshot=async()=>{
                await this.app.vault.adapter.write(snapshot.path,snapshot.html);
                if(!pdf||extras==='all')await this.app.vault.adapter.write(snapshot.path+'.report.json',JSON.stringify(snapshot.meta,null,2));
                log.line(t("HTML 快照已保存：") + snapshot.path);
            };
            if (pdf) {
                const out = snapshot.path.replace(/\.phb\.html$/, '.pdf');
                try {
                    const result = await exportPdf(snapshot.html, line => log.line(line), controller.signal, undefined, { mode: this.settings.pdfFloatMode, maxRounds: this.settings.pdfFloatMaxRounds, kp: this.settings.kpPdf,footer:this.settings.pdfFooter,review:this.settings.pdfReview });
                    if(this.settings.pdfReview&&!await reviewPdf(this.app,result.report,controller.signal))controller.abort();
                    if (!this.active)
                        throw new Error(t("插件已停用。"));
                    check();
                    await this.app.vault.adapter.writeBinary(out, new Uint8Array(result.bytes).buffer);
                    if(extras==='html'||extras==='all')await saveSnapshot();
                    if(extras==='all'||extras==='report')await this.app.vault.adapter.write(out.replace(/\.pdf$/, '.report.json'), JSON.stringify(result.report, null, 2));
                    this.lastPdfExport = { status: 'success', time: new Date().toISOString(), output: out, report: result.report };
                    log.line(t("已完成：") + out);
                    new Notice(t("PDF 已保存：") + out, 10000);
                    if (this.settings.openPdf) {
                        for (let i = 0; i < 15; i++) {
                            const f = this.app.vault.getAbstractFileByPath(out);
                            if (f instanceof TFile) {
                                await this.app.workspace.getLeaf('tab').openFile(f);
                                break;
                            }
                            await sleep(200);
                        }
                    }
                }
                finally {
                    this.pdfJobs.delete(controller);
                }
            }
            else {
                await saveSnapshot();
                new Notice(t("HTML 快照已保存：") + snapshot.path);
            }
            log.done();
        }
        catch (e) {
            if (controller.signal.aborted) { if (pdf) this.lastPdfExport = {status:'cancelled', time:new Date().toISOString()}; log.line(t('导出已取消。')); log.done(); return; }
            if (pdf) this.lastPdfExport = { status: 'failed', time: new Date().toISOString(), message: String(e instanceof Error ? e.message : e) };
            log.line(t("错误：") + (e instanceof Error ? e.message : String(e)));
            log.line(t("查看完整错误：命令面板 → 检查插件状态与导出环境 → errors；可保存诊断 JSON。"));
            log.done();
            this.fail(t("导出"), e);
        }
        finally {
            this.pdfJobs.delete(controller);
            this.busy = false;
        }
    }
    exportSource(note: ParsedNote, graph: NoteGraph) {
        const replacements: { from: number; to: number; text: string }[] = [];
        for (const eq of note.equations) {
            const tex = Engine.taggedTex(eq, label => graph.resolveLabel(label, note.path), true);
            if ((eq.manual || eq.multiTag) && tex === (eq.tex || ''))
                continue;
            const q = Engine.quote(note.lines[eq.line]).prefix;
            const math = tex.includes('\n') ? '$$\n' + tex.split('\n').map(l => q + l).join('\n') + '\n' + q + '$$' : '$$' + tex + '$$';
            replacements.push({ from: eq.from, to: eq.to, text: math });
        }
        for (const math of note.inlineMath || []) {
            const tex = Engine.referenceTex(math.tex,label=>graph.resolveLabel(label,note.path),true);
            if (tex !== math.tex) replacements.push({from:math.from,to:math.to,text:'$'+tex+'$'});
        }
        for (const r of note.refs)
            if (!r.embed && r.target && (!this.settings.respectAliases || r.alias === null) && r.syntax === 'wiki') {
                const label = Engine.refText(r.target, graph.settings, r.block)!.replace(/\|/g, '\\|').replace(/\]/g, '');
                replacements.push({ from: r.from, to: r.to, text: '[[' + r.raw + '|' + label + ']]' });
            }
        let text = note.source;
        for (const r of replacements.sort((a, b) => b.from - a.from))
            text = text.slice(0, r.from) + r.text + text.slice(r.to);
        // Original files are untouched. Normalize only this export copy.
        text = text.replace(/^([ \t]*)(`{3,}|~{3,})[ \t]*(?:toc|academic-toc)[ \t]*\r?\n[\s\S]*?^\1\2[ \t]*$/gim, '[toc]');
        text = text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\s*\r?\n/, '');
        let fence: string | null = null;
        return text.split('\n').map(raw => {
            const m = Engine.quote(raw).body.match(/^(`{3,}|~{3,})/);
            if (m) {
                if (!fence) {
                    fence = m[1];
                    if (/^(`{3,}|~{3,})\s*(?:toc|academic-toc)\s*$/i.test(Engine.quote(raw).body))
                        return Engine.quote(raw).prefix + m[1] + 'academic-toc';
                }
                else if (m[1][0] === fence[0] && m[1].length >= fence.length)
                    fence = null;
                return raw;
            }
            if (fence)
                return raw;
            const q = Engine.quote(raw), b = q.body.match(/^\s*\^([\w-]+)\s*$/);
            if (b)
                return q.prefix + '<span class="phb-anchor" data-phb-block="' + b[1] + '"></span>';
            return raw.replace(/^([ \t]*(?:>[ \t]*)+\[!(?:proof|pf)(?:\|[^\]]*)?\][+-]?)(?=\[\[)/i, '$1 ');
        }).join('\n');
    }
    async snapshot({ files, options }: ExportSelection, log: ProgressModal, signal?: AbortSignal,forPdf=false) {
        const check = () => { if (signal?.aborted) throw new Error(t('导出已取消。')); };
        check();
        const warnings: string[] = [], notes: ParsedNote[] = [];
        for (const { file: f } of files) {
            check();
            const existing = this.graph?.notes.get(f.path);
            const source = existing?.source ?? await this.app.vault.cachedRead(f);
            notes.push(Engine.parse(f.path, source, this.app.metadataCache.getFileCache(f) || {}, this.settings));
        }
        const chapterMap = options.book && this.settings.exportNumbering !== 'note' ? new Map(notes.map((n, i) => [n.path, { chapter: i + 1, mode: this.settings.exportNumbering }])) : undefined;
        const graph = Engine.graph(notes, this.settings, (n, h) => this.resolver(n, h), chapterMap);
        warnings.push(...graph.warnings);
        if (options.book && this.settings.exportNumbering === 'note') {
            // Freeze vault-view numbers, including equations referenced by unselected notes.
            for (const note of notes) {
                const original = this.graph?.notes.get(note.path);
                if (!original || original.source !== note.source)
                    continue;
                for (const rec of note.records) {
                    const old = original.records.find(r => r.from === rec.from && r.kind === rec.kind);
                    if (old)
                        Object.assign(rec, { number: old.number, prefix: old.prefix, subletter: old.subletter, referenced: old.referenced, rowNumbers: old.rowNumbers, rowTags: old.rowTags, rows: old.rows });
                }
            }
            warnings.push(t("保留笔记编号模式：不同章节可能显示相同编号；跳转仍按文件路径和块 ID 区分。"));
        }
        for (const n of notes)
            for (const ref of n.refs)
                if (!ref.target)
                    warnings.push(t("{0}:{1} 引用目标未纳入本次导出或不可解析：{2}", n.path, ref.line + 1, ref.raw));
        const doc: Document = this.app.workspace.getActiveViewOfType(MarkdownView)?.containerEl.ownerDocument || document;
        const stage = doc.win.createEl('main');
        stage.id = 'phb-document';
        stage.className = 'phb-export-stage markdown-preview-view markdown-rendered';
        doc.body.appendChild(stage);
        const component = new Component();
        component.load();
        try {
            for (let i = 0; i < files.length; i++) {
                check();
                const { file: f, title } = files[i], note = notes[i], section = doc.win.createEl('section');
                section.className = 'phb-chapter';
                section.dataset.path = f.path;
                section.dataset.title = title;
                const fm = this.app.metadataCache.getFileCache(f)?.frontmatter || {}, classes = Array.isArray(fm.cssclasses) ? fm.cssclasses : typeof fm.cssclasses === 'string' ? fm.cssclasses.split(/[, ]+/) : [];
                for (const c of classes)
                    if (typeof c === 'string' && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(c))
                        section.classList.add(c);
                stage.appendChild(section);
                await MarkdownRenderer.render(this.app, this.exportSource(note, graph), section, f.path, component);
                await Obs.finishRenderMath();
                await waitForTikz(section, 60000, () => this.active && !signal?.aborted);
                check();
                // Map declaration anchors to their actual rendered boxes/equations.
                const boxes = [...section.querySelectorAll<HTMLElement>('.callout[data-callout]')], math = [...section.querySelectorAll<HTMLElement>('mjx-container[display="true"]')];
                const diagrams = [...section.querySelectorAll<HTMLElement>('.an-diagram-block')];
                for (const [index, record] of note.media.filter(r => r.diagram).entries()) {
                    const box = diagrams.filter(d => !d.parentElement?.closest('.callout:is([data-callout="figure"],[data-callout="fig"],[data-callout="subfigure"],[data-callout="subfig"])'))[index];
                    if (!box) continue;
                    const caption = box.querySelector<HTMLElement>('.an-diagram-caption'); if (caption) caption.hidden = false;
                    mediaRecord(box, record, this.settings); if (record.id) box.dataset.phbBlock = record.id; box.dataset.phbBlocks = JSON.stringify(record.ids);
                }
                const algorithmFences = [...section.querySelectorAll<HTMLElement>('.an-algorithm-fence')];
                for (const [index, record] of note.media.filter(r => r.kind === 'algorithm' && !note.callouts.includes(r)).entries()) {
                    const host = algorithmFences[index]; if (!host) continue;
                    algorithmRecord(host, record, this.settings.algorithmLineNumbers, Engine.labelName("algorithm", this.settings));
                    if (record.id) host.dataset.phbBlock = record.id; host.dataset.phbBlocks = JSON.stringify(record.ids);
                }
                const consumed = new Set();
                for (const rec of note.callouts) {
                    const box = boxes.find(b => !consumed.has(b) && (Engine.canon(b.dataset.callout, this.settings) || Engine.mediaCanon(b.dataset.callout)) === rec.key);
                    if (box) {
                        consumed.add(box);
                        if (rec.kind === 'algorithm') algorithmRecord(box, rec, this.settings.algorithmLineNumbers, Engine.labelName("algorithm", this.settings));
                        else if (rec.kind === 'theorem')
                            titleRecord(box, rec, graph);
                        else
                            mediaRecord(box, rec, this.settings);
                        if (rec.id)
                            box.dataset.phbBlock = rec.id;
                        if (rec.ids.length)
                            box.dataset.phbBlocks = JSON.stringify(rec.ids);
                    }
                }
                markMathContinuations(section, note);
                await finishAlgorithms(section);
                if (section.querySelector('.an-algorithm-error')) throw new Error(t('算法语法错误，已停止导出。'));
                if (math.length === note.equations.length)
                    note.equations.forEach((r, j) => { if (r.id) {
                        const node = math[j].parentElement || math[j];
                        node.dataset.phbBlock = r.id;
                        node.dataset.phbBlocks = JSON.stringify(r.ids);
                    } });
                else
                    warnings.push(f.path + t("：原生数学节点数与源码不一致；无法定位的数学锚点将保留在原位置。"));
                const realIds = new Set([...section.querySelectorAll<HTMLElement>('[data-phb-block]:not(.phb-anchor)')].map(e => e.dataset.phbBlock));
                section.querySelectorAll<HTMLElement>('.phb-anchor').forEach(e => { if (realIds.has(e.dataset.phbBlock))
                    e.remove(); });
                prepareMathLinks(section, graph, f.path);
                for (const a of section.querySelectorAll<HTMLElement>('a[href],a[data-href]')) {
                    if (a.closest('svg,mjx-container')) continue;
                    const raw = a.dataset.phbLink || a.dataset.href || a.getAttribute('href') || '', ref = Engine.splitTarget(raw), target = ref && graph.resolve(raw, f.path);
                    if (target) {
                        a.classList.add('an-ref');
                        a.dataset.phbLink = target.path + '#^' + ref.block;
                        a.dataset.phbCanonical = 'true';
                    }
                    else if (ref) {
                        a.dataset.phbMissing = 'true';
                    }
                }
                log.line(t("渲染：") + f.path);
            }
            await Obs.finishRenderMath();
            DocCore.unfold(stage);
            await doc.fonts.ready;
            await this.waitStable(stage);
            check();
            await this.inlineImages(stage, signal);
            check();
            stage.querySelectorAll<HTMLElement>('.an-uniform-height').forEach(updateFigureImageRatio);
            if (stage.querySelector('[data-mml-node="merror"],mjx-merror'))
                throw new Error(t("检测到数学渲染错误，已停止 PDF 导出；请先检查原公式。"));
            const opts = { ...options, preNumbered: true, toc: true, mediaLists: forPdf&&this.settings.pdfLists }, meta = { ...opts, ...DocCore.prepare(stage, opts), nativeSnapshot: true, numberingMode: options.book ? this.settings.exportNumbering : 'note', targets: notes.flatMap(n => n.records.flatMap(r => r.ids.filter(id => n.blocks.get(id) === r).map(id => ({ path: r.path, block: id, kind: r.kind, number: Engine.referenceNumber(r, id), reference: Engine.refText(r, graph.settings, id) })))) };
            meta.warnings.push(...warnings);
            // Export every globally cached MathJax glyph used by the snapshot.
            const svg = doc.win.createSvg('svg'), defs = doc.win.createSvg('defs');
            svg.appendChild(defs);
            svg.setAttribute('class', 'phb-glyph-cache');
            const copied = new Set();
            stage.querySelectorAll('svg use').forEach(u => { const href = u.getAttribute('href') || u.getAttribute('xlink:href'); if (href?.startsWith('#')) {
                const e = doc.getElementById(href.slice(1));
                if (e && !stage.contains(e) && !copied.has(e.id)) {
                    defs.appendChild(e.cloneNode(true));
                    copied.add(e.id);
                }
            } });
            const baseCss = calloutCss + '\n' + layoutCss + '\n' + diagramCss + '\n' + typographyCss + '\n' + algorithmCss, printCss = documentCss+(forPdf?printRules({header:this.settings.pdfHeader,duplex:this.settings.pdfDuplex},meta.title,files.map(f=>f.title)):'');
            let css = this.settings.captureTheme ? await this.collectCss(doc, meta.warnings, signal) : baseCss;
            const bodyStyle = doc.defaultView!.getComputedStyle(doc.body), variables = [...bodyStyle].filter(k => k.startsWith('--')).map(k => `${k}:${bodyStyle.getPropertyValue(k)};`).join('');
            const classes = [...doc.body.classList].filter(c => !['is-mobile', 'is-phone'].includes(c)).join(' ') + ' phb-export';
            stage.querySelectorAll('script,iframe,object,embed,form,audio,video').forEach(e => e.remove());
            stage.querySelectorAll('.an-diagram-actions,.an-diagram-edit').forEach(e => e.remove());
            stage.querySelectorAll('*').forEach(e => [...e.attributes].forEach(a => { if (a.name.toLowerCase().startsWith('on') || (['href', 'src'].includes(a.name) && /^javascript:/i.test(a.value)))
                e.removeAttribute(a.name); }));
            const csp = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline' data:; font-src data:; script-src 'none'; base-uri 'none'; form-action 'none'";
            const html = `<!doctype html><html lang="${language() === 'zh' ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta name="phb-version" content="2"><meta http-equiv="Content-Security-Policy" content="${csp}"><title>${DocCore.escape(options.title)}</title><style>${css.replace(/<\/style/gi, '<\\/style')}</style><style>${printCss}</style></head><body class="${DocCore.escape(classes)}" data-an-palette="${DocCore.escape(doc.body.dataset.anPalette || 'theme')}" style="${DocCore.escape(variables)}">${defs.childNodes.length ? svg.outerHTML : ''}<main id="phb-document" class="markdown-preview-view markdown-rendered">${stage.innerHTML}</main><script id="phb-meta" type="application/json">${jsonSafe(meta)}</script></body></html>`;
            const folder = safeFolder(this.settings.exportFolder);
            await this.mkdir(folder);
        // eslint-disable-next-line no-control-regex -- Reject Windows filename control characters.
            const safe = String(options.title || 'Book').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80), stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const path = folder + '/' + safe + '-' + stamp + '.phb.html';
            check();
            return {path,html,meta};
        }
        finally {
            component.unload();
            stage.remove();
        }
    }
    async waitStable(stage: HTMLElement) { await new Promise<void>(resolve => { let quiet: number, limit: number; const done = () => { window.clearTimeout(quiet); window.clearTimeout(limit); o.disconnect(); resolve(); }; const o = new MutationObserver(() => { window.clearTimeout(quiet); quiet = window.setTimeout(done, 400); }); o.observe(stage, { childList: true, subtree: true }); quiet = window.setTimeout(done, 400); limit = window.setTimeout(done, 8000); }); }
    async inlineImages(stage: HTMLElement, signal?: AbortSignal) {
        for (const canvas of [...stage.querySelectorAll('canvas')]) {
            const img = stage.ownerDocument.win.createEl('img');
            img.src = canvas.toDataURL('image/png');
            img.width = canvas.width;
            img.height = canvas.height;
            canvas.replaceWith(img);
        }
        for (const img of stage.querySelectorAll('img')) {
            if (signal?.aborted) throw new Error(t('导出已取消。'));
            const url = img.currentSrc || img.src;
            if (url.startsWith('data:'))
                continue;
            if (!/^(app:|file:|blob:)/i.test(url))
                throw new Error(t("快照默认不下载网络图片，请先将图片存入 vault：") + url);
            let data;
            try {
                // Local app/file/blob URLs require Chromium; requestUrl is for HTTP requests.
                const r = await stage.ownerDocument.win.fetch(url, { signal });
                if (!r.ok)
                    throw new Error(String(r.status));
                data = await dataUrl(await r.blob());
            }
            catch {
                if (signal?.aborted) throw new Error(t('导出已取消。'));
                const src = img.closest('.image-embed')?.getAttribute('src') || img.getAttribute('data-src');
                const path = img.closest<HTMLElement>('.phb-chapter')?.dataset.path || '';
                const file = src && this.app.metadataCache.getFirstLinkpathDest(src, path);
                if (!(file instanceof TFile))
                    throw new Error(t("无法嵌入图片：") + (src || url));
                const bytes = await this.app.vault.readBinary(file);
                const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml', webp: 'image/webp', gif: 'image/gif' }[file.extension];
                if (!mime)
                    throw new Error(t("不支持的图片格式：") + file.path);
                data = await dataUrl(new Blob([bytes], { type: mime }));
            }
            img.removeAttribute('srcset');
            img.src = data;
            try {
                await img.decode();
            }
            catch {
                throw new Error(t("图片解码失败：") + (img.alt || url));
            }
        }
    }
    async collectCss(doc: Document, warnings: string[], signal?: AbortSignal) {
        const seen = new Set(), chunks: string[] = [], cache = new Map<string, string>();
        async function resource(url: string, base: string | null) {
            if (signal?.aborted) throw new Error(t('导出已取消。'));
            if (url.startsWith('data:') || url.startsWith('#') || !url)
                return url;
            let absolute;
            try {
                absolute = new URL(url, base || doc.location.href).href;
            }
            catch {
                return url;
            }
            if (cache.has(absolute))
                return cache.get(absolute)!;
            if (!/^(app:|file:|blob:)/i.test(absolute)) {
                warnings.push(t("未联网下载 CSS 资源：") + absolute);
                return url;
            }
            try {
                const r = await doc.win.fetch(absolute, {signal});
                if (!r.ok)
                    throw new Error(String(r.status));
                const data = await dataUrl(await r.blob());
                cache.set(absolute, data);
                return data;
            }
            catch {
                if (signal?.aborted) throw new Error(t('导出已取消。'));
                warnings.push(t("未能内嵌 CSS 资源，可能影响字体/背景：") + absolute);
                return url;
            }
        }
        async function visit(sheet: CSSStyleSheet) {
            if (seen.has(sheet))
                return;
            seen.add(sheet);
            let rules: CSSRuleList;
            try {
                rules = sheet.cssRules;
            }
            catch {
                warnings.push(t("无法读取一个样式表：") + sheet.href);
                return;
            }
            for (const rule of rules) {
                if ('styleSheet' in rule && rule.styleSheet instanceof CSSStyleSheet) {
                    await visit(rule.styleSheet);
                    continue;
                }
                let text = rule.cssText;
                const pattern = /url\((?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^)]*))\)/g;
                let out = '', from = 0;
                for (const m of text.matchAll(pattern)) {
                    const url = (m[1] || m[2] || m[3] || '').trim();
                    if (/^(?:data:|#)/i.test(url)) continue;
                    out += text.slice(from, m.index) + 'url("' + (await resource(url, sheet.href)).replace(/"/g, '%22') + '")';
                    from = m.index + m[0].length;
                }
                chunks.push(out + text.slice(from));
            }
        }
        for (const sheet of doc.styleSheets)
            await visit(sheet);
        return chunks.join('\n');
    }
    private saveLayoutDiagnostics(report: LayoutReport, path: string) {
        this.layoutReport = report;
        const content = '# Academic Notes · Layout diagnostics\n\n```json\n' + JSON.stringify(report, null, 2) + '\n```\n';
        const write = this.layoutWrite.catch(() => {}).then(async () => {
            const existing = this.app.vault.getAbstractFileByPath(path);
            if (existing && !(existing instanceof TFile)) throw new Error(t('诊断路径被文件夹占用。'));
            const file = existing instanceof TFile ? existing : await this.app.vault.create(path, content);
            if (existing) await this.app.vault.modify(file, content);
            if (await this.app.vault.read(file) !== content) throw new Error(t('诊断文件写入后校验失败。'));
        });
        this.layoutWrite = write;
        return write;
    }
    async startLayoutDiagnostics(view = this.app.workspace.getActiveViewOfType(MarkdownView)) {
        if (this.layoutDiagnostics?.running) { new Notice(t('排版诊断正在记录。')); return; }
        if (!view) { new Notice(t('请先打开需要检查的笔记。')); return; }
        const folder = safeFolder(this.settings.exportFolder); await this.mkdir(folder);
        const path = folder + '/academic-layout-diagnostics-' + Date.now() + '.md';
        const root = view.containerEl;
        const metadata = () => ({ pluginVersion: this.manifest.version, appVersion: Obs.apiVersion || '', ios: !!Obs.Platform.isIosApp, android: !!Obs.Platform.isAndroidApp,
            kpReading: this.settings.kpReading, kpLivePreview: this.settings.kpLivePreview, livePreview: this.settings.livePreview });
        const recorder = new LayoutRecorder(root.ownerDocument, () => root.isConnected ? root : null, metadata, {
            onCheckpoint: report => { void this.saveLayoutDiagnostics(report, path).catch(e => { recorder.stop(); this.fail(t('排版与滚动诊断'), e); }); },
            onFinish: report => { void this.saveLayoutDiagnostics(report, path).then(() => { if (this.active) new Notice(t('排版诊断已保存：') + path, 15000); }).catch(e => this.fail(t('排版与滚动诊断'), e)); }
        });
        this.layoutDiagnostics = recorder; this.layoutDiagnosticPath = path;
        try { await this.saveLayoutDiagnostics(recorder.report(), path); }
        catch (e) { recorder.stop(); throw e; }
        new Notice(t('已开始记录 90 秒；请复现断行或滑动异常。每 15 秒保存，结束后自动停止。') + '\n' + path, 14000);
    }
    async stopLayoutDiagnostics() {
        if (!this.layoutDiagnostics || !this.layoutDiagnosticPath) { new Notice(t('尚未开始排版诊断。')); return; }
        await this.saveLayoutDiagnostics(this.layoutDiagnostics.stop(), this.layoutDiagnosticPath);
        new Notice(t('排版诊断已保存：') + this.layoutDiagnosticPath, 15000);
    }
    async diagnostics() {
        const diagnosticView = this.app.workspace.getActiveViewOfType(MarkdownView);
        const result = { plugin: this.manifest.name, version: this.manifest.version, indexedFiles: this.graph?.notes.size || 0,
            warnings: this.graph?.warnings || [], errors: this.errors.slice(), pdf: pdfAvailability(), lastPdfExport: this.lastPdfExport || { status: 'not-run-this-session' },
            indexPerformance: this.indexMetrics, previewPaused: this.previewPaused,
            typography: diagnosticView ? visibleTypographyStatus(diagnosticView.containerEl, { reading: this.settings.kpReading, live: this.settings.kpLivePreview, paused: this.previewPaused }) : [],
            layoutDiagnostics: { running: !!this.layoutDiagnostics?.running, output: this.layoutDiagnosticPath || null } };
        const modal = new Modal(this.app);
        modal.titleEl.setText(t("Academic Notes 诊断"));
        modal.contentEl.createEl('p', { text: t('排版状态：optimized = KP 已生效；editing / selection = 保留原生编辑或选区；unsupported-content / unsupported-style = 内容或样式不支持；limit = 达到处理上限；cannot-fit = 无法安全排满；not-run = 尚未处理；disabled / paused = 已关闭或临时暂停。') });
        new Setting(modal.contentEl).setName(t('实时预览增强')).setDesc(t('遇到编辑或滚动异常时，可临时暂停插件的编辑视图增强；不修改已保存的设置。'))
            .addButton(b => b.setButtonText(t(this.previewPaused ? '恢复增强' : '临时暂停')).onClick(() => { this.togglePreviewPause(); modal.close(); }));
        const pre = modal.contentEl.createEl('pre', { text: JSON.stringify(result, null, 2) });
        pre.classList.add('an-diagnostics');
        new Setting(modal.contentEl).setName(t('排版与滚动诊断')).setDesc(t('仅记录尺寸、样式和事件计数，不记录笔记文字、公式源码或文件名。90 秒后自动停止，每 15 秒保存到库内导出目录。'))
            .addButton(b => b.setButtonText(t('开始记录')).onClick(() => { modal.close(); void this.startLayoutDiagnostics(diagnosticView).catch(e => this.fail(t('排版与滚动诊断'), e)); }))
            .addButton(b => b.setButtonText(t('停止并保存')).onClick(() => { modal.close(); void this.stopLayoutDiagnostics().catch(e => this.fail(t('排版与滚动诊断'), e)); }))
            .addButton(b => b.setButtonText(t('查看记录')).onClick(() => {
                const report = this.layoutDiagnostics?.report() || this.layoutReport;
                if (!report) { new Notice(t('尚未开始排版诊断。')); return; }
                const viewer = new Modal(this.app); viewer.titleEl.setText(t('排版与滚动诊断'));
                viewer.contentEl.createEl('p', { text: this.layoutDiagnosticPath || '' });
                viewer.contentEl.createEl('pre', { cls: 'an-diagnostics', text: JSON.stringify(report, null, 2) });
                new Setting(viewer.contentEl).addButton(control => control.setButtonText(t('打开已保存报告')).onClick(async () => {
                    try {
                        if (this.layoutDiagnostics?.running) await this.stopLayoutDiagnostics();
                        await this.layoutWrite;
                        const file = this.layoutDiagnosticPath && this.app.vault.getAbstractFileByPath(this.layoutDiagnosticPath);
                        if (!(file instanceof TFile)) throw new Error(t('诊断文件尚未保存，请查看诊断错误。'));
                        modal.close(); viewer.close(); await this.app.workspace.getLeaf(false).openFile(file);
                    } catch (error) { this.fail(t('排版与滚动诊断'), error); }
                }));
                viewer.open();
            }));
        new Setting(modal.contentEl).addButton(b => b.setButtonText(t("保存诊断 JSON 到导出目录")).onClick(async () => { try {
            const folder = safeFolder(this.settings.exportFolder);
            await this.mkdir(folder);
            const path = folder + '/academic-diagnostics-' + Date.now() + '.json';
            await this.app.vault.adapter.write(path, JSON.stringify(result, null, 2));
            new Notice(t("已保存 ") + path);
        }
        catch (e) {
            this.fail(t("保存诊断"), e);
        } }));
        modal.open();
    }
}
