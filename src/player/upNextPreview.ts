// The video shrinks into the top corner opposite Up Next's text column, so a right-to-left layout puts it on the left.
const INSET = 88;

/** The TV page the preview is laid out on. */
export const UP_NEXT_SCREEN = { width: 1920, height: 1080 } as const;

export const UP_NEXT_PREVIEW = { top: INSET, width: 480, height: 270 } as const;

/** The preview's left edge on a screen `screenWidth` wide. */
export function upNextPreviewLeft(screenWidth: number, rightToLeft: boolean): number {
    return rightToLeft ? INSET : screenWidth - INSET - UP_NEXT_PREVIEW.width;
}

const CORNER = 20;

/** The page around the video at `left`, as a clip-path with a rounded hole. A polygon, since Chromium before 88 has no clip-path: path(). */
export function upNextPreviewClip(left: number): string {
    const { width, height } = UP_NEXT_SCREEN;
    const { top } = UP_NEXT_PREVIEW;
    const right = left + UP_NEXT_PREVIEW.width;
    const bottom = top + UP_NEXT_PREVIEW.height;
    const corner = (x: number, y: number, from: number): string[] => Array.from({ length: 7 }, (_, step) => {
        const angle = (from + step * 15) * Math.PI / 180;
        return `${(x + CORNER * Math.cos(angle)).toFixed(1)}px ${(y + CORNER * Math.sin(angle)).toFixed(1)}px`;
    });
    const hole = [
        ...corner(left + CORNER, top + CORNER, 180), ...corner(right - CORNER, top + CORNER, 270),
        ...corner(right - CORNER, bottom - CORNER, 0), ...corner(left + CORNER, bottom - CORNER, 90),
    ];
    const page = ["0px 0px", `${width}px 0px`, `${width}px ${height}px`, `0px ${height}px`, "0px 0px"];
    return `polygon(evenodd, ${[...page, ...hole, hole[0]].join(", ")})`;
}
