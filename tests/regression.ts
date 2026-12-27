import test from 'node:test';
import { algorithmBlocks, parseAlgorithm } from '../src/algorithms/model';
import './kp-solver';
import './workspace-tools';
import './knowledge';
import './reference-suggestions';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Engine from '../src/indexing/engine';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { measurePdf, finishPdf, PROBE } from '../src/export/pdf-postprocess';
import AcademicNotes from '../src/main';
import { ReferenceSuggest } from '../src/ui/modals';
import { ENGLISH, setLanguage, t } from '../src/i18n';
import { AcademicSettings } from '../src/ui/settings-tab';
import { setTestLanguage, MockElement, Setting, Platform } from './obsidian-mock';
import { pdfAvailability } from '../src/export/pdf';
import { environmentTemplate } from '../src/ui/environment';
import { figureMetadata } from '../src/rendering/figure-layout';
import { appearanceValues, parseAppearance, titleInk, MOTIFS } from '../src/rendering/custom-appearance';
import { parseDiagram, diagramFence, diagramBlocks, resizeDiagram, removeNode, removeArrow, isCommutingTriangle, type DiagramData } from '../src/diagrams/model';
import { commutationArc } from '../src/diagrams/geometry';
import { mathSource } from '../src/diagrams/math';
import { normalizeFloatOptions } from '../src/export/floats';
import { migratePaletteSettings, paletteOverrides, paletteValues, customPalettes, defaultRoleColor, PRESETS } from '../src/rendering/palettes';
import { DEFAULTS as PluginDefaults } from '../src/settings';
import { diagramDeletionRange } from '../src/ui/diagram-modal';
import { mathContinuationLines } from '../src/typography/continuations';
import { proseLines } from '../src/typography/prose';
import { labelInsertion } from '../src/workspace/notes';
import { nativeBlockSpan, patchNativeBlocks, restoreNativeBlocks } from '../src/indexing/native-blocks';
import { previewTarget, prefersNativePreview, nativePreviewAvailable, nativePreviewRequiresModifier } from '../src/ui/reference-preview';
import { EditorState } from '@codemirror/state';

test('visual prose indentation excludes Markdown structures and detects paragraph starts', () => {
  const source = ['---','title: Fiction','---','# Heading','','First paragraph','continuation','','- list','lazy continuation','','> [!proof]','> Proof body','> second line','','[[note|alias]] prose','','$$','x+y','$$','','```text','code','```','','Setext','---','','^block-id','![image](example.svg)'].join('\n');
  const state = EditorState.create({doc: source});
  assert.deepEqual(proseLines(state).map(line => [state.doc.lineAt(line.from).text,line.start]), [['First paragraph',true],['continuation',false],['> Proof body',true],['> second line',false],['[[note|alias]] prose',true]]);
  assert.equal(PluginDefaults.paragraphIndent,false);
});

test('commutativity markers validate their paths, survive round trips and prune after edits', () => {
  const initial: DiagramData = { version: 1, grid: 3, nodes: [{id:'a',row:0,col:0,label:'A'}, {id:'b',row:0,col:2,label:'B'}, {id:'c',row:2,col:2,label:'C'}], arrows: [['a','b'],['b','c'],['a','c']].map(([from,to],i) => ({id:'e-'+i,from,to,label:'',style:'solid',side:'above'})), commutations: [{id:'c-1',from:'a',via:'b',to:'c'}] };
  const copy = () => parseDiagram(JSON.stringify(initial));
  assert.deepEqual(parseDiagram(diagramBlocks(diagramFence(initial))[0].source), initial);
  assert.equal(isCommutingTriangle(initial,'a','b','c'),true); assert.equal(isCommutingTriangle(initial,'c','b','a'),false);
  assert.throws(() => parseDiagram(JSON.stringify({...initial, arrows: initial.arrows.slice(1)})));
  assert.throws(() => parseDiagram(JSON.stringify({...initial, commutations: [...initial.commutations!, ...initial.commutations!]})));
  const collinear = copy(); collinear.nodes[2].row = 0; collinear.nodes[2].col = 1;
  assert.throws(() => parseDiagram(JSON.stringify(collinear)));
  for (const edit of [(d:DiagramData)=>removeArrow(d,'e-0'), (d:DiagramData)=>removeNode(d,'b'), (d:DiagramData)=>resizeDiagram(d,2)]) {
    const data = copy(); edit(data); assert.equal(data.commutations?.length,0); assert.doesNotThrow(()=>parseDiagram(JSON.stringify(data)));
  }
  assert.equal(parseDiagram('{"version":1,"grid":2,"nodes":[],"arrows":[]}').commutations,undefined);
  for (const mirrored of [false,true]) {
    const data = copy(); if(mirrored) data.nodes.forEach(n=>{n.col=2-n.col;});
    const arc = commutationArc(data,data.commutations![0]);
    assert.match(arc.path,/ A /); assert.ok(arc.radius>0 && arc.radius+8<arc.inradius,'Curve and arrowhead must remain inside the triangle');
    assert.ok(Number.isFinite(arc.x) && Number.isFinite(arc.y));
  }
});
test('diagram math accepts bare TeX and dollar or LaTeX delimiters', () => {
  for (const input of ['\\alpha', '$\\alpha$', '$$\\alpha$$', '\\(\\alpha\\)', '\\[\\alpha\\]']) assert.equal(mathSource(input),'\\alpha');
});

test('diagrams share figure counters and references without double-counting wrappers', () => {
  const data = parseDiagram('{"version":1,"grid":2,"caption":"Tensor diagram","nodes":[],"arrows":[]}');
  const fence = diagramFence(data);
  const note = Engine.parse('figures.md', '## Figures\n> [!figure] First\n> ![[a.png]]\n\n^first\n\n' + fence + '\n\n^diagram\n\n> [!figure] Third\n> ![[b.png]]\n\n^third');
  const refs = Engine.parse('references.md', '[[figures#^diagram]]');
  const graph = Engine.graph([note, refs]);
  assert.deepEqual(note.media.map(r => r.number), ['1.1', '1.2', '1.3']);
  assert.equal(note.blocks.get('diagram')?.title, 'Tensor diagram');
  assert.equal(Engine.refText(graph.resolve('figures#^diagram', 'references.md'), graph.settings), 'fig 1.2');
  Engine.graph([note], {}, undefined, new Map([['figures.md', { chapter: 3, mode: 'chapter' }]]));
  assert.equal(note.blocks.get('diagram')?.number, '3.2');
  const wrapped = Engine.parse('wrapped.md', '> [!figure] Wrapper\n' + diagramFence(data, '> ') + '\n\n^wrapper');
  Engine.graph([wrapped]); assert.equal(wrapped.media.length, 1); assert.equal(wrapped.media[0].diagram, undefined);
  for (const source of ['%%\n' + fence + '\n%%', '````markdown\n' + fence + '\n````', '```academic-diagram\ninvalid\n```']) assert.equal(Engine.parse('ignored.md', source).media.length, 0);
  assert.equal(parseDiagram(diagramBlocks(fence)[0].source).caption, 'Tensor diagram');
  assert.throws(() => parseDiagram(JSON.stringify({ ...data, caption: 'x'.repeat(201) })));
  let nestedSource = '> [!proof]\n' + diagramFence(data, '> ') + '\n>\n> The proof continues.';
  const plugin: any = new AcademicNotes(); plugin.scheduleIndex = () => {};
  const editor: any = { getValue: () => nestedSource, getCursor: () => ({ line: 2, ch: 0 }), replaceRange: (text: string, pos: {line:number;ch:number}) => {
    const offset = nestedSource.split('\n').slice(0, pos.line).reduce((n, line) => n + line.length + 1, 0) + pos.ch;
    nestedSource = nestedSource.slice(0, offset) + text + nestedSource.slice(offset);
  } };
  plugin.labelBlock(editor, { path: 'nested.md' });
  const labelled = Engine.parse('nested.md', nestedSource);
  assert.ok(labelled.media[0].id, 'Add-ID command must retain quote depth for a diagram inside a proof');
  assert.equal(labelled.blocks.get(labelled.media[0].id!)?.diagram, true);
});

test('diagram deletion removes its own anchor and preserves surrounding notes and parent anchors', () => {
  const data = parseDiagram('{"version":1,"grid":2,"nodes":[],"arrows":[]}');
  const source = 'Before\n\n' + diagramFence(data) + '\n\n^diagram\n\nAfter';
  const block = diagramBlocks(source)[0], range = diagramDeletionRange(source, block.from, block.to);
  const remaining = source.slice(0, range.from) + source.slice(range.to);
  assert.match(remaining, /^Before/); assert.match(remaining, /After$/); assert.ok(!remaining.includes('^diagram'));
  const quoted = '> [!figure] Parent\n' + diagramFence(data, '> ') + '\n\n^parent\n\nAfter';
  const child = diagramBlocks(quoted)[0], nested = diagramDeletionRange(quoted, child.from, child.to);
  assert.equal(nested.to, child.to); assert.ok((quoted.slice(0, nested.from) + quoted.slice(nested.to)).includes('^parent'));
});

test('PDF floating settings validate priorities and bound adjustment attempts', () => {
  assert.deepEqual(normalizeFloatOptions('invalid', Infinity), { mode: 'off', maxRounds: 6 });
  assert.deepEqual(normalizeFloatOptions('move-shrink', 999), { mode: 'move-shrink', maxRounds: 10 });
  assert.equal(normalizeFloatOptions('shrink', -2).maxRounds, 1);
  const plugin: any = { settings: { ...PluginDefaults }, saveSettings: async () => {} };
  const definitions = new AcademicSettings({} as any, plugin).buildSettingRows();
  const choice = definitions.find(d => d.name === 'Figure layout priority (experimental)')!;
  const options: Record<string,string> = {}; let callback: ((v: string) => Promise<void>) | undefined;
  const control: any = { addOptions(v: Record<string,string>) { Object.assign(options,v); return this; }, setValue() { return this; }, onChange(fn: typeof callback) { callback=fn; return this; } };
  choice.render({ addDropdown(fn: (v: unknown) => void) { fn(control); } } as any);
  assert.deepEqual(Object.keys(options), ['off','shrink-move','move-shrink','shrink','move']);
  void callback!('move-shrink'); assert.equal(plugin.settings.pdfFloatMode, 'move-shrink');
});

