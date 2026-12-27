import { Modal, Notice, renderMath, finishRenderMath } from 'obsidian';
import type AcademicNotes from '../main';
import Engine, { type SourceRecord as Entry } from '../indexing/engine';
import { language } from '../i18n';
import { currentEntry } from '../workspace/knowledge';
import { applicable, bindings, cleanTex, edgeKey, identity, isStatement, neighbours, relations, strings, symbolMarkdown, remapKnowledge, type BookScope, type SymbolBinding } from '../workspace/knowledge';

const b = (zh:string,en:string) => language()==='zh'?zh:en;
function action(parent: HTMLElement, text: string, fn: ()=>void, cls='') {
    const button = parent.createEl('button',{text,cls,attr:{type:'button'}});
    button.addEventListener('click',event=>{event.stopPropagation();fn();});
    return button;
}
function label(p:AcademicNotes, r:Entry) {
    return [Engine.labelName(r.key,p.settings),r.number,r.key==='proof'?'':r.title].filter(Boolean).join(' ');
}
function location(r:Entry) {return r.path.replace(/\.md$/i,'')+' · '+(r.line+1);}
function bookScopes(p:AcademicNotes) {
    const books:BookScope = new Map();
    for(const note of p.graph?.notes.values()??[]) {
        if(!note.source.slice(0,4096).includes('phb-book')) continue;
        const book:unknown=p.app.metadataCache.getCache(note.path)?.frontmatter?.['phb-book'];
        const files=book&&typeof book==='object'&&'files' in book?book.files:undefined;
        if(!Array.isArray(files)) continue;
        const paths=new Set<string>([note.path]);
        for (const item of files as unknown[]) {
            const raw:unknown=typeof item==='string'?item:item&&typeof item==='object'&&'path' in item?item.path:null;
            if(typeof raw!=='string') continue;
            const path=raw.replace(/^\[\[|\]\]$/g,'').split('|')[0];
            paths.add(p.graph?.notes.has(path)?path:p.app.metadataCache.getFirstLinkpathDest(path,note.path)?.path??path);
        }
        books.set(note.path,paths);
    }
    return books;
}
function list(p:AcademicNotes) {return [...(p.graph?.notes.values()??[])].flatMap(n=>n.theorems.filter(isStatement));}

