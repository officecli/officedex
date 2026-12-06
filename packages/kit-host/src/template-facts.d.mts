export function extractFacts(root: any): {
    version: number;
    pageCount: number;
    canvas: {
        widthPt: number;
        heightPt: number;
    };
    theme: {
        colors: {};
        majorFont: string;
        minorFont: string;
    };
    palette: never[];
    fonts: never[];
    textCount: number;
    slides: never[];
    warnings: never[];
};
