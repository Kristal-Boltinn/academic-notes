import type { KpItem } from './solver';
import { gapSettings } from './preferences';
import { characterGap, fitProse, formulaPieces, intercharacterGap, mathGap, needsMathSpacing, textItem, textParts, type FormulaCache, type Part } from './inline';
import { joinFormulas, splitFormula } from './fragments';
import { readingQueue } from './reading-queue';
import { traceLayout } from '../diagnostics/layout';
import { nativeCalloutBodyInteraction } from '../rendering/editor-dom';
import { setParagraphStatus, type ParagraphStatus } from './status';

export interface ParagraphLayoutReport { processed: number; skipped: number; fallback: number }
interface SavedParagraph { nodes: Node[]; lines: HTMLElement[]; owner?: object; marker: string | null; hadClass: boolean; hadQed: boolean; classAttribute: string | null; text: string | null }
interface Unit extends Part { node: Node; start?: number; end?: number }
interface Token { item: KpItem; unit?: Unit; boundary?: number }
const saved = new WeakMap<HTMLElement, SavedParagraph>();
const MAX_PARAGRAPHS = 120, MAX_CHARACTERS = 8000, MAX_ITEMS = 3600, MAX_TOTAL_ITEMS = 12000;
const EDITOR = '.cm-editor,.cm-content,.markdown-source-view,[contenteditable="true"],[contenteditable="plaintext-only"]';
const EXCLUDED = '.an-algorithm,.callout[data-callout="algorithm"],table,li,figcaption,.phb-toc,.phb-frontmatter,.an-diagram-block,.an-diagram-caption,.callout-title,.an-media';
function editableContext(root: HTMLElement, readonlyCallout?: HTMLElement) {
    if (!root.closest(EDITOR)) return root.isContentEditable;
    return !readonlyCallout || !readonlyCallout.contains(root) || !readonlyCallout.closest('[contenteditable="false"]') || readonlyCallout.isContentEditable ||
        !!readonlyCallout.querySelector(':scope > .callout-content :is([contenteditable="true"],[contenteditable="plaintext-only"],input,textarea)') || root.isContentEditable;
}
function paragraphs(root: HTMLElement) { return [...(root.matches('p') ? [root] : []), ...root.querySelectorAll<HTMLElement>('p')]; }
/** Reading selections must survive indexing, resizing and font changes until the user finishes copying. */
export function hasParagraphSelection(root: HTMLElement) {
    const selection = root.ownerDocument.getSelection();
    if (!selection || selection.isCollapsed) return false;
    for (let index = 0; index < selection.rangeCount; index++) {
        try { if (selection.getRangeAt(index).intersectsNode(root)) return true; } catch { /* A detached host range is irrelevant. */ }
    }
    return false;
}
function isOwned(p: HTMLElement, state: SavedParagraph) { return p.textContent === state.text && p.childNodes.length === state.lines.length && state.lines.every((line, index) => p.childNodes[index] === line); }
function unwrapLines(p: HTMLElement) {
    joinFormulas(p);
    const content: Node[] = [];
    for (const line of [...p.children]) for (const node of [...line.childNodes]) {
        if (node.nodeType === 1 && (node as Element).matches('span.an-kp-space')) content.push(...node.childNodes);
        else if (node.nodeType === 1 && (node as Element).matches('span.an-kp-math-end')) content.push(...node.childNodes);
        else content.push(node);
    }
    p.replaceChildren(...content);
}
function restore(p: HTMLElement, owner?: object) {
    const state = saved.get(p);
    if (state) {
        if (owner && state.owner !== owner) return;
        setParagraphStatus(p, 'native');
        // A host rerender may already have replaced our lines. Never overwrite its new content.
        if (isOwned(p, state)) {
            joinFormulas(p);
            p.replaceChildren(...state.nodes);
        }
        else if (p.childNodes.length === state.lines.length && state.lines.every((line, index) => p.childNodes[index] === line)) unwrapLines(p);
        if (state.marker === null) p.removeAttribute('data-an-kp'); else p.setAttribute('data-an-kp', state.marker);
        if (!state.hadClass) p.classList.remove('an-kp-paragraph');
        if (!state.hadQed) p.classList.remove('an-kp-qed');
        if (state.classAttribute === null && !p.classList.length) p.removeAttribute('class');
        saved.delete(p);
    } else if (!owner && p.dataset.anKp === '1') {
        // A serialized HTML snapshot has no WeakMap. Unwrap only our exact line/gap markup.
        const lines = [...p.children];
        if (!lines.length || !lines.every(line => line.matches('span.an-kp-line'))) return;
        unwrapLines(p); p.removeAttribute('data-an-kp'); p.classList.remove('an-kp-paragraph', 'an-kp-qed'); if (!p.classList.length) p.removeAttribute('class');
    }
}
/** Removes generated presentation nodes, retaining original elements, listeners and text nodes. */
export function restoreParagraphs(root: HTMLElement) { for (const p of paragraphs(root)) restore(p); }