test('plugin lifecycle registers new commands, drops removed settings and restores appearance', async () => {
  const classes = new Set(['theme-light']);
  const inline = new Map<string, string>([['--an-color-thm', '#123456']]);
  const body = { dataset: {} as Record<string, string>,
    style: { getPropertyValue: (key: string) => inline.get(key) || '', getPropertyPriority: () => '', setProperty: (key: string, value: string) => inline.set(key, value), removeProperty: (key: string) => inline.delete(key) },
    getAttribute: () => null, removeAttribute: () => {},
    classList: { contains: (s: string) => classes.has(s), toggle: (s: string, value: boolean) => value ? classes.add(s) : classes.delete(s) } };
  const previous = { window: globalThis.window, document: globalThis.document, observer: globalThis.MutationObserver };
  globalThis.window = globalThis as any;
  globalThis.document = { body } as any;
  globalThis.MutationObserver = class { observe() {} disconnect() {} } as any;
  const app: any = { metadataCache: { on() {} }, vault: { on() {} }, workspace: { on() {}, onLayoutReady() {} } };
  const plugin: any = new AcademicNotes(app, { id: 'academic-notes', name: 'Academic Notes', version: '2.2.0' } as any);
  plugin.data = { paragraphIndent: true, legacy: true, legacyCaptions: true, followPhycat: true, pythonPath: 'unused', neutralBody: true, lightPalette: 'mint', customAppearance: JSON.stringify({ thm: { light: '#abcdef', dark: '#fedcba', motif: 'laurel' } }) };
  try {
    setTestLanguage('en');
    await plugin.onload();
      assert.equal(plugin.commands.length, 23);
    assert.equal(plugin.commands.find((c: any) => c.id === 'export-current-pdf').name, 'Export current note to PDF');
    assert.ok(!plugin.commands.some((c: any) => c.id === 'setup-pdf'));
    for (const key of ['legacy', 'legacyCaptions', 'followPhycat', 'pythonPath']) assert.ok(!(key in plugin.settings));
    assert.equal(plugin.settings.kpReading, false);
    assert.equal(plugin.settings.kpPdf, false);
    assert.equal(plugin.settings.paragraphIndent, true);
    assert.ok(classes.has('an-prose-indent'));
    assert.equal(body.dataset.anPalette, 'mint');
    assert.ok(classes.has('phb-neutral-body'));
    assert.equal(inline.get('--an-color-thm'), '#abcdef');
    classes.delete('theme-light'); classes.add('theme-dark'); plugin.applyAppearance();
    assert.equal(inline.get('--an-color-thm'), '#fedcba');
    plugin.onunload();
    assert.equal(inline.get('--an-color-thm'), '#123456');
    assert.equal(inline.has('--an-symbol-thm'), false);
    assert.ok(!classes.has('phb-neutral-body') && !classes.has('an-active') && !classes.has('an-prose-indent'));
  } finally { globalThis.window = previous.window; globalThis.document = previous.document; globalThis.MutationObserver = previous.observer; }
});