export class Knowledge {
    data = relations(Engine.graph([]));
    entries:SymbolBinding[]=[];
    books:BookScope=new Map();
    pending=new Set<string>();
    reviewing=false;
    private pop?: HTMLElement;
    constructor(readonly p:AcademicNotes){}
    async renamed(from:string,to:string,oldId?:string,newId?:string){
        const s=this.p.settings;
        const next=remapKnowledge(s,from,to,oldId,newId);
        if(next.symbolBindings===s.symbolBindings&&next.excludedDependencies===s.excludedDependencies&&next.pendingProofs===s.pendingProofs)return;
        Object.assign(s,next);
        this.rebuild();
        await this.p.saveSettings();
    }
    rebuild() {
        if (!this.p.graph) return;
        this.data=relations(this.p.graph,strings(this.p.settings.excludedDependencies));
        this.entries=bindings(this.p.settings.symbolBindings);
        this.books=this.entries.some(x=>x.scope==='book')?bookScopes(this.p):new Map<string, Set<string>>();
        this.pending=strings(this.p.settings.pendingProofs);
    }
    start(){
        const p=this.p;
        const command=(id:string,name:string,run:()=>void)=>p.addCommand({id,name,callback:()=>{void p.rebuild().then(run).catch(e=>p.fail(name,e));}});
        command('theorem-map',b('定理、证明与依赖图','Theorems, proofs and dependencies'),()=>new RelationsModal(this).open());
        command('symbol-table',b('数学符号表','Math symbols'),()=>new SymbolsModal(this).open());
        command('toggle-proofs',b('复习模式：隐藏或显示证明','Review mode – hide or show proofs'),()=>{
            this.reviewing=!this.reviewing;
            document.body.classList.toggle('an-review-proofs',this.reviewing);
            new Notice(this.reviewing?b('阅读视图已隐藏证明，点标题可单独展开。','Proofs hidden in Reading view. Tap a title to reveal one.'):b('已退出复习模式。','Review mode off.'));
            document.querySelectorAll('.an-proof-reveal').forEach(n=>n.classList.remove('an-proof-reveal'));
        });
        p.registerDomEvent(document,'click',event=>{
            if(!this.reviewing)return;
            const origin=event.target as HTMLElement;
            if(origin.closest?.('a,button,.callout-fold'))return;
            const proof=origin.closest?.('.markdown-reading-view [data-an-type="proof"] > .callout-title')?.parentElement;
            if(proof){event.preventDefault();event.stopPropagation();proof.classList.toggle('an-proof-reveal');}
        },true);
        let timer=0, x=0,y=0, target:HTMLElement|null=null;
        const cancel=()=>{window.clearTimeout(timer);target=null;};
        const start=(e:PointerEvent)=>{
            if(!this.entries.length)return;
            const el=(e.target as Element).closest?.<HTMLElement>('.markdown-reading-view .math,.markdown-source-view .math[contenteditable="false"]');
            if(!el||el===target||el.closest('.math-block,.an-symbol-card'))return;
            cancel();target=el;x=e.clientX;y=e.clientY;
            timer=window.setTimeout(()=>{if(el.isConnected)this.lookup(el,x,y);},e.pointerType==='mouse'?320:540);
        };
        p.registerDomEvent(document,'pointerover',e=>{if(e.pointerType==='mouse')start(e);});
        p.registerDomEvent(document,'pointerdown',e=>{
            if(!this.pop?.contains(e.target as Node))this.dismiss();
            if(e.pointerType!=='mouse')start(e);
        },{passive:true});
        p.registerDomEvent(document,'pointermove',e=>{if(target&&e.pointerType!=='mouse'&&Math.hypot(e.clientX-x,e.clientY-y)>9)cancel();},{passive:true});
        p.registerDomEvent(document,'pointerout',e=>{if(target && !target.contains(e.relatedTarget as Node|null))cancel();});
        for(const kind of ['pointerup','pointercancel'] as const) p.registerDomEvent(document,kind,cancel,{passive:true});
        p.registerDomEvent(document,'scroll',()=>{cancel();this.dismiss();},{capture:true,passive:true});
        p.registerDomEvent(document,'keydown',e=>{if(e.key==='Escape')this.dismiss();});
        p.register(()=>{cancel();this.dismiss();document.body.classList.toggle('an-review-proofs',false);document.querySelectorAll?.('.an-proof-reveal').forEach(n=>n.classList.remove('an-proof-reveal'));document.querySelectorAll?.('.an-proof-tools').forEach(n=>n.remove());});
    }
    dismiss(){this.pop?.remove();this.pop=undefined;}
    lookup(el:HTMLElement,x:number,y:number) {
        const path=this.p.app.workspace.getLeavesOfType('markdown').find(l=>l.view.containerEl.contains(el))?.view.getState().file;
        if(typeof path!=='string')return;
        const tex=el.querySelector('mjx-math')?.getAttribute('data-latex')||el.querySelector('mjx-container')?.getAttribute('data-latex')||el.dataset.anTex;
        if(!tex)return;
        const matches=applicable(this.entries,path,this.books,tex);
        if(!matches.length)return;
        this.dismiss();
        const card=this.pop=document.body.createDiv({cls:'an-symbol-card',attr:{role:'dialog'}});
        action(card,'×',()=>this.dismiss(),'an-card-close').ariaLabel=b('关闭','Close');
        for(const item of matches.slice(0,6)){
            const target=this.p.graph?.notes.get(item.path)?.blocks.get(item.block);
            const entry=target?.key==='def'?target:null;
            const r=card.createDiv({cls:'an-knowledge-row'});
            r.createEl('strong',{text:item.meaning});
            if(entry)action(r,location(entry),()=>{this.dismiss();void this.p.openRecord(entry);});
            else r.createSpan({text:b('定义已失效','Missing definition')});
        }
        card.style.left=Math.max(6,Math.min(x+10,window.innerWidth-card.offsetWidth-10))+'px';
        card.style.top=Math.max(6,y+card.offsetHeight+20<window.innerHeight?y+12:y-card.offsetHeight-10)+'px';
    }
    decorate(root:HTMLElement,path:string) {
        if(!this.p.graph || root.closest('.cm-editor,.phb-export-stage'))return;
        const note=this.p.graph.notes.get(path);
        if(!note)return;
        const boxes=[...(root.matches('.callout')?[root]:[]),...root.querySelectorAll<HTMLElement>('.callout[data-an-line]')];
        for(const box of boxes){
            const title=box.querySelector<HTMLElement>(':scope > .callout-title');
            if(!title)continue;
            title.querySelector(':scope > .an-proof-tools')?.remove();
            const r=note.theorems.find(n=>n.line===Number(box.dataset.anLine));
            if(!r || !(isStatement(r)||r.key==='proof') || !this.p.settings.proofTools) continue;
            const owner=this.data.proves.get(r), proofCount=this.data.proofs.get(r)?.length||0;
            if(r.key==='proof'&&!owner)continue;
            const tools=title.createSpan({cls:'an-proof-tools'});
            if(owner)action(tools,b('↩ 原命题','↩ Statement'),()=>{
                const proof=currentEntry(this.p.graph,r),current=proof&&this.data.proves.get(proof);
                if(current)void this.p.openRecord(current);
            });
            else {
                const needs=this.data.needs.get(r)?.length??0,cites=this.data.references.get(r)??0;
                const text=[this.pending.has(identity(r))?b('待证','Pending'):'',proofCount?b('证明 ','Proofs ')+proofCount:'',needs?b('依赖 ','Uses ')+needs:'',cites?b('被引 ','Cited ')+cites:''].filter(Boolean).join(' · ');
                const button=action(tools,text||'⋯',()=>new RelationsModal(this,r).open());
                button.title=b('查看证明与依赖图','View proofs and dependencies');
                button.ariaLabel=button.title+' '+text;
            }
        }
    }
}