function proofEnd(p: HTMLElement) {
    return p.matches('.callout:is([data-callout="proof"],[data-callout="pf"]) > .callout-content > p:last-child') &&
        p.ownerDocument.defaultView!.getComputedStyle(p, '::after').content.replace(/["']/g, '') === '□';
}
function ineligible(p: HTMLElement, readonlyCallout?: HTMLElement): ParagraphStatus | null {
    if (p.closest(EXCLUDED)) return 'excluded';
    if (editableContext(p, readonlyCallout)) return 'editing';
    if (p.querySelector('[contenteditable],br,img,video,audio,iframe,button,input,textarea,select,canvas,pre,table,.math-block,mjx-container[display="true"],.phb-math[data-display="true"],.an-diagram-block')) return 'unsupported-content';
    const win = p.ownerDocument.defaultView; if (!win) return 'unsupported-style';
    const style = win.getComputedStyle(p);
    if (style.direction !== 'ltr' || style.writingMode !== 'horizontal-tb' || style.whiteSpace !== 'normal' || !/^\d+(?:\.\d+)?px$/.test(style.textIndent) || !['start', 'left', 'justify'].includes(style.textAlign)) return 'unsupported-style';
    for (const pseudo of ['::before', '::after']) {
        const value = win.getComputedStyle(p, pseudo).content;
        if (value && !['none', 'normal', '""', "''"].includes(value) && !(pseudo === '::after' && proofEnd(p))) return 'unsupported-style';
    }
    for (const element of p.children) {
        if (!/^(A|EM|STRONG|B|I|S|DEL|MARK|U|SUB|SUP|CODE|SMALL|SPAN|MJX-CONTAINER|SVG)$/.test(element.tagName.toUpperCase())) return 'unsupported-content';
        const inline = win.getComputedStyle(element);
        if (inline.cssFloat !== 'none' || !['inline', 'inline-block', 'inline-flex'].includes(inline.display) || inline.position === 'absolute' || inline.position === 'fixed') return 'unsupported-style';
    }
    return null;
}
function contentWidth(p: HTMLElement) {
    const style = p.ownerDocument.defaultView!.getComputedStyle(p);
    return p.getBoundingClientRect().width - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0) - (parseFloat(style.borderLeftWidth) || 0) - (parseFloat(style.borderRightWidth) || 0);
}
function availableWidths(p: HTMLElement, width: number): number | number[] | null {
    const content = p.parentElement;
    if (!content?.matches('.callout-content')) return width;
    const title = content.parentElement?.querySelector<HTMLElement>(':scope > .callout-title');
    if (!title) return width;
    const win = p.ownerDocument.defaultView!, style = win.getComputedStyle(title);
    if (style.cssFloat === 'none') return width;
    const box = p.getBoundingClientRect(), label = title.getBoundingClientRect();
    if (label.bottom <= box.top + .5 || label.top >= box.bottom) return width;
    const lineHeight = parseFloat(win.getComputedStyle(p).lineHeight);
    // A tall/overhanging float needs more than a single reduced line; keep it native.
    if (style.cssFloat !== 'left' || !Number.isFinite(lineHeight) || label.top > box.top + 1 || label.bottom > box.top + lineHeight + 1) return null;
    const first = width - Math.max(0, label.right - box.left + (parseFloat(style.marginRight) || 0));
    return first > 40 ? [first, width] : null;
}
function endReserve(p: HTMLElement) {
    if (!proofEnd(p)) return 0;
    const probe = makeSpan(p.ownerDocument, 'an-kp-qed-probe'); probe.textContent = '□'; p.appendChild(probe);
    try { return probe.getBoundingClientRect().width + (parseFloat(p.ownerDocument.defaultView!.getComputedStyle(probe).marginInlineStart) || 0); }
    finally { probe.remove(); }
}
function measure(p: HTMLElement, units: Unit[], cache: FormulaCache): Token[] | null {
    const style = p.ownerDocument.defaultView!.getComputedStyle(p), em = parseFloat(style.fontSize) || 16;
    const before = p.getAttribute('class');
    const spacing=gapSettings(style);
    const range = p.ownerDocument.createRange(), tokens: Token[] = [];
    p.classList.add('an-kp-measure');
    try {
        if (p.ownerDocument.defaultView!.getComputedStyle(p).whiteSpace !== 'nowrap') return null;
        for (let index = 0; index < units.length; index++) {
            const unit = units[index], previous = units[index - 1], next = units[index + 1];
            if (previous && intercharacterGap(previous, unit)) tokens.push({ item: characterGap(em, previous, unit,spacing.gap,spacing.mixed) });
            if (unit.kind === 'inline') {
                const element = unit.node as HTMLElement;
                const pieces = unit.math && formulaPieces(element, cache);
                if (pieces) {
                    for (const piece of pieces) {
                        tokens.push({ item: { type: 'box', width: piece.width, math: true }, unit });
                        if (piece.boundary) tokens.push({ item: mathGap(piece), boundary: piece.boundary });
                    }
                } else {
                    const css = p.ownerDocument.defaultView!.getComputedStyle(element);
                    const width = element.getBoundingClientRect().width + (parseFloat(css.marginLeft) || 0) + (parseFloat(css.marginRight) || 0);
                    tokens.push({ item: { type: 'box', width, math: unit.math }, unit });
                }
            } else {
                range.setStart(unit.node, unit.start!);
                range.setEnd(unit.node, unit.end!);
                const width = range.getBoundingClientRect().width;
                tokens.push({ item: textItem(unit, width, em, previous, next,spacing.gap), unit });
            }
            if (tokens.length > MAX_ITEMS) return null;
        }
        return tokens;
    } finally {
        if (before === null) p.removeAttribute('class'); else p.setAttribute('class', before);
    }
}
function makeSpan(doc: Document, cls: string) {
    // This renderer also runs in an isolated print window without Obsidian DOM helpers.
    const span = doc.createElement('span'); span.className = cls; return span;
}
/** Range metrics can differ from the final shaped line on WebKit/custom fonts.
 * Keep the solver's breaks, then distribute the measured residual over its glue.
 * Never adjust glyphs, formulas, titles or the natural final line. */
function alignRenderedLine(line: HTMLElement, gaps: { node: HTMLElement; stretch: number }[]) {
    const last = [...line.childNodes].reverse().find(node => node.nodeType === 3 && !!node.textContent?.trim() || node.nodeType === 1 && !(node as Element).matches('.an-kp-space'));
    if (!last) return false;
    const range = line.ownerDocument.createRange(); range.selectNode(last);
    for (let pass = 0; pass < 3; pass++) {
        const box = line.getBoundingClientRect();
        const right = last.nodeType === 1 ? (last as Element).getBoundingClientRect().right : range.getBoundingClientRect().right;
        const residual = box.right - right;
        if (Math.abs(residual) <= .5) return true;
        // A large discrepancy indicates an unsupported layout, not rounding.
        if (!Number.isFinite(residual) || Math.abs(residual) > box.width * .15) return false;
        const eligible = gaps.filter(gap => residual > 0 ? gap.stretch > 0 : parseFloat(gap.node.style.width) > 0);
        const weight = eligible.reduce((sum, gap) => sum + (residual > 0 ? gap.stretch : parseFloat(gap.node.style.width)), 0);
        if (!weight || residual < -weight) return false;
        for (const gap of eligible) {
            const width = parseFloat(gap.node.style.width), share = residual > 0 ? gap.stretch : width;
            gap.node.style.width = Math.max(0, width + residual * share / weight) + 'px';
        }
    }
    const right = last.nodeType === 1 ? (last as Element).getBoundingClientRect().right : range.getBoundingClientRect().right;
    return Math.abs(line.getBoundingClientRect().right - right) < 2;
}
function apply(p: HTMLElement, tokens: Token[], width: number, owner?: object) {
    let widths = availableWidths(p, width);
    const reserve = endReserve(p), indent = parseFloat(p.ownerDocument.defaultView!.getComputedStyle(p).textIndent) || 0;
    if (widths === null || indent >= (Array.isArray(widths) ? widths[0] : widths) - 40) return 'fallback';
    if (indent) widths = [(Array.isArray(widths) ? widths[0] : widths) - indent, width];
    const items = tokens.map(token => token.item);
    const em = parseFloat(p.ownerDocument.defaultView!.getComputedStyle(p).fontSize) || 16;
    const hasMath = items.some(item => item.type === 'box' && item.math);
    const solution = fitProse(items, widths, reserve, em, hasMath);
    if (!solution) { traceLayout(p, 'kp.fit', { solved: false }); return 'fallback'; }
    if (solution.lines.length < 2 && !items.some(needsMathSpacing)) return 'skip';
    const original = [...p.childNodes], text = p.textContent;
    const state: SavedParagraph = { nodes: original, lines: [], owner, marker: p.getAttribute('data-an-kp'), hadClass: p.classList.contains('an-kp-paragraph'), hadQed: p.classList.contains('an-kp-qed'), classAttribute: p.getAttribute('class'), text };
    const cuts = new Map<Unit, number[]>();
    for (const line of solution.lines) {
        const boundary = tokens[line.to]?.boundary;
        if (!boundary) continue;
        const unit = tokens[line.to - 1].unit!;
        const indices = cuts.get(unit) ?? [];
        indices.push(boundary);
        cuts.set(unit, indices);
    }
    const parts = new Map<Unit, HTMLElement[]>();
    for (const [unit, boundaries] of cuts) parts.set(unit, splitFormula(unit.node as HTMLElement, boundaries));
    let cursor = 0;
    const lineGaps: { node: HTMLElement; stretch: number }[][] = [];
    for (let index = 0; index < solution.lines.length; index++) {
        const line = solution.lines[index], end = solution.lines[index + 1]?.from ?? tokens.length;
        const node = makeSpan(p.ownerDocument, 'an-kp-line');
        const gaps: { node: HTMLElement; stretch: number }[] = [];
        // The row keeps its full outer width. Its border-box padding owns the
        // indentation, while the solver sees only the remaining text width.
        if (index === 0 && Array.isArray(widths)) node.style.width = (widths[0] + indent) + 'px';
        if (index === 0 && indent) node.style.paddingInlineStart = indent + 'px';
        let lastBox = line.to - 1;
        while (lastBox >= line.from && tokens[lastBox].item.type !== 'box') lastBox--;
        for (; cursor < end; cursor++) {
            const token = tokens[cursor], unit = token.unit;
            // Internal formula spaces belong to MathJax. Only emit one shell
            // per row, even when the solver passed over several legal breaks.
            if (token.boundary) continue;
            if (token.item.type === 'glue' || unit?.kind === 'space') {
                const gap = makeSpan(p.ownerDocument, 'an-kp-space');
                if (unit) gap.appendChild(p.ownerDocument.createTextNode(unit.text));
                const visible = cursor >= line.from && cursor <= lastBox;
                const item = token.item;
                const value = !visible ? 0 : item.type === 'glue' ? item.width + line.ratio * (line.ratio < 0 ? item.shrink : item.stretch) : item.width;
                gap.style.width = Math.max(0, value) + 'px';
                if (visible && item.type === 'glue' && !item.mathSpace) gaps.push({ node: gap, stretch: item.stretch });
                node.appendChild(gap);
            } else if (unit) {
                if (cursor > line.from && tokens[cursor - 1]?.boundary) continue;
                const rendered = unit.start === undefined ? parts.get(unit)?.shift() ?? unit.node : p.ownerDocument.createTextNode(unit.text);
                if (tokens[lastBox]?.unit === unit && rendered.nodeType === 1 && (rendered as Element).matches('.math,.phb-math,mjx-container')) {
                    const end = makeSpan(p.ownerDocument, 'an-kp-math-end'); end.appendChild(rendered); node.appendChild(end);
                } else node.appendChild(rendered);
            }
        }
        state.lines.push(node);
        lineGaps.push(gaps);
    }
    p.replaceChildren(...state.lines); p.dataset.anKp = '1'; p.classList.add('an-kp-paragraph'); saved.set(p, state);
    if (reserve) p.classList.add('an-kp-qed');
    const calibrated = state.lines.slice(0, -1).every((line, index) => !!solution.lines[index].slack || alignRenderedLine(line, lineGaps[index]));
    const overflow = Math.max(0, ...state.lines.map(line => line.scrollWidth - line.getBoundingClientRect().width));
    traceLayout(p, 'kp.fit', { solved: true, calibrated, overflow, indent });
    if (p.textContent !== text || !calibrated || overflow > 2) { restore(p, owner); return 'fallback'; }
    return 'processed';
}
function layout(root: HTMLElement, owner?: object, readonlyCallout?: HTMLElement, cache: FormulaCache = new Map()): ParagraphLayoutReport {
    const report = { processed: 0, skipped: 0, fallback: 0 };
    if (root.closest(EXCLUDED) || editableContext(root, readonlyCallout) || hasParagraphSelection(root)) {
        for (const p of paragraphs(root)) setParagraphStatus(p, root.closest(EXCLUDED) ? 'excluded' : editableContext(root, readonlyCallout) ? 'editing' : 'selection');
        return { processed: 0, skipped: paragraphs(root).length, fallback: 0 };
    }
    let total = 0, attempted = 0;
    for (const p of paragraphs(root)) {
        const existing = saved.get(p);
        if (owner && existing?.owner && existing.owner !== owner) { report.skipped++; continue; }
        restore(p, owner);
        const text = p.textContent || '';
        const reason = ineligible(p, readonlyCallout) || (!text.trim() ? 'short' : text.length > MAX_CHARACTERS || attempted >= MAX_PARAGRAPHS || total >= MAX_TOTAL_ITEMS ? 'limit' : null);
        if (reason) { setParagraphStatus(p, reason); report.skipped++; continue; }
        const width = contentWidth(p); if (!Number.isFinite(width) || width < 80) { setParagraphStatus(p, 'narrow'); report.skipped++; continue; }
        const units: Unit[] = [];
        let unsupported = false;
        for (const node of p.childNodes) {
            if (node.nodeType === 3) {
                if (!Intl.Segmenter) { unsupported = true; break; }
                for (const part of textParts((node as Text).data)) units.push({ ...part, node });
            }
            else if (node.nodeType === 1) units.push({ node, text: node.textContent || '', kind: 'inline',
                math: (node as Element).matches('.math,.math-inline,.phb-math,mjx-container') });
            else { unsupported = true; break; }
        }
        if (unsupported || units.length > MAX_ITEMS) { setParagraphStatus(p, unsupported ? 'unsupported-content' : 'limit'); report.skipped++; continue; }
        const estimated = units.length + units.filter((unit, index) => index > 0 && intercharacterGap(units[index - 1], unit)).length;
        if (total + estimated > MAX_TOTAL_ITEMS) { setParagraphStatus(p, 'limit'); report.skipped++; continue; }
        total += estimated;
        attempted++;
        const tokens = measure(p, units, cache);
        if (!tokens) { setParagraphStatus(p, 'measure-failed'); report.fallback++; continue; }
        const result = apply(p, tokens, width, owner);
        setParagraphStatus(p, result === 'processed' ? 'optimized' : result === 'fallback' ? 'cannot-fit' : 'short');
        if (result === 'processed') report.processed++; else if (result === 'fallback') report.fallback++; else report.skipped++;
    }
    traceLayout(root, 'kp.layout', report);
    return report;
}
/** One bounded pass for reading view or a fully loaded static export document. */
export function layoutParagraphs(root: HTMLElement) { return layout(root); }
/** Only non-editable host callout widgets may use the DOM renderer inside Live Preview. */
export function layoutReadOnlyCallout(root: HTMLElement) {
    return root.matches('.callout') && !nativeCalloutBodyInteraction(root) ? layout(root, undefined, root) : { processed: 0, skipped: 0, fallback: 0 };
}

export interface ParagraphLayoutController { refresh(): void; dispose(): void }
/** Reading view only. Reflow runs after quiet changes; observers never react to our own edits. */
export function createParagraphLayoutController(root: HTMLElement, options: { enabled?: boolean | (() => boolean); onError?: (error: unknown) => void } = {}): ParagraphLayoutController {
    const owner = {}, doc = root.ownerDocument, win = doc.defaultView;
    if (!win || root.closest(EXCLUDED) || editableContext(root)) return { refresh() {}, dispose() {} };
    const queue = readingQueue(doc);
    let disposed = false, deferredSelection = false, measureWidth = false, lastWidth = root.getBoundingClientRect().width;
    const pending = new Set<HTMLElement>();
    const enabled = () => typeof options.enabled === 'function' ? options.enabled() : options.enabled !== false;
    const observe = () => changes.observe(root, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'contenteditable', 'hidden', 'src', 'width', 'height'] });
    const run = () => {
        if (disposed || editableContext(root)) { pending.clear(); return; }
        if (hasParagraphSelection(root)) { deferredSelection = true; return; }
        deferredSelection = false;
        // A style mutation can reach the idle queue before ResizeObserver
        // (especially in a background window). Record the width we are
        // actually laying out, so a delayed notification won't do it again.
        if (measureWidth) { lastWidth = root.getBoundingClientRect().width; measureWidth = false; }
        const next = pending.values().next();
        if (next.done) return;
        const p = next.value;
        pending.delete(p);
        if (pending.size) queue.add(run);
        if (!root.contains(p)) return;
        changes.disconnect();
        try {
            if (enabled()) layout(p, owner, undefined, queue.cache);
            else restore(p, owner);
        } catch (error) {
            restore(p, owner);
            options.onError?.(error);
        } finally { if (!disposed) observe(); }
    };
    const refresh = () => {
        if (disposed) return;
        measureWidth = true;
        pending.clear();
        for (const p of paragraphs(root)) pending.add(p);
        if (pending.size) queue.add(run);
    };
    const changes = new MutationObserver(records => {
        for (const record of records) {
            const element = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
            const paragraph = element?.closest('p');
            if (!paragraph || !root.contains(paragraph)) { refresh(); return; }
            pending.add(paragraph);
        }
        if (pending.size) queue.add(run);
    });
    const resize = new ResizeObserver(() => {
        const width = root.getBoundingClientRect().width;
        if (Math.abs(width - lastWidth) > .5) { lastWidth = width; refresh(); }
    });
    const selection = () => { if (deferredSelection && !hasParagraphSelection(root)) queue.add(run); };
    observe();
    resize.observe(root);
    queue.subscribe(refresh);
    root.addEventListener('load', refresh, true);
    doc.addEventListener('selectionchange', selection);
    refresh();
    return {
        refresh,
        dispose() {
            disposed = true;
            pending.clear();
            queue.remove(run, refresh);
            changes.disconnect();
            resize.disconnect();
            root.removeEventListener('load', refresh, true);
            doc.removeEventListener('selectionchange', selection);
            if (!editableContext(root)) for (const p of paragraphs(root)) restore(p, owner);
        }
    };
}
