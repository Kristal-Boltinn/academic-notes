import { KP_FORBIDDEN, solveParagraph, type KpItem, type KpLine, type KpSolution } from './solver';

export type Kind = 'word' | 'cjk' | 'punct' | 'space' | 'inline';
export interface Part { text: string; kind: Kind; math?: boolean }
export interface TextPart extends Part { start: number; end: number }

const CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const OPENING = /^[([{（［｛〈《「『【〔〖〘〚‘“]$/u;
const CLOSING = /^[)\]}）］｝〉》」』】〕〗〙〛、。，．！？：；,.!?:;’”…ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ]$/u;
const NONBREAKING = /[\u00a0\u202f\u2060\ufeff]/u;
const CJK_PUNCTUATION = /^[、。，．！？：；（）［］｛｝〈〉《》「」『』【】〔〕〖〗〘〙〚〛]$/u;

let segmenter: Intl.Segmenter | undefined;
export function textParts(value: string, offset = 0): TextPart[] {
    segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const units: TextPart[] = [];
    for (const part of segmenter.segment(value)) {
        const text = part.segment;
        const kind = /^[\t\r\n ]+$/u.test(text) ? 'space' : CJK.test(text) ? 'cjk' : OPENING.test(text) || CLOSING.test(text) ? 'punct' : 'word';
        const previous = units.at(-1);
        const start = offset + part.index;
        if (previous && (kind === 'word' || kind === 'space') && previous.kind === kind) {
            previous.text += text;
            previous.end = start + text.length;
        } else units.push({ start, end: start + text.length, text, kind });
    }
    return units;
}

function legalBoundary(left?: Part, right?: Part) {
    if (!left || !right) return true;
    const tail = left.math ? '' : left.text.slice(-1), head = right.math ? '' : right.text[0] || '';
    return !OPENING.test(tail) && !CLOSING.test(head) && !NONBREAKING.test(tail) && !NONBREAKING.test(head);
}

export function intercharacterGap(left: Part, right: Part) {
    if (left.kind === 'space' || right.kind === 'space') return false;
    return (left.kind === 'cjk' || right.kind === 'cjk' ||
        left.kind === 'punct' && CJK_PUNCTUATION.test(left.text) ||
        right.kind === 'punct' && CJK_PUNCTUATION.test(right.text) ||
        left.kind === 'punct' && /[,;]/.test(left.text) && right.kind === 'inline') && legalBoundary(left, right);
}

// A visual space never changes the underlying text. Classify the neighbours
// identically whether the writer typed a space or joined Han and math directly.
function formulaSpace(left: Part, right: Part, em: number, natural: number, gap: number): KpItem | undefined {
    if (!left.math && !right.math) return;
    const other = left.math ? right : left;
    if (!legalBoundary(left, right)) {
        if (other.kind !== 'punct') return;
        // An explicit space inside brackets or before a comma has no visual
        // width, and must not allow the punctuation to start the next line.
        return { type: 'glue', width: 0, stretch: 0, shrink: 0, mathSpace: true, breakCost: KP_FORBIDDEN };
    }
    let width: number;
    if (other.kind === 'cjk') width = em * gap;
    else if (other.kind === 'punct' && CJK_PUNCTUATION.test(other.text)) {
        // Full-width stops already include trailing whitespace.
        width = /^[、。，．！？：；]$/u.test(other.text) ? 0 : em * .1;
    } else if (other.kind === 'word' || other.math) width = natural;
    else return;
    return { type: 'glue', width, stretch: 0, shrink: 0, mathSpace: true };
}

export function textItem(part: Part, width: number, em: number, previous?: Part, next?: Part, gap=.2): KpItem {
    if (part.kind === 'space') {
        if (previous && next && !part.text.includes('\t')) {
            const space = formulaSpace(previous, next, em, width, gap);
            if (space) return space;
        }
        if (legalBoundary(previous, next)) return { type: 'glue', width, stretch: Math.max(width * .65, em * .12), shrink: width * .4 };
    }
    return { type: 'box', width };
}

export function characterGap(em: number, left: Part, right: Part, gap=.2, mixed=0): KpItem {
    const word = left.kind==='cjk' ? right : left;
    if(mixed && (left.kind==='cjk'||right.kind==='cjk') && word.kind==='word' && /\p{Script=Latin}/u.test(word.text))
        return {type:'glue',width:em*mixed,stretch:0,shrink:0,mathSpace:true};
    return formulaSpace(left, right, em, 0, gap) ?? { type: 'glue', width: 0, stretch: em * .12, shrink: 0 };
}

export function needsMathSpacing(item: KpItem) { return item.type === 'glue' && item.mathSpace; }

