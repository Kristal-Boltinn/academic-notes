import Engine from './indexing/engine';
export const DEFAULTS = { ...Engine.DEFAULTS, tocDepth: 3, exportFolder: '_exports',
    proofTools: true, pendingProofs: '[]', excludedDependencies: '[]', symbolBindings: '[]',
    typography: '{}', pdfArtifacts: 'pdf', pdfHeader: 'off', pdfFooter: 'total', pdfDuplex: false, pdfLists: false, pdfReview: false,
    livePreview: true, referencePreview: true, referencePreviewRowOnly: true, maintainReferencePaths: true, referenceManualFirst: false, lightPalette: 'forest', darkPalette: 'radiation', neutralBody: false, hideMotif: false, customAppearance: '{}', customPalettes: '{}', paletteAppearance: '{}',
    captureTheme: true, openPdf: true, paragraphIndent: false, kpReading: false, kpLivePreview: false, kpPdf: false, pdfFloatMode: 'off', pdfFloatMaxRounds: 6, exportNumbering: 'chapter-section', excludedFolders: '', indexDelay: 450 };
export type AcademicSettingsData = typeof DEFAULTS;
