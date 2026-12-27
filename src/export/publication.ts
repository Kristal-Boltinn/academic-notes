import type { Position } from './pdf-postprocess';

export interface Publication {
    header?: string;
    footer?: string;
    duplex?: boolean;
    review?: boolean;
}
export function printRules(opts:Publication,title:string,chapters:string[]){
    // Escaping each code point keeps note text out of the CSS grammar.
    const quoted=(s:string)=>'"'+Array.from(s.replace(/\s+/g,' ').trim()).slice(0,76).map(c=>'\\'+c.codePointAt(0)!.toString(16)+' ').join('')+'"';
    const top=(text:string)=>'@top-center {content:'+quoted(text)+';font:9pt sans-serif;color:#666;}';
    const css:string[]=[];
    if(opts.duplex)css.push('@page:left{margin-left:14mm;margin-right:22mm}@page:right{margin-left:22mm;margin-right:14mm}');
    if(opts.header==='title')css.push('@page{'+top(title)+'}');
    if(opts.header==='chapter')chapters.forEach((name,i)=>{
        const page='anChapter'+(i+1);
        css.push('#phb-document > #phb-c'+(i+1)+'{page:'+page+'}@page '+page+'{'+top(name||title)+'}');
    });
    return css.length?'@media print{'+css.join('\n')+'}':'';
}

// Runs after layout inside the isolated print window. Out-of-flow probes
// measure actual page boundaries, without inserting characters into text.
export function reviewMarkers(){
    const root=document.querySelector('#phb-document')!;
    let id=0;
    function probe(node:HTMLElement,end=false){
        if(getComputedStyle(node).position==='static')node.classList.add('an-probe-host');
        const link=document.createElement('a');
        const key='review-'+(++id);
        link.className='phb-probe';link.href='https://phb-anchor.invalid/'+key;link.textContent='.';
        if(end)link.classList.add('an-probe-end');
        node.appendChild(link);
        return key;
    }
    const result:{start:string;end:string;body?:string;name:string;chapter:number;forced:boolean}[]=[];
    for(const [i,ch] of [...root.querySelectorAll('.phb-chapter')].entries()){
        for(const element of ch.children){
            if(result.length>=1800)return result;
            const el=element as HTMLElement;
            if(!el.matches('div,p,section,table,pre,h1,h2,h3,h4,h5,h6,blockquote')||!el.offsetHeight||el.matches('table,.phb-toc,.math-block'))continue;
            const box=el.matches('.callout')?el:el.querySelector<HTMLElement>(':scope > .callout');
            const title=box?.querySelector<HTMLElement>(':scope > .callout-title');
            const first=box?.querySelector<HTMLElement>(':scope > .callout-content > p > .an-kp-line:first-child');
            const item=title||el;
            const name=(item.textContent||'').trim().slice(0,50);
            const last=el.querySelector<HTMLElement>(':scope > .an-kp-line:last-child');
            result.push({name,chapter:i,forced:getComputedStyle(el).breakBefore==='page',start:probe(item),
                end:probe(last||el,true),body:first?probe(first):undefined});
        }
    }
    return result;
}
export function paginationRisks(markers:ReturnType<typeof reviewMarkers>,positions:Record<string,Position>) {
    const risks:{type:'gap'|'title';page:number;name:string}[]=[];
    for(const [i,item] of markers.entries()){
        const start=positions[item.start],body=item.body?positions[item.body]:null;
        if(start&&body&&body.page>start.page)risks.push({type:'title',page:start.page+1,name:item.name});
        const prev=markers[i-1],end=prev&&positions[prev.end];
        // A4 points measured from the bottom. Ignore chapter breaks.
        if(start&&end&&prev.chapter===item.chapter&&!item.forced&&start.page>end.page&&end.y>270)
            risks.push({type:'gap',page:end.page+1,name:item.name});
    }
    return risks;
}
