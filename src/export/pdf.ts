import { t } from '../i18n';
import { Platform } from 'obsidian';
import { prepareMediaForPrint } from './pagination';
import { paginationRisks, reviewMarkers, type Publication } from './publication';
import { createFloatLayout, normalizeFloatOptions } from './floats';
import typographySource from 'academic-typography-client';
import type { layoutParagraphs } from '../typography/dom';
import type { BrowserWindow as ElectronWindow, BrowserWindowConstructorOptions } from 'electron';
import { finishPdf, measurePdf, type ExportMeta } from './pdf-postprocess';
type WindowConstructor = new (options: BrowserWindowConstructorOptions) => ElectronWindow;
const floatFallbackMessage = (reason: string) => reason === 'round-limit' ? t('超过最大调整次数，保留留白。') : ['final-validation','calibration-limit'].includes(reason) ? t('目录校准后图片边界改变，保留留白。') : t('图片测量信息不足，保留留白。');
// Only this small, fixed shell uses a data URL. The full snapshot stays in a Blob,
// avoiding Chromium's URL length limit and any filesystem access by the plugin.
const PRINT_CSP = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline' data:; font-src data:; script-src 'none'; base-uri 'none'; form-action 'none'";
const PRINT_POLICY = '<meta http-equiv="Content-Security-Policy" content="' + PRINT_CSP + '">';
const PRINT_SHELL = 'data:text/html;charset=utf-8,' + encodeURIComponent(
    '<!doctype html><meta charset="utf-8">' + PRINT_POLICY);