test('proof references parse without a space and preserve own-line intent and chapter numbering', () => {
  const a = Engine.parse('a.md', '> [!claim] A claim\n> Statement.\n\n^claim-a');
  const b = Engine.parse('b.md', '> [!proof][[a#^claim-a]]\n> Argument.\n\n> [!proof]\n> New-line argument.');
  const graph = Engine.graph([a, b], {}, undefined, new Map([['a.md', { chapter: 1, mode: 'chapter' }], ['b.md', { chapter: 2, mode: 'chapter' }]]));
  assert.equal(b.theorems.length, 2); assert.equal(b.theorems[0].title, '[[a#^claim-a]]');
  assert.equal(b.theorems[0].proofOwnLine, false); assert.equal(b.theorems[1].proofOwnLine, true);
  assert.equal(b.refs[0].target, a.theorems[0]); assert.equal(graph.resolve('a#^claim-a', 'b.md')?.number, '1.1');
  const plugin: any = new AcademicNotes(); plugin.settings = { ...Engine.DEFAULTS };
  assert.match(plugin.exportSource(b, graph), /> \[!proof\] \[\[a#\^claim-a\|clm 1\.1\]\]/);
});

test('diagram data round-trips safely, finds quoted blocks and prunes invalid endpoints on resize', () => {
  const data = parseDiagram(JSON.stringify({ version: 1, grid: 3, nodes: [{ id: 'a', row: 0, col: 0, label: 'M \\otimes_R N' }, { id: 'b', row: 2, col: 2, label: 'P' }], arrows: [{ id: 'f', from: 'a', to: 'b', label: '\\exists! f', style: 'dashed', side: 'above' }] }));
  const fence = diagramFence(data, '> '), note = 'Intro\n\n' + fence + '\n\nConclusion';
  const [block] = diagramBlocks(note); assert.equal(block.prefix, '> '); assert.equal(note.slice(block.from, block.to), fence); assert.deepEqual(parseDiagram(block.source), data);
  assert.equal(diagramBlocks('````markdown\n' + diagramFence(data) + '\n````').length, 0);
  resizeDiagram(data, 2); assert.equal(data.nodes.length, 1); assert.equal(data.arrows.length, 0); removeNode(data, 'a'); assert.equal(data.nodes.length, 0);
  assert.throws(() => parseDiagram('{"version":2,"grid":2,"nodes":[],"arrows":[]}'));
  assert.throws(() => parseDiagram('{"version":1,"grid":2,"nodes":[{"id":"a","row":9,"col":0,"label":"A"}],"arrows":[]}'));
  assert.throws(() => parseDiagram('{"version":1,"grid":2,"nodes":[],"arrows":[{"id":"f","from":"missing","to":"a","label":"f","style":"solid","side":"above"}]}'));
});

test('mobile registers numbering and HTML commands without desktop PDF', async () => {
  const previous = { window: globalThis.window, document: globalThis.document, observer: globalThis.MutationObserver };
  const classes = new Set(['theme-light']);
  const body = { dataset: {} as Record<string, string>,
    style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty() {}, removeProperty() {} },
    getAttribute: () => null, removeAttribute() {},
    classList: { contains: (name: string) => classes.has(name), toggle: (name: string, enabled: boolean) => enabled ? classes.add(name) : classes.delete(name) } };
  globalThis.window = globalThis as any;
  globalThis.document = { body } as any;
  globalThis.MutationObserver = class { observe() {} disconnect() {} } as any;
  Platform.isDesktopApp = false;
  const app: any = { metadataCache: { on() {} }, vault: { on() {} }, workspace: { on() {}, onLayoutReady() {} } };
  const plugin: any = new AcademicNotes(app, { id: 'academic-notes', name: 'Academic Notes', version: '2.7.0' } as any);
  plugin.data={customAppearance:JSON.stringify({thm:{light:'#112233'}})};
  try {
    await plugin.onload();
      assert.equal(plugin.commands.length, 20);
    assert.equal(paletteValues(plugin.settings,'light')['--an-color-thm'],'#112233','Mobile upgrades must migrate colors too');
    assert.ok(plugin.commands.every((command: any) => !command.id.endsWith('-pdf')));
    for (const id of ['export-current', 'export-book', 'insert-reference', 'label-block', 'insert-environment', 'refresh', 'start-layout-diagnostics', 'stop-layout-diagnostics'])
      assert.ok(plugin.commands.some((command: any) => command.id === id), id);
    assert.ok(!new AcademicSettings(app, plugin).buildSettingRows().some(setting => setting.name === 'Open the PDF in Obsidian after export'));
    assert.equal(pdfAvailability().interfaceAvailable, false);
    plugin.onunload();
  } finally {
    Platform.isDesktopApp = true;
    globalThis.window = previous.window; globalThis.document = previous.document; globalThis.MutationObserver = previous.observer;
  }
});

test('language follows Obsidian with English fallback; settings values and placeholders stay stable', () => {
  const plugin: any = { settings: { ...Engine.DEFAULTS, tocDepth: 3, lightPalette: 'forest', darkPalette: 'radiation' }, saveSettings: async () => {} };
  const names: Record<string, string> = { en: 'Paragraph typography', 'zh-CN': '段落排版', 'zh-TW': '段落排版', de: 'Paragraph typography' };
  let baseline: string[][] | undefined;
  for (const [locale, expected] of Object.entries(names)) {
    setLanguage(locale);
    const definitions = new AcademicSettings({} as any, plugin).buildSettingRows();
    assert.equal(definitions[0].name, expected);
    const options: string[][] = [], labels: string[] = [];
    const control: any = { setValue() { return this; }, onChange() { return this; }, addOptions(values: Record<string,string>) { options.push(Object.keys(values)); labels.push(...Object.values(values)); return this; } };
    const row: any = { settingEl: new MockElement(), setHeading() {}, addButton(fn:any) {fn({setButtonText(value:string){labels.push(value);return this;},onClick(){return this;}});}, addDropdown(fn: any) { fn(control); }, addToggle(fn: any) { fn(control); }, addText(fn: any) { fn(control); } };
    definitions.forEach(d => d.render(row));
    if (!baseline) baseline = options;
    assert.deepEqual(options, baseline, 'Stored option IDs must not depend on language');
    if (!locale.startsWith('zh')) assert.ok(!/[\p{Script=Han}]/u.test(definitions.map(d => d.name + d.desc).join(' ') + labels.join(' ')));
    assert.equal(t('重复块 ID：{0}#^{1}', '用户笔记.md', 'block'), locale.startsWith('zh') ? '重复块 ID：用户笔记.md#^block' : 'Duplicate block ID: 用户笔记.md#^block');
  }
  for (const [key, value] of Object.entries(ENGLISH)) {
    assert.deepEqual((key.match(/\{\d+\}/g) || []).sort(), (value.match(/\{\d+\}/g) || []).sort(), key);
  }
  setLanguage('en');
});

test('custom appearance accepts only known roles, safe colors and bundled motifs', () => {
  assert.deepEqual(parseAppearance('invalid'), {});
  const settings = JSON.stringify({ thm: { light: '#f0eedd', dark: '#112233', motifLight: '#345678', motif: 'quill' }, assumption: { light: 'url(https://bad.invalid)', motif: 'url(x)' }, unknown: { light: '#ffffff' } });
  const light = appearanceValues(settings, false), dark = appearanceValues(settings, true);
  assert.equal(light['--an-color-thm'], '#f0eedd'); assert.equal(dark['--an-color-thm'], '#112233');
  assert.equal(light['--an-ink-thm'], '#000000'); assert.equal(dark['--an-ink-thm'], '#ffffff');
  assert.equal(light['--an-motif-color-thm'], '#345678'); assert.equal(dark['--an-motif-color-thm'], undefined);
  assert.ok(light['--an-symbol-thm'].startsWith('url("data:image/svg+xml,'));
  assert.equal(light['--an-color-assumption'], undefined); assert.equal(light['--an-color-unknown'], undefined);
  assert.equal(appearanceValues('{"thm":{"motif":"none"}}', false)['--an-symbol-thm'], 'none');
  assert.equal(titleInk('#ffffff'), '#000000'); assert.equal(titleInk('#000000'), '#ffffff');
  assert.equal(Object.keys(MOTIFS).length, 9);
});

test('H6 is a heading; explicit figures are numbered; code fences are not declarations', () => {
  const note = Engine.parse('a.md', '## Section\n###### 1.2.3 Heading\n\n> [!figure] Figure\n> image\n\n^fig-one\n\n```md\n## Fake\n> [!thm] Fake\n```');
  Engine.graph([note]);
  assert.equal(note.media.length, 1);
  assert.equal(note.media[0].number, '1.1');
  assert.equal(note.headings[1].level, 6);
  assert.equal(note.theorems.length, 0);
});

test('cross-file references control equation numbering and book renumbering', () => {
  const a = Engine.parse('a.md', '## Section\n$$x=1$$\n\n^eq-one\n\n$$y=2$$\n\n^eq-two');
  const b = Engine.parse('b.md', '[[a#^eq-one]]');
  let graph = Engine.graph([a, b]);
  assert.deepEqual(a.equations.map(e => e.number), ['1.1', '']);
  assert.equal(Engine.refText(b.refs[0].target, graph.settings), 'eq:1.1');
  graph = Engine.graph([a, b], {}, undefined, new Map([['a.md', { chapter: 2, mode: 'chapter-section' }]]));
  assert.equal(a.equations[0].number, '2.1.1');
  assert.equal(graph.resolve('a#^eq-one', 'b.md'), a.equations[0]);
});

test('LaTeX \\label and \\eqref use block IDs and plugin numbers', () => {
  const note = Engine.parse('eq.md', ['## Section', '$$', 'E=mc^2', '$$', '^eq-a', '', '$$\\eqref{eq-a}$$', '',
    '$$', 'F=ma \\label{eq-b}', '$$', '', '$$\\ref{eq-b}$$'].join('\n'));
  const graph = Engine.graph([note]);
  assert.equal(note.blocks.get('eq-a')?.number, '1.1');
  assert.equal(note.blocks.get('eq-b')?.number, '1.2');
  assert.deepEqual(note.refs.filter(r => r.syntax === 'latex').map(r => [r.command, r.label, r.block, r.target?.id]),
    [['eqref', 'eq-a', 'eq-a', 'eq-a'], ['ref', 'eq-b', 'eq-b', 'eq-b']]);
  const resolve = (label: string) => graph.resolveLabel(label, note.path);
  assert.equal(Engine.taggedTex(note.blocks.get('eq-a')!, resolve), 'E=mc^2\n\\tag{1.1}');
  assert.equal(Engine.taggedTex(note.equations[1], resolve), '\\text{(1.1)}');
  assert.equal(Engine.taggedTex(note.equations[3], resolve), '\\text{1.2}');
});

test('LaTeX labels and \\eqref resolve across files, aliases and colons', () => {
  const a = Engine.parse('a.md', '$$x=1 \\tag{A}$$ ^eq-a');
  const b = Engine.parse('b.md', '$$\\eqref{a#^eq-a}$$');
  const cross = Engine.graph([a, b]);
  assert.equal(a.equations[0].number, 'A');
  assert.equal(b.refs[0].target, a.equations[0]);
  assert.equal(Engine.taggedTex(b.equations[0], label => cross.resolveLabel(label, b.path)), '\\text{(A)}');
  assert.equal(Engine.taggedTex(a.equations[0]), 'x=1 \\tag{A}');
  const alias = Engine.parse('alias.md', '$$x=1 \\label{foo}$$ ^bar\n\n$$\\eqref{foo}$$ $$\\eqref{bar}$$');
  Engine.graph([alias]);
  assert.equal(alias.blocks.get('foo'), alias.equations[0]);
  assert.equal(alias.blocks.get('bar'), alias.equations[0]);
  assert.equal(alias.equations[0].id, 'bar');
  const colon = Engine.parse('colon.md', '$$x=1 \\label{eq:foo}$$\n\n$$\\eqref{eq:foo}$$');
  const colonGraph = Engine.graph([colon]);
  assert.equal(colon.blocks.get('eq:foo')?.number, '1');
  assert.equal(Engine.taggedTex(colon.equations[1], label => colonGraph.resolveLabel(label, colon.path)), '\\text{(1)}');
});

test('unresolved and commented LaTeX references do not invent targets or numbers', () => {
  const missing = Engine.parse('missing.md', '$$x=1$$\n\n$$\\eqref{missing}$$'), graph = Engine.graph([missing]);
  assert.equal(missing.refs[0].target, null);
  assert.equal(missing.equations[0].number, '');
  assert.equal(Engine.taggedTex(missing.equations[1], label => graph.resolveLabel(label, missing.path)), '\\text{??}');
  const commented = Engine.parse('comment.md', '$$x=1 % \\eqref{nope}\n$$ ^eq\n\n$$\\eqref{eq}$$');
  const commentedGraph = Engine.graph([commented]);
  assert.equal(commented.refs.filter(r => r.syntax === 'latex').length, 1);
  assert.equal(commented.equations[0].number, '1');
  assert.equal(Engine.taggedTex(commented.equations[1], label => commentedGraph.resolveLabel(label, commented.path)), '\\text{(1)}');
});


test('a \\label on a row numbers only that row in multi-line environments', () => {
  const note = Engine.parse('rows.md', ['## Sec', '$$', '\\begin{align*}', 'a &= b \\\\', 'c &= d \\label{eq:c}', '\\end{align*}', '$$', '', '$$\\eqref{eq:c}$$'].join('\n'));
  const graph = Engine.graph([note]), eq = note.equations[0];
  assert.deepEqual(eq.rowGroups, [['eq:c']]);
  assert.deepEqual(eq.rowNumbers, { 'eq:c': '1.1' });
  assert.equal(eq.number, '1.1');
  assert.equal(Engine.taggedTex(eq, label => graph.resolveLabel(label, note.path)), '\\begin{align*}\na &= b \\\\\nc &= d \\tag{1.1}\n\\end{align*}');
  assert.equal(Engine.taggedTex(note.equations[1], label => graph.resolveLabel(label, note.path)), '\\text{(1.1)}');
  assert.deepEqual(Engine.splitTarget('#^eq:c'), { file: '', block: 'eq:c' });
  assert.equal(graph.resolve('#^eq:c', 'rows.md'), eq);
});

test('multiple labeled rows get independent numbers and aligned is upgraded for row tags', () => {
  const note = Engine.parse('rows2.md', ['$$', '\\begin{aligned}[t]', 'a &= b \\label{one} \\\\', 'c &= d \\label{two}', '\\end{aligned}', '$$', '', '$$\\eqref{one}\\ \\eqref{two}$$'].join('\n'));
  const graph = Engine.graph([note]), eq = note.equations[0];
  assert.deepEqual(eq.rowNumbers, { one: '1', two: '2' });
  const tex = Engine.taggedTex(eq, label => graph.resolveLabel(label, note.path));
  assert.match(tex, /^\\begin\{align\*\}/);
  assert.ok(!tex.includes('[t]'));
  assert.match(tex, /a &= b \\tag\{1\}/);
  assert.match(tex, /c &= d \\tag\{2\}/);
  assert.equal(Engine.taggedTex(note.equations[1], label => graph.resolveLabel(label, note.path)), '\\text{(1)}\\ \\text{(2)}');
});

test('row labels follow their own row under manual tags and disabled automatic numbering', () => {
  const manual = Engine.parse('manual-row.md', '$$\\begin{align*}a &= b \\tag{A} \\\\ c &= d \\label{eq:c}\\end{align*}$$\n\n$$\\eqref{eq:c}$$');
  const manualGraph = Engine.graph([manual]);
  assert.equal(manual.equations[0].number, 'A');
  assert.equal(manual.equations[0].rowNumbers?.['eq:c'], '1');
  assert.match(Engine.taggedTex(manual.equations[0], label => manualGraph.resolveLabel(label, manual.path)), /\\tag\{A\}/);
  assert.equal(Engine.taggedTex(manual.equations[1], label => manualGraph.resolveLabel(label, manual.path)), '\\text{(1)}');
  const off = Engine.parse('off-row.md', '$$\n\\begin{align*}\na &= b \\\\\nc &= d \\label{eq:c}\n\\end{align*}\n$$', {}, { equationMode: 'none' });
  Engine.graph([off], { equationMode: 'none' });
  assert.equal(off.equations[0].number, '');
  assert.deepEqual(off.equations[0].rowNumbers, { 'eq:c': '' });
});

test('row references use the selected row number, not the first row', () => {
  const note = Engine.parse('row-ref.md', ['$$', '\\begin{align*}', 'a &= b \\label{first} \\\\', 'c &= d \\label{second}', '\\end{align*}', '$$', '', '[[#^second]]', '', '$$\\eqref{second}$$'].join('\n'));
  const graph = Engine.graph([note], {equationMode: 'all'}), eq = note.equations[0];
  assert.deepEqual(eq.rowNumbers, { first: '1', second: '2' });
  assert.equal(Engine.refText(eq, graph.settings, 'first'), 'eq:1');
  assert.equal(Engine.refText(eq, graph.settings, 'second'), 'eq:2');
  assert.equal(Engine.refText(eq, graph.settings), 'eq:1');
  const wiki = note.refs.find(ref => ref.syntax === 'wiki')!, latex = note.refs.find(ref => ref.syntax === 'latex')!;
  assert.equal(Engine.refText(wiki.target, graph.settings, wiki.block), 'eq:2');
  assert.equal(Engine.refText(latex.target, graph.settings, latex.block), 'eq:2');
  assert.equal(Engine.taggedTex(note.equations[1], label => graph.resolveLabel(label, note.path)), '\\text{(2)}\n\\tag{3}');
});

test('commented row separators and environment delimiters are ignored', () => {
  const note = Engine.parse('comment-rows.md', ['$$', '\\begin{align*}', 'x &= 1 \\label{a} % ignored \\\\', '\\label{b} \\\\', 'y &= 2', '\\end{align*}', '$$', '', '$$\\eqref{a}\\ \\eqref{b}$$'].join('\n'));
  const graph = Engine.graph([note]), eq = note.equations[0];
  assert.deepEqual(eq.rowGroups, [['a', 'b']]);
  assert.deepEqual(eq.rowNumbers, { a: '1', b: '1' });
  const tex = Engine.taggedTex(eq, label => graph.resolveLabel(label, note.path));
  assert.equal((tex.match(/\\tag/g) || []).length, 1);
  assert.ok(tex.includes('% ignored'));
  assert.equal(Engine.taggedTex(note.equations[1], label => graph.resolveLabel(label, note.path)), '\\text{(1)}\\ \\text{(1)}');
  const env = Engine.parse('comment-env.md', ['$$', '\\begin{align*}', 'a &= b \\label{one} \\\\', '% \\begin{aligned}', 'c &= d \\label{two}', '\\end{align*}', '$$'].join('\n'));
  assert.deepEqual(env.equations[0].rowGroups, [['one'], ['two']]);
});

test('commented tags and notag do not affect numbering', () => {
  const note = Engine.parse('comment-tag.md', '$$x=1 % \\tag{A} \\notag\n$$');
  Engine.graph([note], { equationMode: 'all' });
  assert.equal(note.equations[0].manual, null);
  assert.equal(note.equations[0].number, '1');
});

test('a row break before a comment is not mistaken for an escaped percent', () => {
  const note = Engine.parse('comment-percent.md', ['$$', '\\begin{align*}', 'a &= b \\\\% \\label{ignored}', 'c &= d \\label{kept}', '\\end{align*}', '$$', '', '$$\\eqref{kept}$$'].join('\n'));
  const graph = Engine.graph([note]), eq = note.equations[0];
  assert.deepEqual(eq.rowGroups, [['kept']]);
  assert.equal(note.blocks.has('ignored'), false);
  assert.equal(note.blocks.get('kept'), eq);
  assert.match(Engine.taggedTex(eq, label => graph.resolveLabel(label, note.path)), /c &= d \\tag\{1\}/);
});

test('a label colliding with a native block ID on another target is ambiguous', () => {
  const note = Engine.parse('collide.md', ['$$', 'x = 1 \\label{valid}', '$$', '', 'Ordinary text ^valid', '', '[[#^valid]]'].join('\n'));
  const graph = Engine.graph([note]);
  assert.equal(note.blocks.get('valid'), null);
  assert.equal(graph.resolve('#^valid', 'collide.md'), null);
  // A stale link from a note that is no longer in the graph must not throw.
  assert.equal(graph.resolve('#^valid', 'outside.md'), null);
  assert.equal(graph.resolveLabel('valid', 'outside.md'), null);
  assert.equal(note.refs[0].target, null);
  assert.ok(graph.warnings.some(w => w.includes('valid')));
});

test('same-target label aliases and cross-file duplicate labels stay valid', () => {
  const alias = Engine.parse('alias-same.md', '$$x=1 \\label{foo}$$ ^foo');
  const a = Engine.parse('a.md', '$$x=1 \\label{shared}$$');
  const b = Engine.parse('b.md', '$$y=2 \\label{shared}$$');
  Engine.graph([alias, a, b]);
  assert.equal(alias.blocks.get('foo'), alias.equations[0]);
  assert.deepEqual(alias.warnings, []);
  assert.equal(a.blocks.get('shared'), a.equations[0]);
  assert.equal(b.blocks.get('shared'), b.equations[0]);
  assert.deepEqual([...a.warnings, ...b.warnings], []);
});

test('a row tag resolves for labels on that row', () => {
  const same = Engine.parse('same-row-tag.md', ['$$', '\\begin{align*}', 'a &= b \\label{one} \\tag{A} \\\\', 'c &= d', '\\end{align*}', '$$', '', '$$\\eqref{one}$$'].join('\n'));
  const sameGraph = Engine.graph([same]);
  assert.equal(Engine.refText(same.equations[0], sameGraph.settings, 'one'), 'eq:A');
  assert.equal(Engine.taggedTex(same.equations[1], label => sameGraph.resolveLabel(label, same.path)), '\\text{(A)}');
});

test('reference suggestions keep a typed row label instead of the first label', () => {
  const rows = Engine.parse('math.md', ['$$', '\\begin{align*}', 'a &= b \\label{first} \\\\', 'c &= d \\label{second}', '\\end{align*}', '$$'].join('\n'));
  const plugin: any = new AcademicNotes();
  plugin.settings = { ...Engine.DEFAULTS };
  plugin.graph = Engine.graph([rows]);
  plugin.scheduleIndex = () => {};
  plugin.insertReference = async (editor: any, file: any, record: any, from: any, to: any, command?: 'eqref' | 'ref', label?: string) => editor.replaceRange(command ? plugin.makeLatexReference(record, file.path, command, label) : plugin.makeReference({...record, id:label || record.id}, file.path), from, to);
  const suggest: any = new ReferenceSuggest(plugin); suggest.close = () => {};
  let text = '$$\\eqref{second}$$';
  const offset = (pos: { line: number; ch: number }) => text.split('\n').slice(0, pos.line).reduce((n, line) => n + line.length + 1, 0) + pos.ch;
  const editor: any = { getLine: (line: number) => text.split('\n')[line], getRange: (from: any, to: any) => text.slice(offset(from), offset(to)),
    replaceRange: (value: string, from: any, to: any) => { text = text.slice(0, offset(from)) + value + text.slice(offset(to)); } };
  const ctx = suggest.onTrigger({ line: 0, ch: '$$\\eqref{second'.length }, editor, { path: 'math.md' } as any)!;
  assert.equal(ctx.query, 'second');
  suggest.context = { ...ctx, editor, file: { path: 'math.md' } };
  suggest.selectSuggestion({ type: 'record', record: rows.equations[0] });
  assert.equal(text, '$$\\eqref{second}$$');
});

test('row labels and clickable references resolve across files', () => {
  const a = Engine.parse('a.md', '$$\n\\begin{align*}\na &= b \\\\\nc &= d \\label{eq:c}\n\\end{align*}\n$$');
  const b = Engine.parse('b.md', '$$\\eqref{a#^eq:c}$$');
  const graph = Engine.graph([a, b]), tex = Engine.taggedTex(b.equations[0], label => graph.resolveLabel(label, b.path));
  assert.equal(tex, '\\text{(1)}');
  const linked = Engine.taggedTex(b.equations[0], label => graph.resolveLabel(label, b.path), true);
  const hex = linked.match(/an-eqref:([0-9a-f]+)/)![1];
  assert.equal(Engine.decodeLabel(hex), 'a#^eq:c');
  assert.equal(Engine.decodeLabel(Engine.encodeLabel('笔记#^eq-a')), '笔记#^eq-a');
  assert.equal(Engine.decodeLabel('zz'), '');
});

test('LaTeX reference insertion keeps same-file labels short and qualifies cross-file labels', () => {
  const plugin: any = new AcademicNotes(), target = Engine.parse('target.md', '$$x=1$$ ^eq-a').equations[0];
  assert.equal(plugin.makeLatexReference(target, 'target.md'), '\\eqref{eq-a}');
  assert.equal(plugin.makeLatexReference(target, 'other.md'), '\\eqref{target#^eq-a}');
  assert.equal(plugin.makeLatexReference(target, 'other.md', 'ref'), '\\ref{target#^eq-a}');
});

test('reference suggestions insert LaTeX inside display math and links in prose', () => {
  const source = ['$$', '\\eqref', '$$', '', '前面的 \\eqref', '', '```', '$$', '\\eqref', '```', '', '正文 \\eqref'].join('\n');
  const target = Engine.parse('target.md', '$$x=1$$ ^eq-a'), plugin: any = new AcademicNotes();
  plugin.settings = { ...Engine.DEFAULTS };
  plugin.graph = Engine.graph([target]);
  plugin.scheduleIndex = () => {};
  plugin.insertReference = async (editor: any, file: any, record: any, from: any, to: any, command?: 'eqref' | 'ref', label?: string) => editor.replaceRange(command ? plugin.makeLatexReference(record, file.path, command, label) : plugin.makeReference({...record, id:label || record.id}, file.path), from, to);
  const suggest: any = new ReferenceSuggest(plugin); suggest.close = () => {};
  let text = source;
  const offset = (pos: { line: number; ch: number }) => text.split('\n').slice(0, pos.line).reduce((n, line) => n + line.length + 1, 0) + pos.ch;
  const editor: any = { getLine: (line: number) => text.split('\n')[line], getRange: (from: any, to: any) => text.slice(offset(from), offset(to)),
    replaceRange: (value: string, from: any, to: any) => { text = text.slice(0, offset(from)) + value + text.slice(offset(to)); } };
  const trigger = (line: number, ch: number) => suggest.onTrigger({ line, ch }, editor, { path: 'math.md' } as any);
  const math = trigger(1, 6)!;
  assert.equal(suggest.math, true);
  suggest.context = { ...math, editor, file: { path: 'math.md' } };
  suggest.selectSuggestion({ type: 'record', record: target.equations[0] });
  assert.equal(text.split('\n')[1], '\\eqref{target#^eq-a}');
  const prose = trigger(4, '前面的 \\eqref'.length)!;
  assert.equal(suggest.math, false);
  suggest.context = { ...prose, editor, file: { path: 'math.md' } };
  suggest.selectSuggestion({ type: 'record', record: target.equations[0] });
  assert.equal(text.split('\n')[4], '前面的 [[target#^eq-a]]');
  assert.equal(trigger(8, 6)!.query, '');
  assert.equal(suggest.math, false);
  let closed = '$$\\eqref{foo}$$';
  const closedOffset = (pos: { line: number; ch: number }) => closed.split('\n').slice(0, pos.line).reduce((n, line) => n + line.length + 1, 0) + pos.ch;
  const closedEditor: any = { getLine: (line: number) => closed.split('\n')[line], getRange: (from: any, to: any) => closed.slice(closedOffset(from), closedOffset(to)),
    replaceRange: (value: string, from: any, to: any) => { closed = closed.slice(0, closedOffset(from)) + value + closed.slice(closedOffset(to)); } };
  const editInside = suggest.onTrigger({ line: 0, ch: '$$\\eqref{foo'.length }, closedEditor, { path: 'math.md' } as any)!;
  assert.equal(editInside.end.ch, '$$\\eqref{foo}'.length);
  suggest.context = { ...editInside, editor: closedEditor, file: { path: 'math.md' } };
  suggest.selectSuggestion({ type: 'record', record: target.equations[0] });
  assert.equal(closed, '$$\\eqref{target#^eq-a}$$');
  const noBrace = '$$\\text{see \\eqref}$$';
  const noBraceOffset = (pos: { line: number; ch: number }) => noBrace.split('\n').slice(0, pos.line).reduce((n, line) => n + line.length + 1, 0) + pos.ch;
  const noBraceEditor: any = { getLine: (line: number) => noBrace.split('\n')[line], getRange: (from: any, to: any) => noBrace.slice(noBraceOffset(from), noBraceOffset(to)), replaceRange: () => {} };
  const cursor = '$$\\text{see \\eqref'.length, unbraced = suggest.onTrigger({ line: 0, ch: cursor }, noBraceEditor, { path: 'math.md' } as any)!;
  assert.equal(unbraced.end.ch, cursor);
});

test('clickable equation references delegate to the indexed target', async () => {
  const plugin: any = new AcademicNotes(); let opened = '';
  plugin.openReferenceLabel = async (label: string, path: string, newLeaf: boolean) => { opened = [label, path, newLeaf].join('|'); };
  const host = { dataset: { anPath: 'note.md' } }, link: any = { dataset: { anEqref: 'eq-a' } };
  link.closest = (selector: string) => selector === '[data-an-eqref]' ? link : selector === '[data-an-path]' ? host : null;
  let prevented = false;
  plugin.followEquationReference({ target: link, preventDefault: () => { prevented = true; }, stopImmediatePropagation() {}, ctrlKey: false, metaKey: false });
  await Promise.resolve();
  assert.equal(opened, 'eq-a|note.md|false');
  assert.equal(prevented, true);
});


test('manual numbers, hidden prefixes and shared theorem counters', () => {
  const note = Engine.parse('a.md', '## A\n> [!thm|1] Manual\n\n> [!def] Auto\n\n> [!proof] Proof\n\n> [!thm|*] Hidden\n\n## B\n> [!lem] Lemma');
  Engine.graph([note], { sharedCounter: true, sectionPrefix: false });
  assert.deepEqual(note.theorems.map(r => r.number), ['1', '2', '', '', '1']);
});

test('subfigure IDs bind to their own nested declarations', () => {
  const note = Engine.parse('figures.md', readFileSync('examples/figures.md', 'utf8'));
  Engine.graph([note]);
  assert.equal(note.blocks.get('fig-initial')?.number, '1.1(a)');
  assert.equal(note.blocks.get('fig-final')?.number, '1.1(b)');
  assert.equal(note.blocks.get('fig-states')?.kind, 'figure');
});

test('inline block IDs on nested callouts bind to the environment that owns the line', () => {
  const source = [
    '> [!theorem] Outer',
    '> See [[#^thm-a]], [[#^pf-a]], [[#^lem-a]]. ^thm-a',
    '>',
    '> > [!proof]',
    '> > Proof body. ^pf-a',
    '> >',
    '> > > [!lemma] Nested',
    '> > > Lemma body. ^lem-a'
  ].join('\n');
  const note = Engine.parse('nested.md', source); const graph = Engine.graph([note]);
  assert.equal(note.blocks.get('thm-a')?.key, 'thm');
  assert.equal(note.blocks.get('pf-a')?.key, 'proof');
  assert.equal(note.blocks.get('lem-a')?.key, 'lem');
  assert.deepEqual(note.refs.map(r => r.target?.key), ['thm', 'proof', 'lem']);
  assert.equal(Engine.refText(note.blocks.get('thm-a'), {}, 'thm-a'), 'thm 1');
  assert.equal(Engine.refText(note.blocks.get('lem-a'), {}, 'lem-a'), 'lem 1');
  assert.equal(graph.resolve('#^lem-a', 'nested.md')?.line, 6);
  // A label on a middle line still belongs to the environment whose body owns it.
  const middle = Engine.parse('middle.md', '> [!lemma] L\n> First paragraph. ^mid\n>\n> Second paragraph.');
  Engine.graph([middle]);
  assert.equal(middle.blocks.get('mid')?.key, 'lem');
  // Sibling nested environments keep their own labels.
  const siblings = Engine.parse('siblings.md', '> [!proof]\n> P\n>\n> > [!lemma] A\n> > a ^a\n>\n> > [!lemma] B\n> > b ^b');
  Engine.graph([siblings]);
  assert.equal(siblings.blocks.get('a')?.line, 3);
  assert.equal(siblings.blocks.get('b')?.line, 6);
  // Arbitrary nesting depth follows the same rule.
  const deep = Engine.parse('deep.md', '> [!thm] T\n> a ^t\n>\n> > [!proof]\n> > b ^p\n> >\n> > > [!lemma] L1\n> > > c ^l1\n> > >\n> > > > [!lemma] L2\n> > > > d ^l2');
  Engine.graph([deep]);
  assert.deepEqual(['t', 'p', 'l1', 'l2'].map(id => deep.blocks.get(id)?.line), [0, 3, 6, 9]);
  // Title-line labels are unchanged, and non-nested inline labels still work.
  const titles = Engine.parse('titles.md', '> [!thm] T ^t\n> T\n>\n> > [!lem] L ^l\n> > L');
  Engine.graph([titles]);
  assert.equal(titles.blocks.get('t')?.line, 0);
  assert.equal(titles.blocks.get('l')?.line, 3);
  const plain = Engine.parse('plain.md', '> [!lemma] Lemma\n> Body ^plain-inline');
  Engine.graph([plain]);
  assert.equal(plain.blocks.get('plain-inline')?.key, 'lem');
  // A standalone ID inside plain nested quote content still belongs to the
  // enclosing environment.
  const quoted = Engine.parse('quoted.md', '> [!thm] T\n> T\n>\n> > aside\n> > ^quoted-id');
  Engine.graph([quoted]);
  assert.equal(quoted.blocks.get('quoted-id')?.key, 'thm');
  // Manual and shared counters keep the outer and inner numbers correct.
  const manual = Engine.parse('manual.md', '> [!theorem|2.1] T\n> T ^tm\n>\n> > [!lemma|2.2] L\n> > L ^lm');
  Engine.graph([manual]);
  assert.equal(Engine.refText(manual.blocks.get('tm'), {}, 'tm'), 'thm 2.1');
  assert.equal(Engine.refText(manual.blocks.get('lm'), {}, 'lm'), 'lem 2.2');
  const shared = Engine.parse('shared.md', '> [!theorem] T\n> T ^ts\n>\n> > [!lemma] L\n> > L ^ls');
  Engine.graph([shared], { sharedCounter: true });
  assert.equal(Engine.refText(shared.blocks.get('ts'), {}, 'ts'), 'thm 1');
  assert.equal(Engine.refText(shared.blocks.get('ls'), {}, 'ls'), 'lem 2');
});

test('command-style standalone labels resolve for outer and inner nested environments', () => {
  let source = '> [!theorem] T\n> T\n>\n> > [!proof]\n> > P\n> >\n> > > [!lemma] L\n> > > L';
  let note = Engine.parse('cmd.md', source);
  const lemma = labelInsertion(source, note.records.find(r => r.key === 'lem')!);
  source = source.slice(0, lemma.at) + lemma.text + source.slice(lemma.at);
  note = Engine.parse('cmd.md', source);
  const theorem = labelInsertion(source, note.records.find(r => r.key === 'thm')!);
  source = source.slice(0, theorem.at) + theorem.text + source.slice(theorem.at);
  note = Engine.parse('cmd.md', source); Engine.graph([note]);
  assert.equal(note.blocks.get(lemma.id)?.key, 'lem');
  assert.equal(note.blocks.get(theorem.id)?.key, 'thm');
  assert.equal(Engine.refText(note.blocks.get(lemma.id), {}, lemma.id), 'lem 1');
  assert.equal(Engine.refText(note.blocks.get(theorem.id), {}, theorem.id), 'thm 1');
  // Media nesting follows the same command flow: label the subfigure, then the figure.
  let figures = '> [!figure] F\n> ![[a.png]]\n>\n> > [!subfigure] S1\n> > ![[b.png]]';
  let figureNote = Engine.parse('fig-cmd.md', figures);
  const sub = labelInsertion(figures, figureNote.records.find(r => r.key === 'subfigure')!);
  figures = figures.slice(0, sub.at) + sub.text + figures.slice(sub.at);
  figureNote = Engine.parse('fig-cmd.md', figures);
  const group = labelInsertion(figures, figureNote.records.find(r => r.key === 'figure')!);
  figures = figures.slice(0, group.at) + group.text + figures.slice(group.at);
  figureNote = Engine.parse('fig-cmd.md', figures); Engine.graph([figureNote]);
  assert.equal(figureNote.blocks.get(sub.id)?.key, 'subfigure');
  assert.equal(figureNote.blocks.get(group.id)?.key, 'figure');
  // A label inserted before later quoted content must not close the enclosing callout.
  const outer = '> [!theorem] T\n> t\n> > [!lemma] L\n> > l\n> tail';
  const outerNote = Engine.parse('outer.md', outer);
  const inner = labelInsertion(outer, outerNote.records.find(r => r.key === 'lem')!);
  const outerText = outer.slice(0, inner.at) + inner.text + outer.slice(inner.at);
  const repaired = Engine.parse('outer.md', outerText); Engine.graph([repaired]);
  assert.equal(repaired.blocks.get(inner.id)?.key, 'lem');
  assert.equal(repaired.callouts.find(r => r.key === 'thm')?.endLine, outerText.split('\n').length - 1);
  // The same applies to an equation label inside a callout.
  const equationSource = '> [!theorem] T\n> $$\n> x\n> $$\n> tail';
  const equationNote = Engine.parse('eq-outer.md', equationSource);
  const equation = labelInsertion(equationSource, equationNote.records.find(r => r.key === 'equation')!);
  const equationText = equationSource.slice(0, equation.at) + equation.text + equationSource.slice(equation.at);
  const equationRepaired = Engine.parse('eq-outer.md', equationText); Engine.graph([equationRepaired]);
  assert.equal(equationRepaired.blocks.get(equation.id)?.key, 'equation');
  assert.equal(equationRepaired.callouts.find(r => r.key === 'thm')?.endLine, equationText.split('\n').length - 1);
  // Every insertion order keeps the bindings and the enclosing callout.
  for (const order of [['thm', 'proof', 'lem'], ['thm', 'lem', 'proof'], ['proof', 'thm', 'lem'], ['proof', 'lem', 'thm'], ['lem', 'thm', 'proof'], ['lem', 'proof', 'thm']] as const) {
    let text = '> [!theorem] T\n> t\n> > [!proof] P\n> > p\n> > > [!lemma] L\n> > > l\n> tail';
    const labels: [string, string][] = [];
    for (const kind of order) {
      const insertion = labelInsertion(text, Engine.parse('order.md', text).records.find(r => r.key === kind)!);
      text = text.slice(0, insertion.at) + insertion.text + text.slice(insertion.at);
      labels.push([kind, insertion.id]);
    }
    const after = Engine.parse('order.md', text); Engine.graph([after]);
    for (const [kind, id] of labels) assert.equal(after.blocks.get(id)?.key, kind);
    const tail = text.split('\n').findIndex(line => line.includes('tail'));
    assert.equal(after.callouts.find(r => r.key === 'thm')?.endLine, tail);
  }
});

test('a block ID on the callout title line binds without becoming the title', () => {
  const note = Engine.parse('title-id.md', '> [!thm] ^thm-title\n> Some Content\n> > [!proof] ^proof-title\n> > Some Content');
  Engine.graph([note]);
  assert.equal(note.blocks.get('thm-title')?.key, 'thm');
  assert.equal(note.blocks.get('proof-title')?.key, 'proof');
  assert.equal(note.callouts.find(r => r.key === 'thm')?.title, '');
  assert.equal(note.callouts.find(r => r.key === 'proof')?.title, '');
  assert.equal(Engine.refText(note.blocks.get('thm-title'), {}, 'thm-title'), 'thm 1');
  assert.equal(Engine.refText(note.blocks.get('proof-title'), {}, 'proof-title'), 'pf (unnumbered)');
  // Text before the ID remains the title.
  const titled = Engine.parse('titled.md', '> [!thm] Real title ^thm-id\n> body');
  Engine.graph([titled]);
  assert.equal(titled.callouts[0].title, 'Real title');
  assert.equal(Engine.refText(titled.blocks.get('thm-id'), {}, 'thm-id'), 'thm 1');
  // A subfigure whose only title text is its ID stays captionless until referenced.
  const sub = Engine.parse('sub.md', '> [!figure] Group\n> > [!subfigure] ^sub-id\n> > ![[b.png]]');
  Engine.graph([sub]);
  assert.equal(sub.callouts.find(r => r.key === 'subfigure')?.title, '');
  assert.equal(sub.media.find(r => r.key === 'subfigure')?.number, '');
});

test('nested block labels cover resumed outer bodies, media, custom and borderline sources', () => {
  // The outer body can resume after a nested child and keep its own label.
  const resumed = Engine.parse('resumed.md', ['> [!theorem] T', '> before', '> > [!lemma] L', '> > l ^inner',
    '> between ^between', '> > [!lemma] L2', '> > l2 ^inner2', '> tail ^tail'].join('\n'));
  Engine.graph([resumed]);
  assert.deepEqual(['inner', 'between', 'inner2', 'tail'].map(id => resumed.blocks.get(id)?.key), ['lem', 'thm', 'lem', 'thm']);
  // Media callouts nested in a theorem keep their own labels.
  const media = Engine.parse('media.md', ['> [!theorem] T', '> t', '> > [!figure]', '> > ![[a.png]] ^fig',
    '> > [!table]', '> > | a | ^tab'].join('\n'));
  Engine.graph([media]);
  assert.equal(media.blocks.get('fig')?.kind, 'figure');
  assert.equal(media.blocks.get('tab')?.kind, 'table');
  // Custom environments use the same depth rule.
  const custom = { customEnvironments: JSON.stringify({ observation: { name: 'Observation', abbr: 'obs', style: 'thm', numbered: true } }) };
  const customNote = Engine.parse('custom.md', ['> [!theorem] T', '> > [!observation] O', '> > o ^obs'].join('\n'), {}, custom);
  Engine.graph([customNote], custom);
  assert.equal(customNote.blocks.get('obs')?.key, 'observation');
  // An unrecognised callout does not own the line; the enclosing environment does.
  const unknown = Engine.parse('unknown.md', ['> [!theorem] T', '> > [!note] N', '> > n ^note'].join('\n'));
  Engine.graph([unknown]);
  assert.equal(unknown.blocks.get('note')?.key, 'thm');
  // A skipped nesting level still follows the line's quote depth.
  const skipped = Engine.parse('skipped.md', ['> [!thm] T', '> > [!proof] P', '> > > plain ^plain', '> > > > [!lemma] L', '> > > > l ^l'].join('\n'));
  Engine.graph([skipped]);
  assert.equal(skipped.blocks.get('plain')?.key, 'proof');
  assert.equal(skipped.blocks.get('l')?.key, 'lem');
  // CRLF sources and a final block without a trailing newline parse identically.
  const crlf = Engine.parse('crlf.md', ['> [!theorem] T', '> > [!lemma] L', '> > l ^l'].join('\r\n'));
  Engine.graph([crlf]);
  assert.equal(crlf.blocks.get('l')?.key, 'lem');
});

test('environment templates preserve unique IDs and figure options preserve numbering', () => {
  setLanguage('en');
  let source = '> [!thm] Existing\n\n^thm-1\n\n^fig-1\n\n^fig-2-sub-1';
  for (const count of [2, 3, 4, 6, 12]) {
    const result = environmentTemplate('subfigures', source, count, 'auto', 180);
    assert.equal(result.text.slice(result.selection.start, result.selection.end), 'Enter a title');
    const note = Engine.parse('figures.md', '## Images\n\n' + result.text); Engine.graph([note]);
    const group = note.media.find(r => r.kind === 'figure')!;
    assert.equal(group.number, '1.1'); assert.equal(group.manual, null);
    assert.deepEqual(group.layout, { columns: 'auto', height: 180 });
    const children = note.media.filter(r => r.kind === 'subfigure');
    assert.equal(children.length, count);
    children.forEach((child, i) => { assert.equal(child.parent, group); assert.equal(child.number, '1.1(' + String.fromCharCode(97 + i) + ')'); assert.ok(child.id); });
    source += '\n\n' + result.text;
  }
  const ids = [...source.matchAll(/\^([A-Za-z0-9-]+)/g)].map(m => m[1]);
  assert.equal(ids.length, new Set(ids).size);
  for (const kind of ['thm', 'def', 'proof', 'remark', 'figure', 'table'] as const) {
    const result = environmentTemplate(kind, source);
    const note = Engine.parse('a.md', result.text);
    assert.equal(note.callouts.length, 1); assert.ok(note.callouts[0].id);
  }
  assert.deepEqual(figureMetadata('7 cols=4 height=180px'), { numbering: '7', layout: { columns: 4, height: 180 } });
  assert.equal(figureMetadata('* cols=2').numbering, '*');
  assert.equal(figureMetadata('').numbering, '');
  assert.deepEqual(figureMetadata('cols=99 height=url(x)'), { numbering: 'auto', layout: { columns: 'auto' } });
  assert.throws(() => environmentTemplate('subfigures', '', 0));
});

test('ambiguous duplicate block IDs do not resolve', () => {
  const note = Engine.parse('a.md', '> [!thm] A\n\n^duplicate\n\n> [!thm] B\n\n^duplicate\n\n[[#^duplicate]]');
  const graph = Engine.graph([note]);
  assert.equal(graph.resolve('#^duplicate', 'a.md'), null);
  assert.ok(graph.warnings.some(w => w.includes('duplicate')));
});

test('untitled unreferenced subfigures have no caption number and do not consume letters', () => {
  const source = '> [!figure] Group\n> > [!subfig]\n> > ![[one.png]]\n>\n> ^blank\n>\n> > [!subfigure] Named\n> > ![[two.png]]\n>\n> ^named\n>\n> > [!subfigure|Z]\n> > ![[three.png]]\n>\n> ^manual\n>\n> > [!subfigure|*]\n> > ![[four.png]]\n>\n> ^hidden\n\n^group';
  const note = Engine.parse('figures.md', source);
  let graph = Engine.graph([note]);
  const children = note.media.filter(r => r.kind === 'subfigure');
  assert.deepEqual(children.map(r => r.number), ['', '1(a)', 'Z', '']);
  assert.equal(graph.resolve('#^blank', 'figures.md'), children[0], 'Block anchors remain available');
  const referring = Engine.parse('other.md', '[[figures#^blank]]\n[[figures#^hidden]]');
  graph = Engine.graph([note, referring]);
  assert.deepEqual(children.map(r => r.number), ['1(a)', '1(b)', 'Z', '']);
  assert.equal(Engine.refText(graph.resolve('figures#^blank', 'other.md'), graph.settings), 'fig 1(a)');
  Engine.graph([note]);
  assert.deepEqual(children.map(r => r.number), ['', '1(a)', 'Z', ''], 'Removing a reference resets hidden captions and counters');
});

test('PDF annotations supply exact page positions and become nested outlines', async () => {
  const doc = await PDFDocument.create(); const pages = [doc.addPage(), doc.addPage()];
  const entries = [{ id: 'h1', title: 'Chapter', level: 1 }, { id: 'h2', title: 'Section', level: 2 }];
  pages.forEach((page, i) => {
    const annotation = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 700, 12, 702],
      A: { S: 'URI', URI: PDFString.of(PROBE + entries[i].id) } });
    page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(annotation)]));
  });
  const bytes = await doc.save(); const measurement = await measurePdf(bytes);
  assert.equal(measurement.positions.h2.page, 1);
  const result = await finishPdf(bytes, { prepared: true, title: 'Book', entries }, measurement.positions);
  const final = await PDFDocument.load(result.bytes);
  assert.ok(final.catalog.get(PDFName.of('Outlines')));
  assert.equal(final.getPages()[0].node.Annots()?.size(), 0);
  assert.equal(result.stats.pages, 2);
});


