import test from 'node:test';
import assert from 'node:assert/strict';
import Engine from '../src/indexing/engine';
import { relations, neighbours, edgeKey, applicable, bindings, symbolMarkdown, remapKnowledge, type SymbolBinding } from '../src/workspace/knowledge';
import { defaults, typographyValues } from '../src/typography/preferences';
import { exportProfile, parseProfile, mergeProfile } from '../src/workspace/profiles';
import { DEFAULTS } from '../src/settings';
import { fitProse } from '../src/typography/inline';
import { currentEntry } from '../src/workspace/knowledge';
import { printRules, paginationRisks } from '../src/export/publication';

test('Two proofs, reverse edges, ignored comparisons, cycles and isolated mentions',()=>{
    const a=Engine.parse('A.md','> [!def] Compact\n> A\n\n^d\n\n> [!lem] Step\n> B\n\n^l\n\n> [!proof]\n> See [[#^d]] and [[#^d]].\n\n> [!thm] Result\n> C\n\n^t\n\n> [!proof]\n> Use [[#^l]].\n\nSee [[#^d]].');
    const b=Engine.parse('B.md','> [!proof] [[A#^t]]\n> Compare [[A#^d]].\n\n> [!proof] [[A#^l]]\n> Uses [[A#^t]].');
    const graph=Engine.graph([a,b]),d=a.blocks.get('d')!,l=a.blocks.get('l')!,r=a.blocks.get('t')!;
    const edges=relations(graph,new Set([edgeKey(r,d)]));
    assert.equal(edges.proofs.get(r)?.length,2);
    assert.equal(edges.proves.get(b.theorems[0]),r);
    assert.deepEqual(edges.ignored.get(r),[d]);
    assert.deepEqual(edges.needs.get(r),[l]);
    assert.deepEqual(edges.uses.get(d),[l]);
    assert.deepEqual(neighbours(r,edges.needs),[[l],[d]]);
    assert.equal(edges.references.get(d),4);
    const replacement=Engine.graph([Engine.parse(a.path,a.source),Engine.parse(b.path,b.source)]);
    assert.notEqual(currentEntry(replacement,r),r);
    assert.equal(relations(replacement).proofs.get(currentEntry(replacement,r)!)?.length,2);
});
test('Unresolved explicit proof and a detached proof never attach by accident',()=>{
    const a=Engine.parse('A.md','> [!thm] X\n> x\n\n> [!proof] [[#^missing]]\n> x\n\nText\n\n> [!proof]\n> x');
    assert.equal(relations(Engine.graph([a])).proves.size,0);
});
test('Definitions, pending statements and ignored links follow path and label renames',()=>{
    const settings={symbolBindings:JSON.stringify([{path:'Math/A.md',block:'def-x',scope:'book',book:'Math/Course.md',meaning:'Orbit',tex:'x'}]),
        pendingProofs:JSON.stringify(['Math/A.md#^def-x']),excludedDependencies:JSON.stringify([JSON.stringify(['Math/C.md#^t','Math/A.md#^def-x'])])};
    const moved=remapKnowledge(settings,'Math','Course');
    const renamed=remapKnowledge(moved,'Course/A.md','Course/A.md','def-x','def-y');
    assert.equal(bindings(renamed.symbolBindings)[0].block,'def-y');
    assert.equal(bindings(renamed.symbolBindings)[0].book,'Course/Course.md');
    assert.ok(renamed.pendingProofs.includes('Course/A.md#^def-y'));
    assert.ok(renamed.excludedDependencies.includes('Course/A.md#^def-y'));
});
test('Symbols have scoped visibility, exact TeX and linked Markdown table output',()=>{
    const make=(scope:SymbolBinding['scope']):SymbolBinding=>({scope,tex:'W^s(p)',meaning:'Stable | set',path:'A/defs.md',block:'def-a',book:'Book.md'});
    const rows=bindings(JSON.stringify([make('vault'),make('note'),make('folder'),make('book'),null]));
    const books=new Map([['Book.md',new Set(['A/defs.md','B.md'])]]);
    assert.deepEqual(applicable(rows,'A/defs.md',books,'$W^s(p)$').map(i=>i.scope),['note','folder','book','vault']);
    assert.deepEqual(applicable(rows,'A/X.md',books).map(i=>i.scope),['folder','vault']);
    assert.deepEqual(applicable(rows,'B.md',books).map(i=>i.scope),['book','vault']);
    assert.equal(applicable(rows,'AA/X.md',books).length,1);
    assert.equal(applicable(rows,'B.md',books,'W').length,0);
    assert.ok(symbolMarkdown(rows,['Symbol','Meaning','Definition']).includes('Stable \\| set | [[A/defs#^def-a]]'));
});
test('Typography profiles reject CSS injection and never include symbol paths',()=>{
    const prefs=JSON.stringify({...defaults,latin:'Times New Roman',gap:.15});
    const json=exportProfile({...DEFAULTS,typography:prefs,symbolBindings:'private.md'});
    assert.ok(!json.includes('private.md'));
    const profile=parseProfile(json);
    assert.equal(mergeProfile(DEFAULTS,profile,false,true).typography,prefs);
    assert.equal(mergeProfile(DEFAULTS,profile,false,false).typography,'{}');
    assert.throws(()=>parseProfile(json.replace('Times New Roman','url(http://example.org)')));
    assert.equal(typographyValues(prefs)['--an-math-gap'],'0.15');
});
test('Windowed line fitting covers all input without a repeated first-line indent',()=>{
    const items=Array.from({length:2501},(_,i)=>i%2?{type:'glue' as const,width:0,stretch:2,shrink:0}:{type:'box' as const,width:10});
    const result=fitProse(items,[180,200],0,16,false)!;
    assert.equal(result.lines.filter(l=>l.final).length,1);
    assert.equal(result.lines[0].to,35);
    for(let i=1;i<result.lines.length;i++)assert.equal(result.lines[i].from,result.lines[i-1].to+1);
    assert.equal(result.lines.at(-1)?.to,items.length);
});
test('Publication headers escape CSS and page gaps respect chapter boundaries',()=>{
    const css=printRules({header:'chapter',duplex:true},'Book',['First</style>','Next']);
    assert.ok(css.includes('@page:left')&&css.includes('anChapter2')&&!css.includes('</style>'));
    const item={name:'A',chapter:1,start:'a',end:'a',forced:false};
    const positions={a:{page:0,x:0,y:350},b:{page:1,x:0,y:500}};
    assert.equal(paginationRisks([item,{...item,start:'b'}],positions)[0].type,'gap');
    assert.equal(paginationRisks([item,{...item,start:'b',chapter:2}],positions).length,0);
});