class RelationsModal extends Modal {
    constructor(private k:Knowledge,private current?:Entry){super(k.p.app);}
    onOpen(){this.draw();}
    private draw(){
        const {k,contentEl:c}=this, {data:d,p}=k;
        if(this.current)this.current=currentEntry(p.graph,this.current);
        c.empty();this.titleEl.setText(b('定理与证明','Theorems and proofs'));
        const filter=c.createEl('input',{type:'search',cls:'an-knowledge-search',placeholder:b('按名称、编号、文件、标签筛选','Search title, number, file or label')});
        const todo=c.createEl('label',{cls:'an-knowledge-row'});
        const pending=todo.createEl('input',{type:'checkbox'});todo.createSpan({text:b('只看标记为待证的命题','Show pending statements only')});
        const results=c.createDiv({cls:'an-knowledge-results'}), details=c.createDiv();
        const entries=list(p);
        const choose=(r:Entry)=>{this.current=r;filter.value='';results.empty();show(r);};
        const search=()=>{
            results.empty();
            const term=filter.value.trim().toLowerCase();
            for(const r of entries.filter(r=>(!pending.checked||k.pending.has(identity(r)))&&(label(p,r)+' '+r.path+' '+r.id).toLowerCase().includes(term)).slice(0,80))
                action(results,label(p,r)+' · '+location(r),()=>choose(r));
            if(!results.childElementCount)results.createEl('p',{text:b('没有匹配的命题。','No matching statements.')});
        };
        const show=(current:Entry)=>{
            details.empty();
            const proofList=[...d.proofs.get(current)??[]].sort((a,b)=>Number(b.path===current.path)-Number(a.path===current.path)||a.path.localeCompare(b.path)||a.line-b.line);
            details.createEl('h3',{text:label(p,current)});
            const controls=details.createDiv({cls:'an-knowledge-row'});
            action(controls,b('跳到原文','Open statement'),()=>{this.close();void p.openRecord(current);});
            action(controls,k.pending.has(identity(current))?b('取消待证','Clear pending'):b('标为待证','Mark pending'),()=>{
                const key=identity(current);
                if(k.pending.has(key))k.pending.delete(key);else k.pending.add(key);
                p.settings.pendingProofs=JSON.stringify([...k.pending]);void p.saveSettings();show(current);
            });
            if(current.key==='def')action(controls,b('注册符号','Register symbol'),()=>{
                if(!current.id||p.graph?.notes.get(current.path)?.blocks.get(current.id)!==current){new Notice(b('请先为当前定义添加唯一块 ID。','Add a unique block ID to this definition first.'));return;}
                this.close();new SymbolsModal(k,current).open();
            });
            details.createEl('p',{text:b('关联证明 ','Proofs ')+proofList.length+' · '+b('引用次数 ','Citations ')+(d.references.get(current)??0)});
            for(const [i,proof] of proofList.entries())action(details,b('证明 ','Proof ')+(i+1)+' · '+location(proof),()=>{this.close();void p.openRecord(proof);},'an-proof-entry');
            details.createEl('h3',{text:b('证明依赖图','Proof dependencies')});
            details.createEl('p',{cls:'an-knowledge-hint',text:b('箭头从前提指向结论。显示两层，每层最多 24 项。点击节点查看其证明。','Arrows lead from premises to conclusions. Two levels, up to 24 items each. Select a node to explore.')});
            const diagram=details.createDiv({cls:'an-proof-tree'});
            const above=neighbours(current,d.needs),below=neighbours(current,d.uses);
            for(const nodes of [...above.reverse(),[current],...below]){
                const row=diagram.createDiv({cls:'an-proof-level'});
                for(const node of nodes){
                    const button=action(row,label(p,node),()=>choose(node),node===current?'an-focus-node':'');
                    button.title=location(node);button.dataset.node=identity(node);
                }
            }
            const svg=diagram.createSvg('svg',{cls:'an-proof-lines',attr:{'aria-hidden':'true'}});
            const drawEdges=()=>{
                if(!diagram.isConnected)return;
                svg.replaceChildren();
                const rect=diagram.getBoundingClientRect();
                if(!rect.width||!rect.height)return;
                svg.setAttribute('viewBox',`0 0 ${rect.width} ${rect.height}`);
                svg.setAttribute('preserveAspectRatio','none');
                const buttons=[...diagram.querySelectorAll('button')];
                const boxes=new Map(buttons.map(btn=>[btn.dataset.node!,btn.getBoundingClientRect()]));
                const lane=Math.max(5,Math.min(...[...boxes.values()].map(box=>box.left))-rect.left-24);
                for(const [key,s] of boxes)for(const target of d.uses.get(entriesByKey.get(key)!)??[]){
                    const end=boxes.get(identity(target));if(!end)continue;
                    if(end.top<s.bottom)continue;
                    const x=s.left+s.width/2-rect.left,y=s.bottom-rect.top,u=end.left+end.width/2-rect.left,v=end.top-rect.top;
                    const route=v-y>62?`M${x-18} ${y} C${x-18} ${y+18} ${lane} ${y} ${lane} ${y+22} V${v-22} C${lane} ${v} ${u-18} ${v-18} ${u-18} ${v}`:
                        `M${x} ${y} C${x} ${(v+y)/2} ${u} ${(v+y)/2} ${u} ${v}`;
                    svg.createSvg('path',{attr:{d:route+' m-3 -5 l3 5 3 -5'}});
                }
            };
            const entriesByKey=new Map([current,...above.flat(),...below.flat()].map(r=>[identity(r),r]));
            this.observer?.disconnect();this.observer=new ResizeObserver(drawEdges);this.observer.observe(diagram);drawEdges();
            const toggle=(to:Entry)=>{
                const set=strings(p.settings.excludedDependencies),key=edgeKey(current,to);
                if(set.has(key))set.delete(key);else set.add(key);
                p.settings.excludedDependencies=JSON.stringify([...set]);k.rebuild();void p.saveSettings();this.draw();
            };
            for (const r of d.needs.get(current)??[])action(details,b('排除比较引用 · ','Exclude comparison · ')+label(p,r),()=>toggle(r),'an-proof-entry');
            for (const r of d.ignored.get(current)??[])action(details,b('恢复依赖 · ','Restore dependency · ')+label(p,r),()=>toggle(r),'an-proof-entry');
        };
        filter.oninput=search;filter.onclick=search;pending.onchange=search;
        if(this.current)show(this.current);else search();
    }
    private observer?:ResizeObserver;
    onClose(){this.observer?.disconnect();this.contentEl.empty();}
}