test('appearance settings persist changes independently and reset the selected environment', async () => {
  let saves = 0;
  const plugin: any = { settings: { ...PluginDefaults }, saveSettings: async () => { saves++; } };
  const tab = new AcademicSettings({} as any, plugin);
  (tab as any).refreshSettings = () => {};
  await tab.changeAppearance('light', '#123456');
  tab.appearanceType = 'def'; await tab.changeAppearance('motif', 'folio');
  Setting.controls = []; tab.renderAppearance(new MockElement() as any);
  const selector = Setting.controls.find(c => c.options?.laurel);
  await selector.change('none');
  assert.equal(paletteOverrides(plugin.settings).forest.def.motif, 'none');
  await Setting.controls.find(c => c.buttonEl.dataset.anControl === 'reset').click();
  assert.deepEqual(paletteOverrides(plugin.settings).forest, { thm: { light: '#123456' } });
  assert.equal(saves, 4);
  tab.appearanceType = 'proof'; Setting.controls = []; tab.renderAppearance(new MockElement() as any);
  assert.ok(!Setting.controls.some(c => c.options?.laurel));
});


test('algorithm callouts and fences normalize to the same grammar and independent numbering', () => {
  const body = '\\INPUT $a,b\\in\\mathbb{N}$\n\\WHILE{$b\\ne 0$}\n  \\STATE $(a,b)\\gets(b,a\\bmod b)$\n\\ENDWHILE\n\\RETURN $a$';
  const full = '\\begin{algorithm}\n\\caption{Euclid}\n\\begin{algorithmic}\n' + body + '\n\\end{algorithmic}\n\\end{algorithm}';
  assert.deepEqual(parseAlgorithm(body, 'Euclid'), parseAlgorithm(full));
  assert.equal(parseAlgorithm(body, '\\textbf{Euclid} $x$').title, 'Euclid x');
  const callout = '> [!algorithm] Euclid\n' + body.split('\n').map(line => '> ' + line).join('\n');
  const source = '## Algorithms\n\n> [!thm] Independent\n> Body\n\n^thm-first\n\n' + callout + '\n\n^alg-first\n\n```algorithm\n' + full + '\n```\n\n^alg-second\n\n> [!figure] Picture\n> ![[a.png]]\n\n^fig-first';
  const note = Engine.parse('algorithms.md', source), refs = Engine.parse('refs.md','[[algorithms#^alg-second]]');
  const graph = Engine.graph([note,refs]);
  assert.equal(note.blocks.get('alg-first')?.number,'1.1'); assert.equal(note.blocks.get('alg-second')?.number,'1.2');
  assert.equal(note.theorems[0].number,'1.1'); assert.equal(note.blocks.get('fig-first')?.number,'1.1');
  assert.equal(Engine.refText(graph.resolve('algorithms#^alg-second','refs.md'),graph.settings),'alg 1.2');
  Engine.graph([note, refs], {}, undefined, new Map([['algorithms.md',{chapter:2,mode:'chapter'}]]));
  assert.equal(note.blocks.get('alg-second')?.number,'2.2');
  const plugin = new AcademicNotes(); plugin.settings = { ...PluginDefaults };
  assert.ok(plugin.exportSource(refs,graph).includes('alg 2.2'));
  assert.equal(Engine.parse('bad.md','> [!algorithm] Broken\n> \\WHILE{$a$}\n\n^broken').records[0].suppress,true);
});
test('algorithm source adapters preserve nesting, math and IDs while ignoring code examples and comments', () => {
  const body = '\\STATE $x\\gets 1$';
  const callout = '> > [!algorithm|lines=true]+ Nested $x$\n> > '+body+'\n> >\n> > ^inside\n>\n> Following text';
  const blocks=algorithmBlocks(callout); assert.equal(blocks.length,1); assert.equal(blocks[0].source,body+'\n');
  const note=Engine.parse('nested.md',callout); const rec=note.blocks.get('inside'); assert.equal(rec?.title,'Nested x'); assert.equal(rec?.algorithm?.lineNumbers,true);
  assert.equal(note.equations.length,0);
  for(const wrapper of ['````markdown\n'+callout+'\n````','%%\n'+callout+'\n%%','<!--\n'+callout+'\n-->','---\nexample: text\n'+callout+'\n---','    ```algorithm\n    '+body+'\n    ```']) assert.equal(algorithmBlocks(wrapper).length,0);
  const fence='~~~algorithm\n'+body+'\n~~~\n\n^alg-tilde'; assert.equal(Engine.parse('fence.md',fence).blocks.get('alg-tilde')?.kind,'algorithm');
  const suppressed=Engine.parse('manual.md','> [!algorithm|* lines=false] No number\n> '+body); Engine.graph([suppressed]); assert.equal(suppressed.media[0].number,'');
  assert.equal(suppressed.media[0].algorithm?.lineNumbers,false);
  const numbered=Engine.parse('manual.md','> [!algorithm|A] Custom\n> '+body); Engine.graph([numbered]); assert.equal(numbered.media[0].number,'A');
  assert.equal(parseAlgorithm('\\begin{algorithmic}[1]\n'+body+'\n\\end{algorithmic}').lineNumbers,true);
  assert.throws(()=>parseAlgorithm(body.repeat(3000))); assert.throws(()=>parseAlgorithm('\\IF{$a$}\n'.repeat(90)+body+'\n\\ENDIF'.repeat(90)));
  assert.throws(()=>parseAlgorithm('\\begin{algorithmic}'+body+'\\end{algorithmic}'.repeat(2)));
  for(const kind of ['algorithm','algorithm-fence'] as const) { const template=environmentTemplate(kind,'^alg-1'); assert.match(template.text,/\^alg-2/); assert.equal(algorithmBlocks(template.text).length,1); assert.doesNotThrow(()=>parseAlgorithm(algorithmBlocks(template.text)[0].source)); }
  const state=EditorState.create({doc:'> [!algorithm] Example\n> '+body+'\n\nPlain prose'}); assert.deepEqual(proseLines(state).map(l=>state.doc.lineAt(l.from).text),['Plain prose']);
});


