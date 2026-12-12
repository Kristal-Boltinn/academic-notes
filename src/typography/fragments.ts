/** Keep the original MathJax shell on the first line. Move complete atoms,
 * including listeners and glyph IDs, into shallow continuation shells. */
export function splitFormula(first: HTMLElement, boundaries: number[]) {
    const math = first.querySelector<HTMLElement>('mjx-math')!;
    const breaks = [...math.querySelectorAll(':scope > mjx-break')];
    if (boundaries.some((n, i) => !breaks[n - 1] || i > 0 && n <= boundaries[i - 1])) {
        throw new Error('MathJax break changed during layout');
    }
    const result = [first];
    // Work backwards so even a multi-line formula moves each atom only once.
    for (let index = boundaries.length - 1; index >= 0; index--) {
        const start = breaks[boundaries[index] - 1];
        let part = math.cloneNode(false) as HTMLElement;
        part.removeAttribute('id');
        const body = part;
        for (let ancestor = math.parentElement; ancestor; ancestor = ancestor.parentElement) {
            const shell = ancestor.cloneNode(false) as HTMLElement;
            shell.removeAttribute('id');
            shell.appendChild(part);
            part = shell;
            if (ancestor === first) break;
        }
        part.classList.add('an-kp-continuation');
        while (math.lastChild && math.lastChild !== start) body.prepend(math.lastChild);
        body.prepend(start);
        result[index + 1] = part;
    }
    return result;
}

/** Also works after serialization into a print snapshot without a WeakMap. */
export function joinFormulas(p: HTMLElement) {
    const parts = p.querySelectorAll<HTMLElement>('.an-kp-line .an-kp-continuation');
    if (!parts.length) return;
    let previous: Element | null = null;
    for (const math of p.querySelectorAll('.an-kp-line mjx-container > mjx-math')) {
        const shell = math.closest('.an-kp-continuation');
        if (shell && previous) {
            previous.append(...math.childNodes);
            shell.remove();
        } else previous = math;
    }
}
