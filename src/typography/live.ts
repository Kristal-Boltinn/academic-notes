import { StateEffect, StateField, type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { editorLivePreviewField } from 'obsidian';
import type AcademicNotes from '../main';
import type { KpItem } from './solver';
import { characterGap, fitProse, formulaPieces, intercharacterGap, mathGap, MAX_MATH_BREAKS, needsMathSpacing, textItem, textParts, type FormulaCache, type TextPart } from './inline';
import { scanMath, type MathSpan } from '../indexing/math';
import { editorIdleScheduler } from '../rendering/editor-dom';
import { proseLines } from './prose';
import { gapSettings } from './preferences';
import { setParagraphStatus } from './status';

interface Plan { from: number; to: number; key: string; decorations: Range<Decoration>[] }
interface Token { from: number; to: number; item: KpItem; boundary?: number }
const measured = StateEffect.define<Plan[]>();
class Gap extends WidgetType {
    constructor(readonly width: number) { super(); }
    eq(other: Gap) { return this.width === other.width; }
    toDOM(view: EditorView) { const el = view.dom.ownerDocument.win.createSpan({ cls: 'an-kp-live-gap' }); el.style.width = this.width + 'px'; return el; }
}
class Break extends WidgetType {
    eq() { return true; }
    get lineBreaks() { return 1; }
    toDOM(view: EditorView) { return view.dom.ownerDocument.win.createEl('br', { cls: 'an-kp-live-break' }); }
}

// Apply the selected breaks through marks, never by changing a native
// CodeMirror math widget. A single formula can span several visual rows.
const mathTheme = EditorView.baseTheme(Object.fromEntries(
    Array.from({ length: MAX_MATH_BREAKS }, (_, i) => [
        `.an-kp-split-${i + 1} mjx-container > mjx-math > mjx-break:nth-of-type(${i + 1})`,
        { fontSize: '0 !important', letterSpacing: '0 !important', whiteSpace: 'pre !important',
          '&::after': { content: '"\\A"', whiteSpace: 'pre' } }
    ])
));

interface RichSpan {from:number;to:number;rich:true}
type Span=MathSpan|RichSpan;
function markup(text:string,math:MathSpan[]):Span[]{
    const all:Span[]=[...math];
    for(const m of text.matchAll(/(?<!!)\[\[[^\]\n]{1,200}\]\]|\*\*[^*\n]{1,180}\*\*|\*[^*\n]{1,180}\*|__[^_\n]{1,180}__|\[[^\]\n]{1,140}\]\([^)\n]{1,450}\)/g)){
        const from=m.index,to=from+m[0].length;
        if(!math.some(span=>span.from<to&&span.to>from))all.push({from,to,rich:true});
    }
    return all.sort((a,b)=>a.from-b.from);
}
function paragraphParts(text: string, math: Span[]) {
    const parts: TextPart[] = [];
    let start = 0;
    for (const span of math) {
        if (!('rich' in span) && (!span.closed || span.display)) return null;
        parts.push(...textParts(text.slice(start, span.from), start));
        parts.push({ kind: 'inline', math: !('rich' in span), start: span.from, end: span.to, text: '' });
        start = span.to;
    }
    parts.push(...textParts(text.slice(start), start));
    return parts;
}