test('custom environments number independently and resolve multilingual cross-file references', () => {
  const settings = { ...Engine.DEFAULTS, customEnvironments: JSON.stringify({ observation: { name: 'Observation', abbr: 'obs', style: 'lem', numbered: true, light: '#4488aa', dark: '#aaddff' }, noteplain: { name: 'Note', abbr: 'N', style: 'remark', numbered: false } }), referenceOverrides: JSON.stringify({ thm: { name: 'Satz', abbr: 'S.' }, algorithm: { name: '算法', abbr: '算法' }, observation: { format: '{name} {number} ({title})' } }) };
  const source = '## A\n> [!thm] One\n> Body\n\n^one\n\n> [!observation] Compactness\n> Content\n\n^obs-one\n\n> [!observation|7] Manual\n> Text\n\n> [!observation|*] No number\n> Text\n\n> [!noteplain] Plain\n> Text\n\n## B\n> [!observation] Second section\n> Text';
  const note = Engine.parse('one.md', source, {}, settings), other = Engine.parse('two.md', '[[one#^obs-one]]');
  const graph = Engine.graph([note, other], settings);
  assert.deepEqual(note.theorems.map(r => r.number), ['1.1','1.1','7','','','2.1']);
  assert.equal(Engine.refText(note.theorems[0], graph.settings), 'S. 1.1');
  assert.equal(Engine.refText(graph.resolve('one#^obs-one','two.md'), graph.settings), 'Observation 1.1 (Compactness)');
  assert.equal(Engine.labelName('thm', settings), 'Satz');
  assert.equal(note.theorems[1].environment?.style, 'lem');
  Engine.graph([note,other],{...settings,sharedCounter:true}); assert.equal(note.theorems[1].number,'1.2');
  Engine.graph([note,other],settings,undefined,new Map([['one.md',{chapter:3,mode:'chapter'}]])); assert.equal(note.theorems[1].number,'3.1');
  const alg = Engine.parse('alg.md','> [!algorithm] Euclid\n> \\RETURN $a$'); Engine.graph([alg],settings); assert.equal(Engine.refText(alg.media[0], settings),'算法 1');
  assert.equal(Engine.parse('disabled.md',source).theorems.length,1);
  assert.match(environmentTemplate('observation','^observation-1').text,/\[!observation\]/);
});

