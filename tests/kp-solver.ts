import test from 'node:test';
import assert from 'node:assert/strict';
import { KP_FORBIDDEN, KP_FORCED, solveParagraph, type KpItem } from '../src/typography/solver';
import { characterGap, fitProse, intercharacterGap, mathGap, textItem, textParts, type Part } from '../src/typography/inline';

const box = (width: number): KpItem => ({ type: 'box', width });
const glue = (width = 3, stretch = 3, shrink = 1): KpItem => ({ type: 'glue', width, stretch, shrink });
const penalty = (cost: number, width = 0, flagged = false): KpItem => ({ type: 'penalty', width, cost, flagged });
function words(widths: number[]) { return widths.flatMap((width, index) => index ? [glue(), box(width)] : [box(width)]); }

test('CJK and math use one fixed gap, Latin keeps its measured space, ordinary prose remains flexible', () => {
    const math: Part = { kind: 'inline', text: '(x)', math: true };
    const [han, space, latin] = textParts('设 for');
    for (const [left, right] of [[han, math], [math, han]]) {
        assert.ok(intercharacterGap(left, right));
        const implicit = characterGap(16, left, right);
        assert.deepEqual(implicit, { ...glue(3.2, 0, 0), mathSpace: true });
        assert.deepEqual(textItem(space, 8, 16, left, right), implicit);
    }
    assert.deepEqual(textItem(space, 7, 16, latin, math), { ...glue(7, 0, 0), mathSpace: true });
    assert.deepEqual(textItem(space, 7, 16, math, latin), { ...glue(7, 0, 0), mathSpace: true });
    assert.deepEqual(textItem(space, 7, 16, han, { kind: 'inline', text: 'link' }), textItem(space, 7, 16, han, latin));
    assert.equal(textItem(textParts('\u00a0')[0], 7, 16, math, latin).type, 'box');
});

test('Typeset punctuation tightly without allowing a break before a closing mark', () => {
    const math: Part = { kind: 'inline', text: '', math: true };
    for (const character of '，。；：、,.:;!?）') {
        const [punct] = textParts(character);
        assert.equal(intercharacterGap(math, punct), false);
        const space = textItem(textParts(' ')[0], 8, 16, math, punct);
        assert.equal(space.width, 0);
        assert.equal(solveParagraph([box(20), space, box(10)], 20), null);
    }
    const [comma] = textParts('，');
    assert.equal(characterGap(16, comma, math).width, 0);
    assert.equal(textItem(textParts(' ')[0], 8, 16, comma, math).width, 0);
    assert.equal(textItem(textParts(' ')[0], 8, 16, textParts('（')[0], math).width, 0);
});

test('Math breaks prefer prose, then relations, and cap gaps for sparse lines', () => {
    const relation = mathGap({ width: 0, gap: 0, boundary: 1, cost: 65 });
    const binary = mathGap({ width: 0, gap: 0, boundary: 2, cost: 145 });
    const choose = (a: KpItem, b: KpItem) => fitProse([box(30), a, box(0), b, box(18)], 30, 0, 16, true)!.lines[0].to;
    assert.equal(choose(binary, relation), 3);
    assert.equal(choose(relation, glue(0, 1, 0)), 3);
    const sparse = fitProse([box(40), glue(3, 2, 1), box(50), relation, box(100)], 145, 0, 16, true)!;
    assert.ok(sparse.lines[0].slack! > 40);
    assert.ok(sparse.lines[0].ratio <= 1.6);
    const formula: KpItem = { type: 'box', width: 65, math: true };
    const dense = fitProse([box(8), glue(), formula, glue(), box(70)], 100, 0, 16, true)!;
    assert.ok(dense.lines[0].slack! > 10 && dense.lines[0].ratio <= 1.6);
    // A formula much later in a proof must not turn normal word spaces
    // into a ragged edge on an otherwise justifiable text line.
    const mixed = fitProse([box(45), glue(), box(46), glue(), formula], 100, 0, 16, true)!;
    assert.equal(mixed.lines[0].ratio, 2);
    assert.equal(mixed.lines[0].slack, undefined);
});

test('KP optimizes complete paragraphs rather than choosing the fullest current line', () => {
    const items = words([16, 11, 16, 8, 13, 19, 10, 16, 16, 21, 23, 9]);
    const solution = solveParagraph(items, 60)!;
    assert.ok(solution);
    assert.deepEqual(solution.lines.map(line => [line.from, line.to]), [[0, 5], [6, 13], [14, 19], [20, 23]]);
    // Greedy fits four words on line one but leaves line two with ratio 2.
    // The global solution moves the fourth word to line two and lowers total demerits.
    const greedyRatios = [0, 2, 1 / 6, 0];
    const greedyDemerits = greedyRatios.reduce((sum, ratio) => sum + (10 + 100 * Math.abs(ratio) ** 3) ** 2, 20000);
    assert.ok(solution.demerits < greedyDemerits);
    for (const line of solution.lines) assert.ok(line.ratio >= -1 && line.ratio <= 2.5);
    assert.equal(solution.lines.at(-1)!.ratio, 0);
});