function nativeWindow(): WindowConstructor {
    if (!Platform.isDesktopApp)
        throw new Error(t('PDF 导出仅在 Obsidian 桌面版可用。'));
    // Obsidian exposes Electron's main-process API through its remote bridge.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, no-undef -- Guarded desktop-only module; mobile must never load Electron.
    const electron = require('electron') as { remote?: { BrowserWindow?: WindowConstructor } };
    // eslint-disable-next-line @typescript-eslint/no-require-imports, no-undef -- Obsidian desktop exposes either electron.remote or this bridge.
    const remote = electron.remote || require('@electron/remote') as { BrowserWindow?: WindowConstructor };
    if (typeof remote?.BrowserWindow !== 'function')
        throw new Error(t("当前 Obsidian 未提供 Electron PDF 接口，请更新桌面安装程序。"));
    return remote.BrowserWindow;
}
export function pdfAvailability() {
    try {
        nativeWindow();
        return { interfaceAvailable: true, verification: 'interface-only', engine: 'Electron printToPDF', note: t("仅确认 Electron 接口存在，不代表实际导出已通过；请查看 lastPdfExport 和 errors。") };
    }
    catch (error) {
        return { interfaceAvailable: false, verification: 'interface-only', error: String(error) };
    }
}
/** Only called with an internally generated snapshot. No document scripts or network are enabled. */
export async function exportPdf(html: string, log: (line: string) => void = () => { }, signal?: AbortSignal, Window: WindowConstructor = nativeWindow(), figureOptions: Publication & { mode?: string; maxRounds?: number; kp?: boolean } = {}) {
    if (signal?.aborted)
        throw new Error(t("导出已取消。"));
    // Enforce the policy before any snapshot resources are parsed. Blob
    // navigations must not rely on inheriting their creator document's CSP.
    const documentHtml = html.replace(/<head>/i, '<head>' + PRINT_POLICY);
    if (documentHtml === html)
        throw new Error(t("打印快照缺少 HTML head，无法设置安全策略。"));
    const win = new Window({
        show: false, width: 1000, height: 800, autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: false, contextIsolation: true, sandbox: true,
            backgroundThrottling: false, partition: 'academic-notes-' + crypto.randomUUID()
        }
    });
    let timedOut = false;
    const close = () => { if (!win.isDestroyed())
        win.destroy(); };
    const timer = window.setTimeout(() => { timedOut = true; close(); }, 240000);
    signal?.addEventListener('abort', close, { once: true });
    try {
        const wc = win.webContents;
        wc.session.webRequest.onBeforeRequest((details, callback) => {
            callback({ cancel: !/^(data:|blob:|about:blank$)/.test(details.url) });
        });
        wc.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        wc.session.setPermissionCheckHandler(() => false);
        wc.setWindowOpenHandler(() => ({ action: 'deny' }));
        wc.on('will-navigate', event => event.preventDefault());
        wc.on('will-attach-webview', event => event.preventDefault());
        try {
            log(t('正在加载内存打印快照（{0} 字节）…', new TextEncoder().encode(html).byteLength));
            await win.loadURL(PRINT_SHELL);
            // JSON serialization keeps document text out of executable code.
            // The Blob is created and consumed inside the sandboxed window.
            const documentUrl = await wc.executeJavaScript(
                `URL.createObjectURL(new Blob([${JSON.stringify(documentHtml)}], {type: 'text/html;charset=utf-8'}))`) as string;
            if (!documentUrl.startsWith('blob:'))
                throw new Error('Invalid print snapshot URL');
            await win.loadURL(documentUrl);
        }
        catch (error) {
            // Keep local paths and document contents out of the public-facing error.
            const code = (error as {
                code?: string;
            }).code || 'unknown';
            throw new Error(t("Electron 打印窗口加载失败：") + code);
        }
        const meta = await wc.executeJavaScript(`JSON.parse(document.getElementById('phb-meta').textContent)`) as ExportMeta;
        if (!meta.prepared || !meta.entries?.length)
            throw new Error(t("快照缺少已解析的标题与目录信息。"));
        const printMessages = { image: t('图片无法加载：'), math: t('公式渲染错误。'), font: t('快照字体加载失败。') };
        await wc.executeJavaScript(`(${preparePrint.toString()})(${JSON.stringify(printMessages)})`);
        const mediaPagination = await wc.executeJavaScript(`(${prepareMediaForPrint.toString()})()`) as ReturnType<typeof prepareMediaForPrint>;
        let paragraphLayout: ReturnType<typeof layoutParagraphs> | undefined;
        if (figureOptions.kp) {
            // Only bundled plugin code runs here; snapshot scripts remain blocked.
            await wc.executeJavaScript(typographySource);
            paragraphLayout = await wc.executeJavaScript("AcademicParagraphLayout.layoutParagraphs(document.getElementById('phb-document'))") as ReturnType<typeof layoutParagraphs>;
            await wc.executeJavaScript(`(${refreshCalloutPrintSizes.toString()})()`);
            log(t('段落排版：{0} 段完成，{1} 段回退。', paragraphLayout.processed, paragraphLayout.fallback));
        }
        const dark = Boolean(await wc.executeJavaScript(`document.body.classList.contains('theme-dark')`));
        const options = {
            pageSize: 'A4' as const, printBackground: true, preferCSSPageSize: true,
            displayHeaderFooter: figureOptions.footer!=='off', headerTemplate: '<span></span>',
            footerTemplate: `<div style="width:100%;text-align:center;font:8px Arial;color:${dark ? '#bbb' : '#666'}">` +
                '<span class="pageNumber"></span>'+(figureOptions.footer==='number'?'':' / <span class="totalPages"></span>')+'</div>',
            margins: { top: 18 / 25.4, right: 18 / 25.4, bottom: 20 / 25.4, left: 18 / 25.4 },
            scale: 1
        };
        const floatOptions = normalizeFloatOptions(figureOptions.mode, figureOptions.maxRounds);
        let floatReport = { mode: floatOptions.mode, attempts: 0, shrunk: 0, moved: 0, skipped: 0, fallback: '' };
        if (floatOptions.mode !== 'off') {
            await wc.executeJavaScript(`globalThis.__academicFloat = (${createFloatLayout.toString()})(${JSON.stringify(floatOptions)}); void 0`);
            for (let round = 0; round <= floatOptions.maxRounds + 2; round++) {
                if (signal?.aborted) throw new Error(t('导出已取消。'));
                const trial = await wc.printToPDF(options), positions = (await measurePdf(trial)).positions;
                const step = await wc.executeJavaScript(`globalThis.__academicFloat.step(${JSON.stringify(positions)})`) as ReturnType<ReturnType<typeof createFloatLayout>['step']>;
                floatReport = step.report;
                if (!step.changed) break;
                if (round === floatOptions.maxRounds + 2) {
                    const reset = await wc.executeJavaScript("globalThis.__academicFloat.rollback('round-limit')") as ReturnType<ReturnType<typeof createFloatLayout>['rollback']>;
                    floatReport = reset.report; break;
                }
                log(t('图片排版实验：第 {0} 次调整', floatReport.attempts));
            }
            if (floatReport.fallback) log(t('图片排版实验已回退：') + floatFallbackMessage(floatReport.fallback));
        }
        const markers=figureOptions.review?await wc.executeJavaScript(`(${reviewMarkers.toString()})()`) as ReturnType<typeof reviewMarkers>:[];
        const destinations=[...meta.entries,...(meta.mediaEntries??[])];
        let finalBytes: Uint8Array | undefined;
        let measured: Awaited<ReturnType<typeof measurePdf>> | undefined;
        let iterations = 0;
        for (let pass = 0; pass < 2; pass++) {
            let previous = '';
            for (iterations = 1; iterations <= 6; iterations++) {
                if (signal?.aborted)
                    throw new Error(t("导出已取消。"));
                log(t('打印并校准目录：第 {0} 轮', iterations));
                finalBytes = await wc.printToPDF(options);
                measured = await measurePdf(finalBytes);
                for (const entry of destinations)
                    if (!measured.positions[entry.id])
                        throw new Error(t("无法定位 PDF 标题：") + entry.title);
                const signature = JSON.stringify([measured.pages, destinations.map(e => measured!.positions[e.id].page)]);
                if (signature === previous)
                    break;
                const positions = JSON.stringify(measured.positions);
                await wc.executeJavaScript(`((positions) => {
        document.querySelectorAll('[data-phb-page]').forEach(el => {
          const position = positions[el.dataset.phbPage];
          if (!position) throw new Error('Missing printed destination');
          el.textContent = String(position.page + 1);
        });
      })(${positions})`);
                previous = signature;
            }
            const calibrationFailed = iterations > 6 || !finalBytes || !measured;
            if (pass === 0 && floatOptions.mode !== 'off' && (calibrationFailed || !(await wc.executeJavaScript(`globalThis.__academicFloat.validate(${JSON.stringify(measured!.positions)})`) as boolean))) {
                const reason = calibrationFailed ? 'calibration-limit' : 'final-validation';
                const reset = await wc.executeJavaScript(`globalThis.__academicFloat.rollback(${JSON.stringify(reason)})`) as ReturnType<ReturnType<typeof createFloatLayout>['rollback']>;
                floatReport = reset.report;
                log(t('图片排版实验已回退：') + floatFallbackMessage(floatReport.fallback)); continue;
            }
            if (calibrationFailed) throw new Error(t("6 轮后目录页码仍未稳定，请调整目录标题或字体。"));
            break;
        }
        // Remove probe annotations from the measured PDF itself, avoiding a divergent final reprint.
        const finished = await finishPdf(finalBytes!, meta, measured!.positions);
        const overflow = await wc.executeJavaScript(`(${findOverflow.toString()})()`) as ReturnType<typeof findOverflow>;
        return {
            bytes: finished.bytes,
            report: {
                ...finished.stats, iterations, engine: 'Electron printToPDF', warnings: meta.warnings || [],
                horizontalOverflow: overflow, mediaPagination, figureLayout: floatReport, paragraphLayout,
                paginationRisks:paginationRisks(markers,measured!.positions),
                mediaEntries:(meta.mediaEntries??[]).map(e=>({...e,printedPage:measured!.positions[e.id].page+1})),
                entries: meta.entries.map(e => ({ ...e, ...measured!.positions[e.id], printedPage: measured!.positions[e.id].page + 1 }))
            }
        };
    }
    catch (error) {
        if (timedOut)
            throw new Error(t("PDF 导出超过 4 分钟，窗口已关闭。"));
        if (signal?.aborted)
            throw new Error(t("导出已取消。"));
        throw error;
    }
    finally {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', close);
        close();
    }
}
// This function is serialized into the isolated print window; keep it self-contained.
async function preparePrint(messages: { image: string; math: string; font: string }) {
    await document.fonts.ready;
    await Promise.all([...document.images].map(async (img) => {
        try {
            await img.decode();
        }
        catch {
            throw new Error(messages.image + img.alt);
        }
    }));
    if (document.querySelector('[data-mml-node="merror"],mjx-merror'))
        throw new Error(messages.math);
    if ([...document.fonts].some(font => font.status === 'error'))
        throw new Error(messages.font);
    document.querySelectorAll<HTMLElement>('.callout:not(.an-media),.an-algorithm-fence').forEach(box => {
        // Plain proof/remark paragraphs need no floating-title padding. They can
        // span pages naturally, with the QED attached only to the proof ending.
        if (['proof', 'pf', 'remark', 'rem', 'rmk'].includes(box.dataset.callout || ''))
            return;
        // Runs serialized in isolated Chromium, without Obsidian DOM helpers.
        const wrapper = document.createElement('div');
        wrapper.className = 'phb-callout-wrap';
        box.before(wrapper);
        wrapper.appendChild(box);
        const height = box.getBoundingClientRect().height;
        wrapper.dataset.phbKeep = box.dataset.phbKeep = String(height < 390);
        box.dataset.phbLong = String(height > 870);
    });
    document.querySelectorAll<SVGElement>('mjx-container > svg').forEach(svg => {
        const block = svg.closest('.callout-content,p,li,td,.phb-chapter');
        const available = block?.clientWidth ?? 0, bounds = svg.getBoundingClientRect();
        if (available > 0 && bounds.width > available + 1) {
            svg.style.width = available + 'px';
            svg.style.height = bounds.height * available / bounds.width + 'px';
        }
    });
    document.documentElement.style.setProperty('--phb-page-background', getComputedStyle(document.body).backgroundColor);
}
function findOverflow() {
    const main = document.getElementById('phb-document')!.getBoundingClientRect();
    return [...document.querySelectorAll<HTMLElement>('.callout,.phb-toc,p,table,img,mjx-container,.an-kp-line')].filter(el => {
        if (el.closest('svg') || el.parentElement?.closest('mjx-container'))
            return false;
        const r = el.getBoundingClientRect();
        return r.width && (r.right > main.right + 2 || r.left < main.left - 2 || el.clientWidth>0&&el.scrollWidth>el.clientWidth+2);
    }).map(el => ({ tag: el.tagName, text: el.textContent?.trim().slice(0, 90) }));
}
// Recheck keep-together thresholds after optional paragraph reflow changes height.
function refreshCalloutPrintSizes() {
    document.querySelectorAll<HTMLElement>('.phb-callout-wrap > :is(.callout,.an-algorithm-fence)').forEach(box => {
        const height = box.getBoundingClientRect().height;
        box.parentElement!.dataset.phbKeep = box.dataset.phbKeep = String(height < 390);
        box.dataset.phbLong = String(height > 870);
    });
}