test('environment settings reject reserved IDs, invalid colors and executable-style payloads', () => {
  const raw = JSON.stringify({ thm: {name:'Override'}, algorithm: {name:'Override'}, constructor: {name:'Bad'}, 'bad id': {name:'Bad'}, good: {name:'Good', style:'url(script)', light:'red;display:none', dark:'#abcdef'} });
  const defs = Engine.environments({customEnvironments:raw});
  assert.deepEqual(Object.keys(defs),['good']); assert.equal(defs.good.style,'thm'); assert.equal(defs.good.light,undefined); assert.equal(defs.good.dark,'#abcdef');
  assert.equal(Engine.canon('constructor'),null); assert.equal(Engine.mediaCanon('constructor'),null);
  assert.deepEqual(Engine.environments({customEnvironments:'broken JSON'}),{});
  assert.equal(Engine.validCustomKey('definition'),false); assert.equal(Engine.validCustomKey('observation'),true);
  const overrides=Engine.referenceOverrides({referenceOverrides:JSON.stringify({thm:{abbr:'S.', format:'{abbr} {number}'},unknown:{name:'Unexpected'}})});
  assert.deepEqual(Object.keys(overrides),['thm']);
});


test('palette migration preserves the selected colors while other presets remain independent', () => {
  const settings = { ...PluginDefaults, lightPalette:'mint', customAppearance:JSON.stringify({thm:{light:'#123456',dark:'#fedcba',motif:'folio'}}), customEnvironments:JSON.stringify({observation:{name:'Observation',abbr:'obs',style:'thm',numbered:true,light:'#447788',dark:'#aabbcc'}}) };
  assert.equal(migratePaletteSettings(settings),true);
  assert.equal(settings.customAppearance,'{}'); assert.equal(Engine.environments(settings).observation.light,undefined);
  assert.equal(paletteValues(settings,'light')['--an-color-thm'],'#123456');
  assert.equal(paletteValues(settings,'light')['--an-color-observation'],'#447788');
  assert.equal(paletteValues(settings,'dark')['--an-color-observation'],'#aabbcc');
  settings.lightPalette='forest'; assert.equal(paletteValues(settings,'light')['--an-color-thm'],undefined);
  settings.lightPalette='mint'; assert.equal(migratePaletteSettings(settings),false);
  settings.paletteAppearance=JSON.stringify({...paletteOverrides(settings),sakura:{thm:{light:'#ab1234'}}});
  settings.lightPalette='sakura';assert.equal(paletteValues(settings,'light')['--an-color-thm'],'#ab1234');
  const all=paletteOverrides(settings);delete all.sakura;settings.paletteAppearance=JSON.stringify(all);
  assert.equal(paletteValues(settings,'light')['--an-color-thm'],undefined);settings.lightPalette='mint';assert.equal(paletteValues(settings,'light')['--an-color-thm'],'#123456');
  assert.equal(defaultRoleColor(settings,'sakura','algorithm'),PRESETS.sakura.colors.def);
});
test('custom palettes validate modes and base presets, with independent custom-environment accents', () => {
  const settings={...PluginDefaults,customPalettes:JSON.stringify({'custom-study':{name:'Study',mode:'light',base:'forest'},'custom-wrong':{name:'Wrong',mode:'dark',base:'forest'}}),customEnvironments:JSON.stringify({observation:{name:'Observation',abbr:'obs',style:'lem',numbered:true}})};
  assert.deepEqual(Object.keys(customPalettes(settings.customPalettes)),['custom-study']);
  settings.paletteAppearance=JSON.stringify({'custom-study':{observation:{light:'#447788',motif:'laurel'}},forest:{observation:{light:'#cc7733'}},unknown:{thm:{light:'#111111'}}});
  settings.lightPalette='custom-study';assert.equal(paletteValues(settings,'light')['--an-color-observation'],'#447788');
  assert.equal(defaultRoleColor(settings,'custom-study','observation'),PRESETS.forest.colors.lem);
  settings.lightPalette='forest';assert.equal(paletteValues(settings,'light')['--an-color-observation'],'#cc7733');
  assert.ok(!Object.hasOwn(paletteOverrides(settings),'unknown'));
  settings.customPalettes='invalid';migratePaletteSettings(settings);assert.equal(settings.lightPalette,'forest');
});


