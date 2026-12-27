import { Modal, Notice, renderMath, finishRenderMath, Setting } from 'obsidian';
import { language } from '../i18n';
import type AcademicNotes from '../main';
import { typography, typographyValues, defaults } from '../typography/preferences';
const b=(zh:string,en:string)=>language()==='zh'?zh:en;
export class TypographyModal extends Modal {
    constructor(private p:AcademicNotes) {super(p.app);}
    onOpen(){this.display(this.p.settings.typography);}
    display(raw:string){
        const c=this.contentEl; c.empty();
        this.titleEl.setText(b('正文与数学排版','Text and math typography'));
        const data=typography(raw);
        const preview=c.createDiv({cls:'an-type-sample'});
        const before=preview.createSpan({text:'设'}), math=preview.createSpan();
        math.appendChild(renderMath('f(x)=x^2+1',false));
        preview.createSpan({text:'，则函数'});const word=preview.createSpan({text:'Taylor'});
        preview.createSpan({text:'展开的余项为零。'});
        preview.createEl('br');preview.createSpan({text:'The same spacing applies to inline math throughout a proof.'});
        void finishRenderMath();
        const draw=()=>{
            const values=typographyValues(JSON.stringify(data));
            preview.style.fontFamily=values['--an-prose-font']||'var(--font-text)';
            preview.style.lineHeight=String(data.leading||'var(--line-height-normal)');
            math.style.fontSize=data.scale+'%';before.style.marginInlineEnd=data.gap+'em'; word.style.marginInline=data.mixed+'em';
        };
        for(const [key,name] of [['latin',b('英文字体','Latin font')],['cjk',b('中文字体','CJK font')]] as const)
            new Setting(c).setName(name).addText(input=>input.setPlaceholder(b('留空跟随外观','Use app font')).setValue(data[key]).onChange(v=>{data[key]=v.trim();draw();}));
        new Setting(c).setName(b('正文行高','Line height')).addDropdown(d=>{
            d.addOption('0',b('跟随主题','Use theme'));
            for(let i=24;i<=52;i++)d.addOption(String(i/20),(i/20).toFixed(2)+' ×');
            d.setValue(String(data.leading)).onChange(value=>{data.leading=Number(value);draw();});
        });
        for(const [key,name,min,max,step] of [
            ['scale',b('行内公式缩放 (%)','Inline math scale (%)'),75,130,1],
            ['gap',b('中文与公式间距 (em)','CJK to math (em)'),0,.6,.01],
            ['mixed',b('中英文间距 (em)','CJK to Latin (em)'),0,.5,.01]
        ] as const){
            const row=new Setting(c).setName(name);
            row.addSlider(slider=>slider.setLimits(min,max,step).setValue(data[key]).onChange(v=>{
                data[key]=v;draw();
            }));
        }
        draw();
        new Setting(c).addButton(btn=>btn.setButtonText(b('恢复默认','Reset')).onClick(()=>this.display(JSON.stringify(defaults))))
            .addButton(btn=>btn.setCta().setButtonText(b('应用','Apply')).onClick(async()=>{
                const next=JSON.stringify(data),clean=typography(next);
                if(clean.latin!==data.latin||clean.cjk!==data.cjk){new Notice(b('请填写单个字体名称','Use one font name per field'));return;}
                this.p.settings.typography=next;await this.p.saveSettings();this.close();
            }));
    }
    onClose(){this.contentEl.empty();}
}
