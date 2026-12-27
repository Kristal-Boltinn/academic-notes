import type { NoteGraph, SourceRecord } from '../indexing/engine';

type Entry = SourceRecord;
export const identity = (r: Entry) => r.path + '#' + (r.id ? '^' + r.id : r.key + ':' + r.line);
export const edgeKey = (from: Entry, to: Entry) => JSON.stringify([identity(from), identity(to)]);
export const isStatement = (r: Entry) => r.kind === 'theorem' && !['proof','solution','remark','example'].includes(r.key);

// A cached reader can outlive a fresh parse of an otherwise unchanged note.
// Maps use the current record object, never the object held by an old button.
export function currentEntry(graph:NoteGraph|null, previous:Entry) {
    const note=graph?.notes.get(previous.path);
    if(!note)return;
    if(previous.id){
        const current=note.blocks.get(previous.id);
        if(current?.key===previous.key)return current;
    }
    return note.theorems.find(r=>r.line===previous.line&&r.key===previous.key&&r.title===previous.title&&r.id===previous.id);
}

export function strings(raw: string) {
    try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) return new Set(parsed.filter((s): s is string => typeof s === 'string'));
    } catch { /* An invalid local preference is equivalent to an empty list. */ }
    return new Set<string>();
}

function add(map: Map<Entry, Entry[]>, from: Entry, to: Entry) {
    const list = map.get(from) ?? [];
    if (!list.includes(to)) list.push(to);
    map.set(from, list);
}

/** Only explicit proof titles, nested proofs and immediately adjacent untitled
 * proofs establish ownership. Other citations cannot create proof links. */
export function relations(graph: NoteGraph, excluded = new Set<string>()) {
    const proofs = new Map<Entry, Entry[]>(), proves = new Map<Entry, Entry>();
    const needs = new Map<Entry, Entry[]>(), uses = new Map<Entry, Entry[]>(), ignored = new Map<Entry, Entry[]>();
    const references = new Map<Entry, number>();
    for (const note of graph.notes.values()) {
        const stack: Entry[] = [];
        const own = new Map<Entry, Entry>();
        const previous = new Map<number, Entry>();
        for (const r of note.theorems) {
            while (stack.length && stack.at(-1)!.endLine < r.line) stack.pop();
            if (r.key === 'proof') {
                const link = r.title?.match(/^\[\[([^\]]+)\]\]$/);
                let target = link ? graph.resolve(link[1].split('|')[0], r.path) : null;
                if (!r.title) {
                    const last = previous.get(r.depth);
                    const adjacent = last && last.endLine < r.line && note.lines.slice(last.endLine + 1,r.line)
                        .every(line => /^(?:\s*>)*\s*(?:\^[\w-]+)?\s*$/.test(line));
                    target = adjacent ? last : stack.at(-1) ?? null;
                }
                if (target && isStatement(target)) { add(proofs, target, r); proves.set(r, target); own.set(r,target); }
            }
            previous.set(r.depth,r);
            stack.push(r);
        }
        // References are ordered by source position. Use the innermost
        // environment, so a nested lemma's proof does not leak into its parent.
        stack.length = 0;
        let cursor = 0;
        for (const ref of [...note.refs].sort((a,b)=>a.from-b.from)) {
            const to = ref.target;
            if (!to || ref.embed || !isStatement(to)) continue;
            references.set(to,(references.get(to) ?? 0)+1);
            while (cursor < note.theorems.length && note.theorems[cursor].line <= ref.line) {
                const r = note.theorems[cursor++];
                while (stack.length && stack.at(-1)!.endLine < r.line) stack.pop();
                stack.push(r);
            }
            while (stack.length && stack.at(-1)!.endLine < ref.line) stack.pop();
            const proof = stack.at(-1);
            if (!proof || ref.line === proof.line) continue;
            const from = own.get(proof);
            if (!from || from === to) continue;
            if (excluded.has(edgeKey(from,to))) add(ignored,from,to);
            else { add(needs,from,to); add(uses,to,from); }
        }
    }
    return { proofs, proves, needs, uses, ignored, references };
}
export type Relations = ReturnType<typeof relations>;

