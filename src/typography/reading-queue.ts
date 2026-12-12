import { editorIdleScheduler } from '../rendering/editor-dom';
import type { FormulaCache } from './inline';

// Obsidian installs a reading postprocessor per section. Share the scroll
// listeners, frame budget and font invalidations across the whole document.
interface ReadingQueue {
    readonly cache: FormulaCache;
    add: (job: () => void) => void;
    subscribe: (refresh: () => void) => void;
    remove: (job: () => void, refresh: () => void) => void;
}
const queues = new WeakMap<Document, ReadingQueue>();

export function readingQueue(doc: Document): ReadingQueue {
    const existing = queues.get(doc);
    if (existing) return existing;
    const win = doc.defaultView!;
    const pending = new Set<() => void>();
    const subscribers = new Set<() => void>();
    const cache: FormulaCache = new Map();
    let frame: number | undefined;
    const drain = () => {
        frame = undefined;
        if (!idle.isIdle()) return;
        const until = performance.now() + 5;
        for (const job of pending) {
            pending.delete(job);
            job();
            if (performance.now() >= until) break;
        }
        if (pending.size) frame = win.requestAnimationFrame(drain);
    };
    const idle = editorIdleScheduler(doc.body, () => {
        if (pending.size && frame === undefined) drain();
    }, 65);
    const invalidate = () => {
        cache.clear();
        for (const refresh of subscribers) refresh();
    };
    const theme = new MutationObserver(invalidate);
    theme.observe(doc.body, { attributes: true, attributeFilter: ['class', 'style'] });
    theme.observe(doc.head, { childList: true, characterData: true, subtree: true });
    doc.fonts.addEventListener('loadingdone', invalidate);
    const loaded = (event: Event) => { if ((event.target as Element)?.tagName === 'LINK') invalidate(); };
    doc.addEventListener('load', loaded, true);
    const queue: ReadingQueue = {
        cache,
        add(job) {
            if (!pending.size && frame === undefined) idle.schedule();
            pending.add(job);
        },
        subscribe(refresh) { subscribers.add(refresh); },
        remove(job, refresh) {
            pending.delete(job);
            subscribers.delete(refresh);
            if (subscribers.size) return;
            idle.dispose();
            if (frame !== undefined) win.cancelAnimationFrame(frame);
            theme.disconnect();
            doc.fonts.removeEventListener('loadingdone', invalidate);
            doc.removeEventListener('load', loaded, true);
            queues.delete(doc);
        }
    };
    queues.set(doc, queue);
    return queue;
}