function eligible(text: string, math: Span[]) {
    if (text.length > 8000 || text.length < 3 || /^\s|^(?:[-+]\s|\d+[.)]\s|[-=]{3,}\s*$)|\s{2}$/.test(text)) return false;
    let from = 0;
    const unsupported = /[#>*_`[\]$\\|<>&\u00a0\u202f\u2060\ufeff\t\p{Script=Arabic}\p{Script=Hebrew}\u202a-\u202e\u2066-\u2069]/u;
    for (const span of math) {
        if (unsupported.test(text.slice(from, span.from))) return false;
        from = span.to;
    }
    return !unsupported.test(text.slice(from));
}
function standalone(state: EditorState, from: number) {
    const line = state.doc.lineAt(from);
    return (line.number === 1 || !state.doc.line(line.number - 1).text.trim()) &&
        (line.number === state.doc.lines || !state.doc.line(line.number + 1).text.trim());
}
function active(state: EditorState, plan: { from: number; to: number }) {
    return state.selection.ranges.some(range => range.from <= plan.to && range.to >= plan.from);
}
function planParagraph(text: string, offset: number, width: number, context: CanvasRenderingContext2D,
    em: number, indent: number, letterSpacing: number, wordSpacing: number, math: Span[],
    elements: HTMLElement[], cache: FormulaCache, key: string, view:EditorView, spacing:ReturnType<typeof gapSettings>): Plan | null {
    if (!Intl.Segmenter) return null;
    const parts = paragraphParts(text, math);
    if (!parts) return null;
    const tokens: Token[] = [];
    let formula = 0;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i], previous = parts[i - 1], next = parts[i + 1];
        const { start: from, end: to } = part;
        if (previous && intercharacterGap(previous, part)) tokens.push({ from, to: from, item: characterGap(em, previous, part,spacing.gap,spacing.mixed) });
        if (part.kind === 'inline') {
            if(!part.math){
                // The native link or emphasis stays owned by CodeMirror.
                const range=view.dom.ownerDocument.createRange();
                const a=view.domAtPos(offset+from),z=view.domAtPos(offset+to);
                range.setStart(a.node,a.offset);range.setEnd(z.node,z.offset);
                const rects=[...range.getClientRects()].filter(r=>r.width>0);
                if(!rects.length || rects.some(r=>r.top>=rects[0].bottom||r.bottom<=rects[0].top))return null;
                const size=range.getBoundingClientRect().width;
                if(!(size>0)||size>width)return null;
                tokens.push({from,to,item:{type:'box',width:size}});continue;
            }
            const element = elements[formula++];
            const pieces = formulaPieces(element, cache);
            if (pieces) {
                for (const piece of pieces) {
                    tokens.push({ from, to, item: { type: 'box', width: piece.width, math: true } });
                    if (piece.boundary) tokens.push({ from, to, item: mathGap(piece), boundary: piece.boundary });
                }
            } else {
                if (element.getClientRects().length !== 1) return null;
                const css = element.ownerDocument.defaultView!.getComputedStyle(element);
                const width = element.getBoundingClientRect().width + (parseFloat(css.marginLeft) || 0) + (parseFloat(css.marginRight) || 0);
                if (!(width > 0)) return null;
                tokens.push({ from, to, item: { type: 'box', width, math: true } });
            }
            continue;
        }
        const natural = context.measureText(part.text).width
            + (!('letterSpacing' in context) ? [...new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(part.text)].length * letterSpacing : 0)
            + (!('wordSpacing' in context) && part.kind === 'space' ? part.text.length * wordSpacing : 0);
        tokens.push({ from, to, item: textItem(part, natural, em, previous, next,spacing.gap) });
    }
    if (tokens.length > 3600) return null;
    const solution = fitProse(tokens.map(token => token.item), [width - indent - 1, width - 1], 0, em, elements.length > 0);
    if (!solution || solution.lines.length < 2 && !tokens.some(token => needsMathSpacing(token.item))) return null;
    const decorations: Range<Decoration>[] = [];
    const splits = new Map<number, string[]>();
    let cursor = 0;
    for (let i = 0; i < solution.lines.length; i++) {
        const line = solution.lines[i], end = solution.lines[i + 1]?.from ?? tokens.length;
        let last = line.to - 1;
        while (last >= line.from && tokens[last].item.type !== 'box') last--;
        for (; cursor < end; cursor++) {
            const token = tokens[cursor], item = token.item;
            if (item.type !== 'glue' || token.boundary) continue;
            const gap = cursor < line.from || cursor > last ? 0 : Math.max(0, item.width + line.ratio * (line.ratio < 0 ? item.shrink : item.stretch));
            if (token.from === token.to) {
                if (gap) decorations.push(Decoration.widget({ widget: new Gap(gap), side: -1 }).range(offset + token.from));
            } else decorations.push(Decoration.mark({ class: 'an-kp-live-gap', attributes: { style: `width:${gap}px` } }).range(offset + token.from, offset + token.to));
        }
        if (line.final) continue;
        const split = tokens[line.to];
        if (split?.boundary) {
            const classes = splits.get(split.from) ?? [];
            classes.push('an-kp-split-' + split.boundary);
            splits.set(split.from, classes);
        } else {
            decorations.push(Decoration.widget({ widget: new Break(), side: -1 }).range(offset + tokens[end - 1].to));
        }
    }
    decorations.push(Decoration.mark({ class: 'an-kp-live-line', inclusive: true }).range(offset, offset + text.length));
    for (const span of math) {
        const classes = splits.get(span.from);
        // Match both edges of CodeMirror's replacement, including a formula
        // at the start or end of a paragraph.
        if (classes) decorations.push(Decoration.mark({ class: classes.join(' '), inclusive: true }).range(offset + span.from, offset + span.to));
    }
    return { from: offset, to: offset + text.length, key, decorations };
}

