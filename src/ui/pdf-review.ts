import { Modal, type App } from 'obsidian';
import type { exportPdf } from '../export/pdf';
import { language } from '../i18n';

export function reviewPdf(app:App,report:Awaited<ReturnType<typeof exportPdf>>['report'],signal:AbortSignal) {
    const b=(z:string,e:string)=>language()==='zh'?z:e;
    return new Promise<boolean>(resolve=>{
        const modal=new Modal(app);
        const close=()=>modal.close();
        modal.titleEl.setText(b('保存前检查','Review before saving'));
        const c=modal.contentEl;
        c.createEl('p',{text:report.pages+b(' 页 · ',' pages · ')+report.validInternalLinks+b(' 个内部链接',' internal links')});
        const messages=[...report.warnings,
            ...report.horizontalOverflow.map(o=>b('可能超宽','Potential overflow')+' · '+o.tag+' '+(o.text||'')),
            ...report.paginationRisks.map(o=>(o.type==='gap'?b('页尾留白较大','Large gap'):b('标题可能单独跨页','Possible orphan title'))+' · p. '+o.page+' · '+o.name)];
        if(report.mediaPagination.oversized)messages.push(b('超出单页高度的图组','Oversized figures')+' · '+report.mediaPagination.oversized);
        if(report.figureLayout.fallback)messages.push(b('图片调整回退','Figure fallback')+' · '+report.figureLayout.fallback);
        c.createEl('p',{text:messages.length?b('请复核以下提示，仍可保存。','Check these notices before saving.') :b('未发现明显的排版问题。','No obvious layout issues detected.')});
        for(const msg of messages.slice(0,80))c.createEl('p',{text:msg});
        if(messages.length>80)c.createEl('p',{text:b('仅显示前 80 项。','Showing the first 80 notices.')});
        c.createEl('button',{text:b('取消','Cancel')}).onclick=close;
        c.createEl('button',{text:b('保存 PDF','Save PDF'),cls:'mod-cta'}).onclick=()=>{resolve(true);close();};
        modal.onClose=()=>{signal.removeEventListener('abort',close);resolve(false);};
        if(signal.aborted){resolve(false);return;}
        signal.addEventListener('abort',close,{once:true});modal.open();
    });
}