/** One node per direction and distance. Keep cycles finite on large courses. */
export function neighbours(center: Entry, edges: Map<Entry,Entry[]>, limit = 24) {
    const seen = new Set([center]), levels: Entry[][] = [];
    let row = [center];
    for (let i=0;i<2;i++) {
        const next: Entry[] = [];
        outer: for (const node of row) for (const entry of edges.get(node) ?? []) {
            if (seen.has(entry)) continue;
            seen.add(entry); next.push(entry);
            if (next.length >= limit) break outer;
        }
        if (!next.length) break;
        row = next.slice(0,limit);
        levels.push(row);
    }
    // A shared prerequisite can be both an immediate neighbour and the
    // premise of another neighbour. Place it on the outer row once.
    const near=levels[0]??[], far=levels[1]??[];
    for(const other of near){
        const shared=near.some(v=>v!==other && edges.get(v)?.includes(other) && !edges.get(other)?.includes(v));
        if(shared&&far.length<limit)far.push(other);
    }
    const first=near.filter(n=>!far.includes(n));
    return first.length?[first,far].filter(r=>r.length):levels;
}

export interface SymbolBinding {
    tex: string;
    meaning: string;
    path: string;
    block: string;
    scope: 'note' | 'folder' | 'book' | 'vault';
    book?: string;
}
export const cleanTex = (s: string) => s.trim().replace(/^\$([^$]+)\$$/, '$1').trim();
export function bindings(raw: string): SymbolBinding[] {
    try {
        const items: unknown = JSON.parse(raw);
        if (!Array.isArray(items)) return [];
        return (items as Partial<SymbolBinding>[]).filter((x): x is SymbolBinding => !!x && ['note','folder','book','vault'].includes(x.scope??'') &&
            [x.tex,x.meaning,x.path,x.block].every(v=>typeof v==='string' && !!v.trim() && v.length < 2048) &&
            (x.scope !== 'book' || typeof x.book==='string'));
    } catch { return []; }
}
export type BookScope = Map<string, Set<string>>;
export function applicable(items: SymbolBinding[], path: string, books: BookScope, tex?: string) {
    return items.filter(item=>{
        if (tex !== undefined && cleanTex(item.tex) !== cleanTex(tex)) return false;
        if (item.scope==='note') return path === item.path;
        if (item.scope==='book') return books.get(item.book!)?.has(path);
        if (item.scope==='folder') return path.startsWith(item.path.slice(0,item.path.lastIndexOf('/')+1));
        return true;
    }).sort((a,b)=>{
        const rank = (item: SymbolBinding) => ['note','folder','book','vault'].indexOf(item.scope);
        return rank(a)-rank(b) || (a.scope==='folder' ? b.path.lastIndexOf('/')-a.path.lastIndexOf('/') : 0);
    });
}
export function symbolMarkdown(items: SymbolBinding[], headers: string[]) {
    const escape = (s: string) => s.replace(/\r?\n/g,' ').replace(/\|/g,'\\|');
    return ['| '+headers.join(' | ')+' |','| --- | --- | --- |',...items.map(i =>
        '| $'+escape(i.tex)+'$ | '+escape(i.meaning)+' | [['+escape(i.path.replace(/\.md$/i,''))+'#^'+i.block+']] |')].join('\n')+'\n';
}

/** Update local bindings without modifying notes or guessing a new target. */
export function remapKnowledge(settings:{pendingProofs:string;excludedDependencies:string;symbolBindings:string},oldPath:string,newPath:string,oldId?:string,newId?:string){
    const path=(s:string)=>s===oldPath||s.startsWith(oldPath+'/')?newPath+s.slice(oldPath.length):s;
    const id=(s:string)=>{
        if(oldId)return s===oldPath+'#^'+oldId?newPath+'#^'+newId:s;
        return s.startsWith(oldPath+'#')?newPath+s.slice(oldPath.length):path(s);
    };
    const result={pendingProofs:JSON.stringify([...strings(settings.pendingProofs)].map(id)),excludedDependencies:JSON.stringify([...strings(settings.excludedDependencies)].map(raw=>{
        try{
            const pair:unknown=JSON.parse(raw);
            if(Array.isArray(pair)&&pair.length===2&&pair.every(s=>typeof s==='string'))return JSON.stringify(pair.map(id));
        }catch{ /* Keep unknown entries intact. */ }
        return raw;
    })),symbolBindings:JSON.stringify(bindings(settings.symbolBindings).map(entry=>oldId?
        {...entry,block:entry.path===oldPath&&entry.block===oldId?newId:entry.block}:
        {...entry,path:path(entry.path),book:entry.book?path(entry.book):undefined}))};
    return result;
}
