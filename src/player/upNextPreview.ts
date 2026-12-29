// The video shrinks into the top corner opposite Up Next's text column, so a right-to-left layout puts it on the left.
const INSET = 88;

/** The TV page the preview is laid out on. */
export const UP_NEXT_SCREEN = { width: 1920, height: 1080 } as const;

export const UP_NEXT_PREVIEW = { top: INSET, width: 640, height: 360 } as const;

/** The preview's left edge on a screen `screenWidth` wide. */
export function upNextPreviewLeft(screenWidth: number, rightToLeft: boolean): number {
    return rightToLeft ? INSET : screenWidth - INSET - UP_NEXT_PREVIEW.width;
}
