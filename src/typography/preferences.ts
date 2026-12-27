export interface Typography {
    latin: string;
    cjk: string;
    leading: number;
    scale: number;
    gap: number;
    mixed: number;
}
export const defaults: Typography = { latin:'',cjk:'',leading:0,scale:100,gap:.2,mixed:0 };
const font=(s:unknown)=>typeof s==='string' && /^[\p{L}\p{N} ._-]{1,80}$/u.test(s)?s.trim():'';
const number=(v:unknown,min:number,max:number,alt:number)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max?v:alt;
export function typography(raw:string):Typography {
    try {
        const data=JSON.parse(raw) as Partial<Typography>;
        return { latin:font(data.latin),cjk:font(data.cjk),leading:number(data.leading,1.2,2.6,0),scale:number(data.scale,75,130,100),
            gap:number(data.gap,0,.6,.2),mixed:number(data.mixed,0,.5,0) };
    } catch {return {...defaults};}
}
export function typographyValues(raw:string) {
    const style=typography(raw),values:Record<string,string>={};
    const fonts=[style.latin,style.cjk].filter(Boolean);
    if(fonts.length)values['--an-prose-font']=[...fonts.map(f=>'"'+f+'"'),'var(--font-text, serif)'].join(', ');
    if(style.leading)values['--an-prose-height']=String(style.leading);
    if(style.scale!==100)values['--an-math-size']=style.scale+'%';
    if(style.gap!==.2)values['--an-math-gap']=String(style.gap);
    if(style.mixed)values['--an-mixed-gap']=String(style.mixed);
    return values;
}
export function gapSettings(style:CSSStyleDeclaration) {
    return {gap:number(parseFloat(style.getPropertyValue('--an-math-gap')),0,.6,.2),mixed:number(parseFloat(style.getPropertyValue('--an-mixed-gap')),0,.5,0)};
}
