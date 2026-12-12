import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { editorInfoField, editorLivePreviewField } from 'obsidian';
import { createParagraphLayoutController, layoutParagraphs, restoreParagraphs } from '../src/typography/dom';
import { createLiveParagraphExtension } from '../src/typography/live';
import { DEFAULTS } from '../src/settings';
import { paragraphStatus } from '../src/typography/status';
import { formulaPieces } from '../src/typography/inline';

const check = (ok: unknown, why: string) => { if (!ok) throw new Error(why); };
const settle = (ms = 360) => new Promise(resolve => setTimeout(resolve, ms));
const tex = 'a+b+c+d+e+f=g+h+i+j+k+l+m+n+o+p';

// The test renderer bundles MathJax 3. Model the CHTML markers emitted by
// Obsidian's MathJax 4, including a nested break that must never be promoted.
function expression(latex = tex) {
    const span = document.createElement('span');
    span.className = 'math';
    const container = document.createElement('mjx-container'), math = document.createElement('mjx-math');
    container.setAttribute('jax', 'CHTML');
    math.dataset.latex = latex;
    span.append(container);
    container.append(math);
    for (const character of latex) {
        const op = character === '+' || character === '=';
        if (op) {
            const gap = document.createElement('mjx-break');
            gap.textContent = ' ';
            math.append(gap);
        }
        const atom = document.createElement(op ? 'mjx-mo' : 'mjx-mi');
        atom.textContent = character;
        atom.style.cssText = 'display:inline-block;width:' + (op ? 12 : 24) + 'px';
        if (character === 'c') atom.append(document.createElement('mjx-break'));
        math.append(atom);
    }
    return span;
}