test('display equations continue prose until an empty source line, including callouts and IDs', () => {
  const source=['Before','$$','x+y','$$','Continued','','New paragraph','','> [!proof]','> Start','> $$','> x+y','> $$','> Continued','>','> New paragraph','> $$x$$','> ^eq-a','> Continued again'].join('\n');
  const state=EditorState.create({doc:source}),note=Engine.parse('prose.md',source);
  assert.deepEqual(proseLines(state).map(line=>[state.doc.lineAt(line.from).text,line.start]),[['Before',true],['Continued',false],['New paragraph',true],['> Start',true],['> Continued',false],['> New paragraph',true],['> Continued again',false]]);
  assert.deepEqual([...mathContinuationLines(note)],[4,13,18]);
  const separated=Engine.parse('blank.md','$$x$$\n\nNew paragraph');assert.equal(mathContinuationLines(separated).size,0);
});


test('curated palettes retain a family, Colorful is distinct, and theme palettes follow the host accent', () => {
  const hue=(hex:string)=>{const [r,g,b]=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255),max=Math.max(r,g,b),min=Math.min(r,g,b),d=max-min;return d?(((max===r?(g-b)/d:max===g?(b-r)/d+2:(r-g)/d+4)*60)+360)%360:0;};
  for(const [key,preset] of Object.entries(PRESETS)) {
    const settings={...PluginDefaults,...(preset.mode==='light'?{lightPalette:key}:{darkPalette:key})};
    const values=paletteValues(settings,preset.mode as 'light'|'dark'),base=hue(preset.colors.def);
    for(const [role,color] of Object.entries(preset.colors)) {
      assert.equal(values['--phb-'+role],color);
      const difference=Math.abs(hue(color)-base);if(!key.startsWith('colorful')) assert.ok(Math.min(difference,360-difference)<130,key+'/'+role+' must stay within neighbouring hues');
    }
  }
  assert.match(paletteValues({...PluginDefaults,lightPalette:'theme'},'light')['--phb-lem'],/var\(--text-accent/);
  assert.notEqual(PRESETS.forest.colors.lem,PRESETS.colorful.colors.lem);
  assert.notEqual(PRESETS.forest.colors.thm,PRESETS.forest.colors.def);
});

test('one reference-format resolver preserves existing defaults and per-environment priority', () => {
  const settings={...Engine.DEFAULTS,algorithmFormat:'Algorithm ({number})',figureFormat:'Figure {number}',referenceOverrides:JSON.stringify({algorithm:{format:'算法 {number}'}})};
  assert.equal(Engine.referenceFormat('algorithm',settings),'算法 {number}');
  assert.equal(Engine.referenceFormat('figure',settings),'Figure {number}');
  assert.equal(Engine.referenceFormat('subfigure',settings),'Figure {number}');
  assert.equal(Engine.referenceFormat('lem',settings),settings.theoremFormat);
  assert.equal(Engine.referenceFormat('algorithm',{...settings,referenceOverrides:'{}'}),'Algorithm ({number})');
});


test('exclusive legacy reference defaults migrate to individual editors without losing overrides', () => {
  const settings={...Engine.DEFAULTS,figureFormat:'图 {number}',algorithmFormat:'算法 ({number})',referenceOverrides:JSON.stringify({figure:{abbr:'图'},subfigure:{format:'子图 {number}'}})};
  assert.equal(Engine.migrateReferenceFormats(settings),true);
  assert.equal(settings.figureFormat,Engine.DEFAULTS.figureFormat);
  assert.equal(settings.algorithmFormat,Engine.DEFAULTS.algorithmFormat);
  assert.equal(Engine.referenceFormat('figure',settings),'图 {number}');
  assert.equal(Engine.referenceFormat('subfigure',settings),'子图 {number}');
  assert.equal(Engine.referenceFormat('algorithm',settings),'算法 ({number})');
  assert.equal(Engine.referenceOverrides(settings).figure.abbr,'图');
  assert.equal(Engine.migrateReferenceFormats(settings),false);
  const overrides=Engine.referenceOverrides(settings);delete overrides.figure;settings.referenceOverrides=JSON.stringify(overrides);
  assert.equal(Engine.referenceFormat('figure',settings),Engine.DEFAULTS.figureFormat);
  assert.equal(Engine.referenceFormat('subfigure',settings),'子图 {number}');
});

test('Obsidian 1.13 and 1.14 must reach the grouped settings display path', () => {
  const tab=new AcademicSettings({} as any,{settings:{...PluginDefaults}} as any);
  assert.deepEqual(tab.getSettingDefinitions(),[],'Public host hook must not leak internal flat setting rows');
  assert.ok(tab.buildSettingRows().some(row=>row.group==='numbering'));
});

test('every curated preset heading keeps readable default text contrast', () => {
  for(const preset of Object.values(PRESETS)) for(const color of Object.values(preset.colors)) {
    const rgb=[1,3,5].map(i=>parseInt(color.slice(i,i+2),16)/255).map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4);
    const luminance=rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;
    const contrast=preset.mode==='light'?1.05/(luminance+.05):(luminance+.05)/.05;
    assert.ok(contrast>=4.5,preset.name+' heading must be readable');
  }
});

test('native hover positions point at the nested environment and restore cleanly', () => {
  const source = ['> [!thm] Outer ^thm-outer', '> outer', '>', '> > [!lemma] Inner', '> > inner', '> > ^lem-inner', '>', '> > [!proof] Proof', '> >', '> > $$', '> > x=1 \\label{eq:x}', '> > $$', '> > ^eq-inner'].join('\n');
  const note = Engine.parse('native-preview.md', source), originalStart = { line: 0, col: 0, offset: 0 }, originalEnd = { line: 0, col: 0, offset: source.length };
  const cache: any = { blocks: { 'eq-inner': { id: 'eq-inner', position: { start: originalStart, end: originalEnd } } } }, save = { cache, entries: new Map() }, expectedOriginal = { start: { ...originalStart }, end: { ...originalEnd } };
  patchNativeBlocks(cache, note, save);
  for (const id of ['thm-outer', 'lem-inner', 'eq:x', 'eq-inner']) assert.ok(cache.blocks[id], id + ' must be exposed to the native cache');
  assert.equal(cache.blocks['thm-outer'].position.start.line, 0);
  assert.equal(cache.blocks['lem-inner'].position.start.line, 3);
  assert.equal(cache.blocks['eq-inner'].position.start.line, 9);
  const slice = (id: string) => source.slice(cache.blocks[id].position.start.offset, cache.blocks[id].position.end.offset);
  assert.ok(slice('lem-inner').startsWith('> > [!lemma] Inner'));
  assert.ok(slice('eq-inner').startsWith('> > $$') && slice('eq-inner').endsWith('> > $$'));
  assert.deepEqual(nativeBlockSpan(note, note.blocks.get('eq-inner')!), cache.blocks['eq-inner'].position);
  restoreNativeBlocks(save);
  assert.deepEqual(cache.blocks['eq-inner'].position, expectedOriginal);
  for (const id of ['thm-outer', 'lem-inner', 'eq:x']) assert.equal(cache.blocks[id], undefined);
});