test('KP selected glue, trailing glue and penalty widths follow their boundary semantics', () => {
    const gaps = solveParagraph([glue(), box(10), glue(), box(10), glue(30, 0, 0)], 10)!;
    assert.deepEqual(gaps.lines, [{ from: 1, to: 2, ratio: 0, final: false }, { from: 3, to: 5, ratio: 0, final: true }]);
    const hyphen = solveParagraph([box(8), penalty(KP_FORCED, 2, true), box(10)], 10)!;
    assert.deepEqual(hyphen.lines.map(line => [line.from, line.to, line.ratio]), [[0, 2, 0], [2, 3, 0]]);
    assert.equal(solveParagraph([box(8), penalty(KP_FORCED, 3), box(10)], 10), null);
    assert.equal(solveParagraph([box(8), penalty(KP_FORBIDDEN, 100), box(2)], 10)!.lines.length, 1);
});

test('KP honors mandatory and forbidden breaks and supports first-line width', () => {
    assert.deepEqual(solveParagraph([box(10), penalty(KP_FORCED), box(10)], 10)!.lines.map(line => line.to), [2, 3]);
    assert.equal(solveParagraph([box(10), penalty(KP_FORBIDDEN), box(10)], 10), null);
    const indented = solveParagraph(words([10, 10, 10, 10]), [10, 36])!;
    assert.deepEqual(indented.lines.map(line => [line.from, line.to]), [[0, 1], [2, 7]]);
    assert.equal(indented.lines.at(-1)!.ratio, 0);
    const unflagged = solveParagraph([box(10), penalty(KP_FORCED), box(10), penalty(KP_FORCED), box(10)], 10)!;
    const flagged = solveParagraph([box(10), penalty(KP_FORCED, 0, true), box(10), penalty(KP_FORCED, 0, true), box(10)], 10)!;
    assert.equal(flagged.demerits - unflagged.demerits, 10000);
});

test('KP shrinks overshooting lines and permits a short CJK final line', () => {
    const shrinking = solveParagraph([box(5), glue(3, 2, 2), box(5)], 12)!;
    assert.equal(shrinking.lines.length, 1); assert.equal(shrinking.lines[0].ratio, -.5);
    const cjk = [box(10), glue(0, 1, 0), box(10), glue(0, 1, 0), box(10)];
    assert.deepEqual(solveParagraph(cjk, 20)!.lines.map(line => [line.from, line.to, line.ratio]), [[0, 3, 0], [4, 5, 0]]);
    assert.equal(solveParagraph([box(21)], 20), null);
});

test('KP rejects invalid measurements and bounds pathological paragraphs', () => {
    for (const items of [[], [box(NaN)], [box(-1)], [glue(0, Infinity)], [glue(1, 1, 2)], [penalty(Infinity)]]) assert.equal(solveParagraph(items, 20), null);
    for (const width of [0, -1, NaN, Infinity, [], new Array<number>(1), [20, NaN], [20, 20, 20]]) assert.equal(solveParagraph([box(1)], width), null);
    assert.equal(solveParagraph(Array.from({ length: 1201 }, () => box(0)), 20), null);
    // Zero-size material creates a dense graph of plausible breaks; the work budget must stop it.
    const dense = Array.from({ length: 1199 }, (_, index) => index % 2 ? glue(0, 100, 0) : box(0));
    assert.equal(solveParagraph(dense, 20), null);
});

test('KP reserves end-marker width on the final line without narrowing preceding lines', () => {
    const items = [box(10), glue(0, 5, 0), box(10), glue(0, 5, 0), box(10), glue(0, 5, 0), box(10)];
    assert.equal(solveParagraph(items, 40)!.lines.length, 1);
    const solution = solveParagraph(items, 40, 10)!;
    assert.ok(solution && solution.lines.length === 2);
    const last = solution.lines.at(-1)!;
    let natural = 0;
    for (let index = last.from; index < last.to; index++) natural += items[index].width;
    assert.ok(natural <= 30);
    for (const reserve of [-1, NaN, Infinity, 36]) assert.equal(solveParagraph(items, 36, reserve), null);
});
test('KP emergency tolerance returns actual fully justified spacing', () => {
    const items = [box(100), glue(5, 2, 0), box(100), glue(5, 2, 0), box(100)];
    assert.equal(solveParagraph(items, 230), null);
    const result = solveParagraph(items, 230, 0, 20)!;
    assert.equal(result.lines.length, 2);
    const line = result.lines[0]; let filled = 0;
    for (let index = line.from; index < line.to; index++) {
        const item = items[index]; filled += item.width + (item.type === 'glue' ? line.ratio * item.stretch : 0);
    }
    assert.equal(filled, 230);
    assert.equal(solveParagraph([box(100), glue(0, 0, 0), box(100)], 130, 0, 40), null, 'A short unit without visible flexible gaps cannot be justified');
    for (const allowance of [-1, NaN, Infinity]) assert.equal(solveParagraph(items, 230, 0, allowance), null);
});