export async function checkMathParagraphs() {
    const host = document.body.createDiv({ cls: 'markdown-rendered' });
    host.style.cssText = 'width:236px;font:16px/1.6 sans-serif';
    const p = host.createEl('p');
    const original = expression();
    p.append('设 ', original, '，因此成立。');
    const before = p.outerHTML, text = p.textContent, first = original.querySelector('mjx-mi');
    const last = original.querySelector('mjx-mi:last-child');
    try {
        const identity = expression('a=b');
        host.append(identity);
        check(formulaPieces(identity, new Map())?.length === 1, 'Keep a short identity in one box');
        identity.remove();
        const short = host.createEl('p');
        short.style.cssText = 'letter-spacing:1px;word-spacing:2px;line-height:1.8;width:460px';
        short.append('设 ', identity, '得， ', expression('x'), ' ，则', expression('y'), ' 故。');
        const originalShort = short.outerHTML;
        check(layoutParagraphs(short).processed === 1, 'Apply spacing to short, single-line prose');
        const formulas = short.querySelectorAll<HTMLElement>('.math');
        const gapWidth = (node: ChildNode | null) => (node as HTMLElement).getBoundingClientRect().width;
        for (const formula of [formulas[0], formulas[2]]) {
            for (const gap of [formula.previousSibling, formula.nextSibling]) {
                check(Math.abs(gapWidth(gap) - 3.2) < .1, 'Implicit and explicit CJK spaces must both measure 0.2em');
            }
        }
        check(gapWidth(formulas[1].previousSibling) === 0 && gapWidth(formulas[1].nextSibling) === 0,
            'Do not add a second space beside full-width punctuation');
        restoreParagraphs(short);
        check(short.outerHTML === originalShort && short.contains(identity), 'Reversible spacing must preserve literal spaces and formula identity');
        short.remove();
        // Inline-block math can inherit the paragraph indent while its width
        // is being measured. Three extra indents would force a spurious wrap.
        const indented = host.createEl('p');
        indented.style.cssText = 'font-size:16px;width:212px;text-indent:2em';
        indented.append('设 ', expression('x'), '，', expression('y'), '，', expression('z'), '。');
        const originalIndent = indented.outerHTML;
        const fitted = layoutParagraphs(indented);
        const firstRow = indented.querySelector<HTMLElement>('.an-kp-line');
        check(fitted.processed === 1 && indented.querySelectorAll('.an-kp-line').length === 1 &&
            firstRow?.style.paddingInlineStart === '32px' && firstRow.scrollWidth <= firstRow.clientWidth + 1,
            'Measure the two-em indent once per paragraph, never once per inline equation');
        restoreParagraphs(indented);
        check(indented.outerHTML === originalIndent, 'Restoring an indented equation paragraph must preserve its native style');
        indented.remove();
        check(layoutParagraphs(host).processed === 1, 'A formula wider than the column must wrap at MathJax opportunities');
        check(p.querySelectorAll('.an-kp-continuation').length >= 2, 'A long equation must split across several rows');
        check(p.textContent === text && p.contains(first) && p.contains(last), 'All original atoms must survive');
        for (const line of p.querySelectorAll<HTMLElement>('.an-kp-line')) {
            check(line.scrollWidth <= line.clientWidth + 2, 'Formula rows must fit');
            check(!line.textContent?.trim().startsWith('，'), 'Trailing punctuation must follow its formula');
        }
        const copy = p.cloneNode(true) as HTMLElement;
        restoreParagraphs(copy);
        check(copy.outerHTML === before, 'Serialized formula fragments must rejoin in order');
        restoreParagraphs(p);
        check(p.outerHTML === before && p.querySelector('.math') === original && original.contains(last), 'Reflow must restore the original MathJax tree');
        const next = host.createEl('p');
        next.append('第二段用于检查排版是否随其他段落的变化而重复更新。'.repeat(5));
        const controller = createParagraphLayoutController(host);
        try {
            await settle();
            const line = next.querySelector('.an-kp-line');
            check(line && p.querySelector('.an-kp-line'), 'Expected two optimized paragraphs, got ' +
                [p, next].map(el => el.querySelectorAll('.an-kp-line').length).join(','));
            const firstRow = p.firstChild;
            host.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 21 }));
            p.style.width = '214px';
            await settle(135);
            check(firstRow === p.firstChild, 'Reading view must defer layout during touch');
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 21 }));
            host.dispatchEvent(new Event('scroll'));
            await settle(95);
            check(firstRow === p.firstChild, 'Inertia must postpone reflow');
            await settle();
            check(p.firstChild !== firstRow && next.querySelector('.an-kp-line') === line, 'Recompute only the changed paragraph');
        } finally { controller.dispose(); }
    } finally { restoreParagraphs(host); host.remove(); }

    const editor = document.body.createDiv();
    editor.style.width = '260px';
    const source = 'Start.\n\n设 $' + tex + '$，因此成立。\n\nEnd.';
    class Formula extends WidgetType { toDOM() { return expression(); } }
    const widgets = StateField.define({
        create: () => Decoration.set([Decoration.replace({ widget: new Formula() }).range(source.indexOf('$'), source.lastIndexOf('$') + 1)]),
        update: (value, tr) => value.map(tr.changes),
        provide: field => EditorView.decorations.from(field)
    });
    const plugin: any = { settings: { ...DEFAULTS, kpLivePreview: true }, refreshEffect: StateEffect.define<number>() };
    const view = new EditorView({ parent: editor, state: EditorState.create({ doc: source, extensions: [
        editorInfoField, editorLivePreviewField, EditorView.lineWrapping, widgets, createLiveParagraphExtension(plugin)
    ] }) });
    view.contentDOM.style.minWidth = '0';
    view.contentDOM.style.width = '100%';
    try {
        const row = () => view.contentDOM.querySelector<HTMLElement>('.math')!.closest<HTMLElement>('.cm-line')!;
        const split = () => row().querySelector('[class*="an-kp-split-"]');
        // Hidden Electron windows can delay the first CodeMirror measure.
        for (let i = 0; i < 10 && !split(); i++) {
            view.requestMeasure();
            await settle(220);
        }
        const math = row().querySelector('.math');
        check(split() && row().scrollWidth <= row().clientWidth + 2, 'Live Preview must wrap the original math widget within its column ' +
            JSON.stringify({ status: paragraphStatus(row()), split: split()?.className, width: row().clientWidth, scroll: row().scrollWidth, visible: view.inView }));
        const tops = new Set([...row().querySelectorAll('mjx-mi')].map(n => Math.round(n.getBoundingClientRect().top)));
        check(tops.size >= 3, 'Selected live breaks must create visual lines');
        const gap = row().querySelector<HTMLElement>('.an-kp-live-gap');
        check(gap && Math.abs(gap.getBoundingClientRect().width - .2 * parseFloat(getComputedStyle(row()).fontSize)) < .1,
            'Live Preview must preserve the 0.2em gap before an inline formula');
        view.dispatch({ changes: { from: 1, insert: 'Z' } });
        check(split() && row().querySelector('.math') === math, 'Edits above a formula must retain its layout and native widget');
        view.dispatch({ selection: { anchor: source.indexOf('$') } });
        check(!split() && !row().querySelector('.an-kp-live-line'), 'Caret entry must restore native layout immediately');
        view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
        await settle();
        check(!split(), 'A cross-paragraph selection must remain native');
        view.dispatch({ selection: { anchor: 0 } });
        await settle();
        check(split(), 'Leaving a math paragraph must restore its planned layout');
        check(view.state.doc.toString() === 'SZ' + source.slice(1), 'Presentation breaks must preserve the exact Markdown');
    } finally { view.destroy(); editor.remove(); }
}