class SymbolsModal extends Modal {
    constructor(private k:Knowledge,private definition?:Entry){super(k.p.app);}
    onOpen(){
        const {k,contentEl:c}=this,p=k.p;
        this.titleEl.setText(b('数学符号表','Math symbols'));c.empty();
        const path=this.app.workspace.getActiveFile()?.path??'', books=bookScopes(p);
        const options=(caption:string)=>{
            const l=c.createEl('label',{cls:'an-symbol-field'});l.createSpan({text:caption});return l.createEl('select');
        };
        const defs=options(b('定义（须有块 ID）','Definition with block ID'));
        const choices=list(p).filter(r=>r.key==='def'&&r.id&&p.graph?.notes.get(r.path)?.blocks.get(r.id)===r);
        for(const [i,r] of choices.entries()){
            const option=defs.createEl('option',{text:label(p,r)+' · '+location(r),value:String(i)});
            if(r===this.definition)option.selected=true;
        }
        if(!choices.length)c.createEl('p',{text:b('请先给定义添加块 ID，例如 ^def-stable。','First give a definition a block ID, e.g. ^def-stable.')});
        const tex=c.createEl('input',{type:'text',cls:'an-knowledge-search',placeholder:b('LaTeX 符号，例如 W^s(p)','LaTeX symbol, e.g. W^s(p)')});
        const meaning=c.createEl('input',{type:'text',cls:'an-knowledge-search',placeholder:b('含义','Meaning')});
        const scope=options(b('可见范围','Scope'));
        for(const [value,name] of [['note',b('定义所在笔记','Definition note')],['folder',b('定义所在文件夹及子目录','Definition folder and descendants')],['vault',b('全库','Vault')]])scope.createEl('option',{text:name,value});
        for(const book of books.keys())scope.createEl('option',{text:b('合订本 · ','Book · ')+book,value:'book:'+book});
        const controls=c.createDiv({cls:'an-knowledge-row'});
        const save=action(controls,b('注册符号','Register symbol'),()=>{
            const r=choices[Number(defs.value)],value=cleanTex(tex.value);
            if(!r?.id||!value||!meaning.value.trim()||/[\n\r$]/.test(value)||value.length>300||meaning.value.length>500){new Notice(b('请选择定义并填写单个公式及含义。','Choose a definition and enter a symbol and meaning.'));return;}
            const book=scope.value.startsWith('book:')?scope.value.slice(5):undefined;
            if(book&&!books.get(book)?.has(r.path)){new Notice(b('定义不在该合订本内。','This definition is outside the selected book.'));return;}
            const next:SymbolBinding={tex:value,meaning:meaning.value.trim(),path:r.path,block:r.id,scope:book?'book':scope.value as SymbolBinding['scope'],book};
            const all=k.entries.filter(i=>!(i.tex===next.tex&&i.path===next.path&&i.block===next.block&&i.scope===next.scope&&i.book===next.book));
            all.push(next);this.save(all);
        },'mod-cta');
        save.disabled=!choices.length;
        const local=c.createEl('label',{cls:'an-knowledge-row'});
        const flag=local.createEl('input',{type:'checkbox'});local.createSpan({text:b('仅列出当前笔记可用的符号','Show only symbols available here')});
        const table=c.createDiv();
        const visible=()=>flag.checked?applicable(k.entries,path,books):k.entries;
        const draw=()=>{
            table.empty();
            for(const item of visible()){
                const row=table.createDiv({cls:'an-knowledge-row'});
                try{row.appendChild(renderMath(item.tex,false));}catch{row.createSpan({text:item.tex});}
                row.createSpan({text:item.meaning});
                const target=p.graph?.notes.get(item.path)?.blocks.get(item.block);
                const rec=target?.key==='def'?target:null;
                const jump=action(row,rec?location(rec):b('定义失效','Missing definition'),()=>{if(rec){this.close();void p.openRecord(rec);}});
                jump.disabled=!rec;
                action(row,b('移除','Remove'),()=>this.save(k.entries.filter(x=>x!==item)));
            }
            void finishRenderMath();
        };
        action(controls,b('新建符号表笔记','Create symbol note'),()=>{
            if(!visible().length)return;
            const body=symbolMarkdown(visible(),[b('符号','Symbol'),b('含义','Meaning'),b('定义','Definition')]);
            void this.app.vault.create('Symbols-'+Date.now()+'.md',body).then(f=>{this.close();return this.app.workspace.getLeaf('tab').openFile(f);}).catch(e=>p.fail(b('创建符号表','Create symbols'),e));
        });
        flag.onchange=draw;draw();
    }
    save(items:SymbolBinding[]){
        this.k.p.settings.symbolBindings=JSON.stringify(items);
        this.k.rebuild();void this.k.p.saveSettings();this.onOpen();
    }
    onClose(){this.contentEl.empty();}
}