/** All editable nodes remain owned by CodeMirror; layout never changes document text. */
export function createLiveParagraphExtension(plugin: AcademicNotes) {
    const enabled = (state: EditorState) => plugin.settings.kpLivePreview && !plugin.previewPaused && !!state.field(editorLivePreviewField, false);
    const needsProse = (state: EditorState) => !plugin.previewPaused && (plugin.settings.kpLivePreview || plugin.settings.paragraphIndent ||
        (!!plugin.settings.typography && plugin.settings.typography!=='{}')) && !!state.field(editorLivePreviewField, false);
    const inactive = { plans: [], decorations: Decoration.none, prose: [], indent: false };
    const decorate = (state: EditorState, prose: ReturnType<typeof proseLines>, plans: Plan[]) => {
        const ranges = enabled(state) ? plans.filter(plan => !active(state, plan)).flatMap(plan => plan.decorations) : [];
        for (const line of prose) ranges.push(Decoration.line({ class: 'an-prose-line' + (line.start ? ' an-prose-start' : '') }).range(line.from));
        return Decoration.set(ranges, true);
    };
    const field = StateField.define<{ plans: Plan[]; decorations: DecorationSet; prose: ReturnType<typeof proseLines>; indent: boolean }>({
        create(state) {
            if (!needsProse(state)) return inactive;
            const prose = proseLines(state);
            return { plans: [], decorations: decorate(state, prose, []), prose, indent: plugin.settings.paragraphIndent };
        },
        update(value, tr) {
            if (!needsProse(tr.state)) return inactive;
            // Old row widths plus the new first-line padding can temporarily
            // expand the editor's intrinsic width. Remeasure from native flow.
            const indent = plugin.settings.paragraphIndent;
            let plans = value.indent === indent && enabled(tr.state) ? value.plans : [];
            const prose = tr.docChanged || value === inactive ? proseLines(tr.state) : value.prose;
            if (tr.docChanged && plans.length) {
                const starts = new Set(prose.map(row => row.from));
                const retained: Plan[] = [];
                for (const plan of plans) {
                    if (tr.changes.touchesRange(Math.max(0, plan.from - 1), Math.min(tr.startState.doc.length, plan.to + 1))) continue;
                    const from = tr.changes.mapPos(plan.from);
                    if (!starts.has(from) || !standalone(tr.state, from)) continue;
                    const delta = from - plan.from;
                    retained.push(delta === 0 ? plan : {
                        ...plan, from, to: plan.to + delta,
                        decorations: plan.decorations.map(range => range.value.range(range.from + delta, range.to + delta))
                    });
                }
                plans = retained;
            }
            for (const effect of tr.effects) if (effect.is(measured)) plans = effect.value;
            return { plans, decorations: decorate(tr.state, prose, plans), prose, indent };
        },
        provide: field => EditorView.decorations.from(field, value => value.decorations)
    });
    const worker = ViewPlugin.fromClass(class {
        destroyed = false; observer: ResizeObserver; theme: MutationObserver; idle: ReturnType<typeof editorIdleScheduler>;
        compositionPending = false;
        readonly formulas: FormulaCache = new Map();
        readonly mathChanges: MutationObserver;
        metricsRevision = 0;
        readonly skipped = new WeakMap<HTMLElement, string>();
        constructor(readonly view: EditorView) {
            this.idle = editorIdleScheduler(view.dom, () => this.requestLayout(), 90);
            this.observer = new ResizeObserver(() => this.schedule()); this.observer.observe(view.contentDOM);
            this.theme = new MutationObserver(this.fonts);
            this.mathChanges = new MutationObserver(records => {
                for (const record of records) {
                    const node = record.target as Element;
                    if (node.closest?.('.math') || [...record.addedNodes].some(n => n.nodeType === 1 && (n as Element).matches('.math,mjx-container'))) {
                        this.schedule();
                        break;
                    }
                }
            });
            this.mathChanges.observe(view.contentDOM, { childList: true, subtree: true });
            const doc = view.dom.ownerDocument;
            this.theme.observe(doc.body, { attributes: true, attributeFilter: ['class', 'style'] });
            this.theme.observe(doc.head, { childList: true, subtree: true, characterData: true, attributes: true });
            view.contentDOM.addEventListener('compositionstart', this.start);
            view.contentDOM.addEventListener('compositionend', this.end);
            view.dom.ownerDocument.fonts?.addEventListener('loadingdone', this.fonts);
            this.schedule();
        }
        // The selection already suppresses the active paragraph. Freeze all
        // other plans in place while the native input method owns the view.
        start = () => { this.compositionPending = true; };
        end = () => {
            this.compositionPending = false;
            this.schedule();
        };
        fonts = () => {
            this.metricsRevision++;
            this.formulas.clear();
            this.schedule();
        };
        update(update: ViewUpdate) {
            if (update.docChanged || update.selectionSet || update.viewportChanged ||
                update.transactions.some(tr => tr.effects.some(effect => effect.is(plugin.refreshEffect) || effect.is(measured)))) this.schedule();
        }
        schedule() {
            this.idle.schedule();
        }
        requestLayout() {
            if (this.destroyed || this.compositionPending || this.view.composing || this.view.compositionStarted) return;
            // Nothing to decorate: never dispatch a no-op transaction on idle.
            if (!enabled(this.view.state)) return;
            this.view.requestMeasure({
                key: this,
                read: view => this.idle.isIdle() ? { state: view.state, plans: this.measure(view) } : null,
                write: result => {
                    if (!result) return;
                    // CodeMirror is still updating. A new selection, touch or
                    // composition can invalidate even a just-measured plan.
                    queueMicrotask(() => {
                        if (this.destroyed || !this.idle.isIdle() || this.compositionPending ||
                            this.view.composing || this.view.compositionStarted) return;
                        if (this.view.state !== result.state) { this.schedule(); return; }
                        const old = result.state.field(field).plans;
                        if (old.length === result.plans.length && old.every((plan, i) => plan === result.plans[i])) return;
                        this.view.dispatch({ effects: measured.of(result.plans) });
                    });
                }
            });
        }
        measure(view: EditorView) {
            const state = view.state, previous = state.field(field);
            if (this.compositionPending || !enabled(state) || view.composing || view.compositionStarted) return [];
            const context = view.dom.ownerDocument.win.createEl('canvas').getContext('2d');
            if (!context) return [];
            const plans: Plan[] = [];
            const retained = new Map(previous.plans.map(plan => [plan.from, plan]));
            const deadline = performance.now() + 5;
            let characters = 0, changed = 0, pending = false;
            for (const row of previous.prose) {
                if (row.from > view.viewport.to) break;
                if (row.from < view.viewport.from) continue;
                const paragraph = state.doc.lineAt(row.from);
                if (paragraph.length > 8000 || !standalone(state, row.from)) continue;
                const dom = view.domAtPos(row.from + 1).node;
                const element = (dom.nodeType === 1 ? dom as HTMLElement : dom.parentElement)?.closest<HTMLElement>('.cm-line');
                if (!element || element.closest('.callout,.cm-codeblock') || !view.visibleRanges.some(r => r.from <= paragraph.to && r.to >= row.from)) continue;
                if (active(state, paragraph)) { setParagraphStatus(element, 'editing'); continue; }
                const text = paragraph.text;
                const math = text.includes('$') ? scanMath(text, true) : [];
                const spans=markup(text,math);
                if (!eligible(text, spans)) { setParagraphStatus(element, 'unsupported-content'); continue; }
                const elements = math.length ? [...element.querySelectorAll<HTMLElement>('.math')] : [];
                if (math.length !== elements.length || elements.some(node => !node.querySelector('mjx-container') || node.querySelector('mjx-merror'))) continue;
                characters += text.length;
                if (characters > 12000 || plans.length >= 40) break;
                const style = view.dom.ownerDocument.defaultView!.getComputedStyle(element);
                const indent = parseFloat(style.textIndent) || 0;
                if (style.direction !== 'ltr' || style.writingMode !== 'horizontal-tb' || indent < 0 || !style.textIndent.endsWith('px') || style.fontVariantCaps !== 'normal' || style.textAlign === 'center' || style.textAlign === 'right') { setParagraphStatus(element, 'unsupported-style'); continue; }
                const letterSpacing = parseFloat(style.letterSpacing) || 0, wordSpacing = parseFloat(style.wordSpacing) || 0;
                if (!Number.isFinite(letterSpacing + wordSpacing) || Math.abs(letterSpacing) > 4 || Math.abs(wordSpacing) > 20) continue;
                const width = element.getBoundingClientRect().width - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
                if (width < 100) { setParagraphStatus(element, 'narrow'); continue; }
                const spacing=gapSettings(style);
                const key = JSON.stringify([text, width, indent, spacing,style.getPropertyValue('--an-math-size'),style.font, style.fontFamily, style.fontSize, style.fontWeight,
                    letterSpacing, wordSpacing, this.metricsRevision, elements.map(el => el.textContent)]);
                const old = retained.get(row.from);
                if (old?.key === key) {
                    // Some themes change the size of inline widgets after
                    // shaping. Keep the native wrap until the metrics change.
                    if (element.querySelector('.an-kp-live-line') && element.scrollWidth > element.clientWidth + 2) {
                        this.skipped.set(element, key);
                        setParagraphStatus(element, 'cannot-fit');
                    } else plans.push(old);
                    continue;
                }
                if (this.skipped.get(element) === key) continue;
                if (changed > 0 && performance.now() > deadline) { pending = true; continue; }
                changed++;
                if ('letterSpacing' in context) context.letterSpacing = letterSpacing + 'px';
                if ('wordSpacing' in context) context.wordSpacing = wordSpacing + 'px';
                if (['auto','normal','none'].includes(style.fontKerning)) context.fontKerning = style.fontKerning as CanvasFontKerning;
                context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
                const plan = planParagraph(text, row.from, width, context, parseFloat(style.fontSize) || 16,
                    indent, letterSpacing, wordSpacing, spans, elements, this.formulas, key,view,spacing);
                if (plan) plans.push(plan);
                else this.skipped.set(element, key);
                setParagraphStatus(element, plan ? 'optimized' : 'cannot-fit');
            }
            if (pending) this.schedule();
            return plans;
        }
        destroy() {
            this.destroyed = true; this.idle.dispose(); this.observer.disconnect(); this.theme.disconnect(); this.mathChanges.disconnect(); this.formulas.clear();
            this.view.contentDOM.removeEventListener('compositionstart', this.start); this.view.contentDOM.removeEventListener('compositionend', this.end);
            this.view.dom.ownerDocument.fonts?.removeEventListener('loadingdone', this.fonts);
        }
    });
    return [field, worker, mathTheme, EditorView.editorAttributes.of(view => ({ class: [enabled(view.state) ? 'an-kp-native-justify' : '', !plugin.previewPaused && plugin.settings.paragraphIndent && view.state.field(editorLivePreviewField, false) ? 'an-prose-indent-enabled' : ''].filter(Boolean).join(' ') }))];
}