test('reference preview narrows a labelled row, keeps the whole block on request, and strips labels', () => {
  const note = Engine.parse('preview-rows.md', ['$$', '\\begin{align*}', 'a &= b \\label{first} \\\\', 'c &= d \\label{second}', '\\end{align*}', '$$', '', '$$\\eqref{first}\\ \\eqref{second}$$'].join('\n'));
  const graph = Engine.graph([note]), eq = note.equations[0], resolve = (label: string) => graph.resolveLabel(label, note.path);
  const first = Engine.previewTex(eq, 'first', true, resolve), second = Engine.previewTex(eq, 'second', true, resolve), whole = Engine.previewTex(eq, 'first', false, resolve);
  assert.match(first, /a &= b/); assert.doesNotMatch(first, /c &= d/); assert.match(first, /\\tag\{1\}/);
  assert.match(second, /c &= d/); assert.match(second, /\\tag\{2\}/);
  assert.match(whole, /a &= b/); assert.match(whole, /c &= d/);
  assert.match(Engine.previewTex(eq, 'block-id', true, resolve), /c &= d/);
  assert.doesNotMatch(Engine.referenceTex('x\\label{a}', () => null), /\\label/);
});

test('a row preview keeps a trailing TeX comment from swallowing its generated tag', () => {
  const note = Engine.parse('preview-comment.md', ['$$', '\\begin{align*}', 'a &= b \\label{first} % keep this comment', '\\\\', 'c &= d \\label{second}', '\\end{align*}', '$$', '', '$$\\eqref{first}$$'].join('\n'));
  const graph = Engine.graph([note]), eq = note.equations[0], resolve = (label: string) => graph.resolveLabel(label, note.path);
  const tex = Engine.previewTex(eq, 'first', true, resolve);
  assert.match(tex, /a &= b/);
  assert.match(tex, /% keep this comment\n\\tag\{1\}\n\\end\{align\*\}/);
});

test('native preview applies only to native block links, never to LaTeX-only references', () => {
  const anchor = (label: string | undefined, href: string | undefined, target: string) => ({
    dataset: { anEqref: label, anTarget: target, anSource: 'note.md' },
    getAttribute: (name: string) => name === 'href' ? href : null,
    closest: () => null
  }) as any;
  const theorem = { kind: 'theorem', depth: 1 } as any;
  const plugin: any = { graph: { resolve: () => theorem, resolveLabel: () => theorem } };
  const wiki = previewTarget(plugin, anchor(undefined, '#^thm-1', '#^thm-1'))!;
  assert.equal(wiki.native, true); assert.equal(prefersNativePreview(wiki), true);
  assert.equal(prefersNativePreview(wiki, false), false);
  const latex = previewTarget(plugin, anchor('thm-1', undefined, 'thm-1'))!;
  assert.equal(latex.native, false); assert.equal(prefersNativePreview(latex), false);
  const colon = previewTarget(plugin, anchor(undefined, '#^thm:one', '#^thm:one'))!;
  assert.equal(colon.native, false);
  const nested = previewTarget({ graph: { resolve: () => ({ kind: 'theorem', depth: 2 }) } } as any, anchor(undefined, '#^lem', '#^lem'))!;
  // Nested theorem-family blocks use the framed plugin card: native Page preview
  // would keep their extra `>` prefixes and render blockquote bars.
  assert.equal(nested.native, true); assert.equal(prefersNativePreview(nested), false);
  for (const key of ['proof', 'definition', 'remark', 'observation']) {
    const nestedKind = previewTarget({ graph: { resolve: () => ({ kind: 'theorem', key, depth: 2 }) } } as any, anchor(undefined, '#^nested', '#^nested'))!;
    assert.equal(prefersNativePreview(nestedKind), false, key);
  }
  // A missing Page preview plugin is not the same as an unavailable registry.
  const host = (internal: unknown) => ({ app: { internalPlugins: internal } } as any);
  assert.equal(nativePreviewAvailable(host({ getPluginById: () => ({ enabled: false }) })), false);
  assert.equal(nativePreviewAvailable(host({ getPluginById: () => null })), false);
  assert.equal(nativePreviewAvailable(host({ getPluginById: () => ({ enabled: true }) })), true);
  assert.equal(nativePreviewAvailable({ app: {} } as any), true);
  const readingAnchor = { closest: () => null } as any;
  const editingAnchor = { closest: (selector: string) => selector === '.cm-editor' ? {} : null } as any;
  const pageHost = (options: Record<string, boolean>, sources?: Record<string, { defaultMod?: boolean }>) => ({
    app: { internalPlugins: { getPluginById: () => ({ enabled: true, instance: { options } }) }, workspace: { hoverLinkSources: sources } }
  } as any);
  // Live Preview waits for Ctrl/Cmd; Reading view previews on plain hover by default.
  assert.equal(nativePreviewRequiresModifier(pageHost({}), editingAnchor), true);
  assert.equal(nativePreviewRequiresModifier(pageHost({ editor: false }), editingAnchor), false);
  assert.equal(nativePreviewRequiresModifier(pageHost({}), readingAnchor), false);
  assert.equal(nativePreviewRequiresModifier(pageHost({ preview: true }), readingAnchor), true);
  assert.equal(nativePreviewRequiresModifier(pageHost({}, { preview: { defaultMod: false } }), readingAnchor), false);
  assert.equal(nativePreviewRequiresModifier({ app: {} } as any, editingAnchor), true);
  assert.equal(nativePreviewRequiresModifier({ app: {} } as any, readingAnchor), false);
  // Plain hover keeps the plugin card when native preview needs a modifier.
  assert.equal(prefersNativePreview(wiki, true, { requiredModifier: true, modifier: false }), false);
  assert.equal(prefersNativePreview(wiki, true, { requiredModifier: true, modifier: true }), true);
  assert.equal(prefersNativePreview(wiki, true, { requiredModifier: false, modifier: false }), true);
  assert.equal(prefersNativePreview(wiki, false, { requiredModifier: false, modifier: true }), false);
});

test('an editor refresh survives a long IME composition and dispatches only the latest revision', async () => {
  const plugin = new AcademicNotes(), dispatched: number[] = [];
  plugin.active = true;
  plugin.refreshEffect = { of: (revision: number) => revision } as any;
  const view: any = { composing: true, compositionStarted: false, dispatch: (tr: any) => dispatched.push(tr.effects) };
  plugin.editorViews.add(view);
  const previous = (globalThis as any).window;
  (globalThis as any).window = globalThis;
  try {
    plugin.refreshEditor(view, 1);
    plugin.refreshEditor(view, 2);
    await new Promise(resolve => setTimeout(resolve, 130));
    view.composing = false;
    await new Promise(resolve => setTimeout(resolve, 130));
    assert.deepEqual(dispatched, [2]);
  } finally {
    plugin.active = false;
    if (previous === undefined) delete (globalThis as any).window; else (globalThis as any).window = previous;
  }
});

test('native block cache creation, reconciliation and host edits are safe', () => {
  const source = '> [!thm] T ^title\n> body';
  const note = Engine.parse('native-safe.md', source), cache: any = {}, save = { cache, entries: new Map() };
  assert.equal(patchNativeBlocks(cache, note, save), true);
  assert.equal(cache.blocks.title.position.start.line, 0);
  // A host-side move is not mistaken for our patch and is left untouched.
  cache.blocks.title.position.start.line = 7;
  assert.equal(restoreNativeBlocks(save), false);
  assert.equal(cache.blocks.title.position.start.line, 7);
  // Removing the label restores the original position instead of leaving a stale range.
  const original = '> [!thm] T\n> body ^title';
  const clean: any = { blocks: { title: { id: 'title', position: { start: { line: 0, col: 0, offset: 0 }, end: { line: 1, col: 0, offset: 13 } } } } };
  const cleanSave = { cache: clean, entries: new Map() }, cleanNote = Engine.parse('native-safe.md', original);
  patchNativeBlocks(clean, cleanNote, cleanSave);
  assert.equal(clean.blocks.title.anSynthetic, undefined);
  patchNativeBlocks(clean, Engine.parse('native-safe.md', '> [!thm] T\n> body'), cleanSave);
  assert.deepEqual(clean.blocks.title.position.start, { line: 0, col: 0, offset: 0 });
  const ghostCache: any = {}, ghostNote = Engine.parse('ghost.md', '> [!thm] T ^ghost\n> body');
  patchNativeBlocks(ghostCache, ghostNote, { cache: ghostCache, entries: new Map() });
  assert.equal(ghostCache.blocks.ghost.anSynthetic, true);
  assert.equal(Engine.parse('ghost.md', '> [!thm] T\n> body', ghostCache).blocks.has('ghost'), false);
  assert.equal(patchNativeBlocks({} as any, Engine.parse('empty.md', 'plain text'), { cache: {} as any, entries: new Map() }), false);
  const protoNote = Engine.parse('proto.md', ['$$', 'x \\label{__proto__}', '$$'].join('\n')), protoCache: any = {};
  const protoSave = { cache: protoCache, entries: new Map() };
  patchNativeBlocks(protoCache, protoNote, protoSave);
  assert.equal(Object.hasOwn(protoCache.blocks, '__proto__'), true);
  assert.equal(Object.getPrototypeOf(protoCache.blocks), Object.prototype);
  restoreNativeBlocks(protoSave);
  assert.equal(Object.hasOwn(protoCache.blocks, '__proto__'), false);
  // Case-folded cache keys are different source IDs, not aliases.
  const collisionSource = ['Ordinary paragraph. ^anchor', '', '$$', 'x=1 \\label{ANCHOR}', '$$'].join('\n');
  const collisionNote = Engine.parse('case.md', collisionSource);
  assert.equal(collisionNote.blocks.has('ANCHOR'), true);
  const anchorPosition = { start: { line: 0, col: 0, offset: 0 }, end: { line: 0, col: 21, offset: 21 } };
  const collisionCache: any = { blocks: { anchor: { id: 'anchor', position: anchorPosition } } };
  patchNativeBlocks(collisionCache, collisionNote, { cache: collisionCache, entries: new Map() });
  assert.deepEqual(collisionCache.blocks.anchor.position, anchorPosition);
  assert.equal(Object.hasOwn(collisionCache.blocks, 'ANCHOR'), false);
  // A host-owned object at the same coordinates is not deleted during restoration.
  const replaceNote = Engine.parse('replace.md', '> [!thm] T ^replace\n> body');
  const replaceCache: any = {}, replaceSave = { cache: replaceCache, entries: new Map() };
  patchNativeBlocks(replaceCache, replaceNote, replaceSave);
  const syntheticPosition = replaceCache.blocks.replace.position;
  const hostEntry = { id: 'replace', position: { start: { ...syntheticPosition.start }, end: { ...syntheticPosition.end } } };
  replaceCache.blocks.replace = hostEntry;
  assert.equal(restoreNativeBlocks(replaceSave), false);
  assert.equal(replaceCache.blocks.replace, hostEntry);
  const adoptedCache: any = {}, adoptedSave = { cache: adoptedCache, entries: new Map() };
  patchNativeBlocks(adoptedCache, replaceNote, adoptedSave);
  const adoptedPosition = adoptedCache.blocks.replace.position;
  const adoptedHost = { id: 'replace', position: { start: { ...adoptedPosition.start }, end: { ...adoptedPosition.end } } };
  adoptedCache.blocks.replace = adoptedHost;
  patchNativeBlocks(adoptedCache, replaceNote, adoptedSave);
  restoreNativeBlocks(adoptedSave);
  assert.equal(adoptedCache.blocks.replace, adoptedHost);
  // A host block without a position is left exactly as Obsidian stored it.
  const missing: any = { blocks: { title: { id: 'title' } } };
  assert.equal(patchNativeBlocks(missing, Engine.parse('missing.md', source), { cache: missing, entries: new Map() }), false);
  assert.equal(missing.blocks.title.position, undefined);
});

import './latex-integration';

import './reference-workflows';