export function fitProse(items: KpItem[], widths: number | number[], reserve: number, em: number, math: boolean):KpSolution|null {
    // Reconsider the last two rows of each window in the next pass. Never
    // commit a provisional last line, indent or end-of-proof reservation.
    if(items.length>900){
        if(items.length>3600)return null;
        const lines:KpLine[]=[];
        let from=0,demerits=0;
        for(let pass=0;pass<12;pass++){
            const end=Math.min(items.length,from+900),last=end===items.length;
            const result=fitProse(items.slice(from,end),from&&Array.isArray(widths)?widths[1]??widths[0]:widths,last?reserve:0,em,math);
            if(!result)return null;
            const count=result.lines.length-(last?0:2);if(count<1)return null;
            for(const line of result.lines.slice(0,count))lines.push({...line,from:from+line.from,to:from+line.to});
            demerits+=result.demerits;
            if(last)return {lines,demerits};
            from+=result.lines[count].from;
        }
        return null;
    }
    const result = solveParagraph(items, widths, reserve, 0, math ? em : 0);
    if (result || !(math || reserve > 0 || Array.isArray(widths))) return result;
    return solveParagraph(items, widths, reserve, em * 2, math ? em : 0);
}

// Only MathJax's own top-level CHTML opportunities may split an expression.
// A piece is measured independently of the browser's current wrap positions.
export const MAX_MATH_BREAKS = 48;
export interface MathPiece { width: number; gap: number; cost: number; boundary: number }
export type FormulaCache = Map<string, MathPiece[]>;
const relation = /^[=≠≡≈≃≅∼<>≤≥≪≫∈∉∋⊂⊃⊆⊇⊊⊋⊥∥→←↔⇒⇐⇔↦∝≔]$/u;
const binary = /^[+−\-±∓×÷⋅·∪∩⊕⊗∧∨]$/u;
const px = (value: string) => parseFloat(value) || 0;

export function formulaPieces(node: HTMLElement, cache: FormulaCache): MathPiece[] | null {
    const container = node.matches('mjx-container') ? node : node.querySelector<HTMLElement>(':scope > mjx-container');
    if (!container || container.matches('[display="true"]')) return null;
    const math = container.querySelector<HTMLElement>(':scope > mjx-math');
    if (!math || math.children.length < 3 || math.children.length > 256 ||
        !math.querySelector(':scope > mjx-break') || math.querySelector('a,mjx-merror,br') ||
        container.children.length !== 1 || node !== container && node.children.length !== 1) return null;
    const win = node.ownerDocument.defaultView!;
    const style = win.getComputedStyle(math), outer = win.getComputedStyle(node);
    const tex = math.getAttribute('data-latex');
    const key = tex && tex.length < 1024 ? JSON.stringify([tex, math.childElementCount, math.className, style.font, style.fontSize,
        style.fontFamily, style.letterSpacing, style.wordSpacing, outer.font, outer.fontSize, outer.marginLeft, outer.marginRight,
        container.className, container.getAttribute('style'), math.getAttribute('style'), math.textContent]) : '';
    const cached = key && cache.get(key);
    if (cached) return cached;
    const pieces: MathPiece[] = [];
    let width = px(outer.marginLeft), boundary = 0;
    const em = px(style.fontSize);
    for (const child of math.children) {
        if (child.matches('mjx-break')) {
            if (++boundary > MAX_MATH_BREAKS) return null;
            const next = child.nextElementSibling;
            const sign = next?.matches('mjx-mo') ? next.textContent?.trim() || '' : '';
            const cost = relation.test(sign) ? 65 : binary.test(sign) ? 145 : 0;
            // A breakable space may have collapsed to zero on an already
            // wrapped line. Recover its nominal TeX width in math units.
            const size = child.getAttribute('size');
            const gap = size === '3' ? em * 4 / 18 : size === '4' ? em * 5 / 18 : child.getBoundingClientRect().width;
            if (width > 0 && cost) {
                pieces.push({ width, gap, cost, boundary });
                width = 0;
            } else width += gap;
        } else {
            const css = win.getComputedStyle(child);
            const box = child.getBoundingClientRect();
            if (!Number.isFinite(box.width) || child.getClientRects().length !== 1) return null;
            width += box.width + px(css.marginLeft) + px(css.marginRight);
        }
    }
    width += px(outer.marginRight);
    if (!pieces.length || !(width > 0)) return null;
    pieces.push({ width, gap: 0, cost: 0, boundary: 0 });
    // Keep short identities such as a=b together. A line full of short
    // expressions should wrap at their separators, not at every equals sign.
    const total = pieces.reduce((sum, piece) => sum + piece.width + piece.gap, 0);
    if (total <= em * 5) pieces.splice(0, pieces.length, { width: total, gap: 0, cost: 0, boundary: 0 });
    if (key && node.ownerDocument.fonts.status === 'loaded') {
        if (cache.size >= 192) {
            const oldest = cache.keys().next();
            if (!oldest.done) cache.delete(oldest.value);
        }
        cache.set(key, pieces);
    }
    return pieces;
}

export function mathGap(piece: MathPiece): KpItem {
    return { type: 'glue', width: piece.gap, stretch: 0, shrink: 0, breakCost: piece.cost };
}
