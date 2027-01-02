const PATHS = {
    star: "M12 2L15 8.5L22 9.4L17 14.4L18.2 21.5L12 18L5.8 21.5L7 14.4L2 9.4L9 8.5Z",
    "channel-list": "M3 5H3.5M8 5H22M3 12H3.5M8 12H22M3 19H3.5M8 19H22",
    "channel-collections": "M8 2H16M6 5H18M5 8H19Q21 8 21 10V20Q21 22 19 22H5Q3 22 3 20V10Q3 8 5 8Z",
    folder: "M2 7Q2 5 4 5H10L12 7H20Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18ZM2 10H22",
    guide: "M3 4H21V20H3ZM3 9H21M3 14H21M9 4V20M15 9V14",
    filter: "M1.5 6H22.5M4 12H20M7 18H17",
    search: "M10 2A8 8 0 1 0 10 18A8 8 0 1 0 10 2M16 16L22 22",
    pencil: "M4 16 16 4 20 8 8 20 3 21ZM13 7 17 11",
    checkmark: "M4 12 10 18 21 5",
    pin: "M9 3H20L17 6V11L20 14H4L7 11V6L4 3H9ZM12 14V22",
    retry: "M20 9A8.5 8.5 0 1 0 20 15M20 3V9H14",
    clock: "M12 2A10 10 0 1 1 12 22A10 10 0 1 1 12 2ZM12 6V12L16 14",
    monitor: "M4 3H20Q22 3 22 5V16Q22 18 20 18H4Q2 18 2 16V5Q2 3 4 3ZM12 18V22M8 22H16",
    film: "M4 3H20V21H4ZM8 3V21M16 3V21M4 8H8M4 16H8M16 8H20M16 16H20M8 12H16",
    ribbon: "M12 2 15 4 18.5 4.5 20 8 22 10 20 13.5 19.5 17 16 18.5 13 21 10 19 6.5 18.5 5 15 2 12 4 9 4.5 5.5 8 4ZM12 7A5 5 0 1 1 12 17A5 5 0 1 1 12 7Z",
    languages: "M2 5H14M8 2V5M4 5C5 11 8 14 12 16M12 5C11 10 7 14 2 17M14 22 19 11 24 22M16 18H22",
    building: "M3 21V7H11V21M11 3H21V21H1M15 7H17M15 11H17M15 15H17M6 11H8M6 15H8M6 19H8",
    shield: "M12 2C15 4 18 5 21 5V11C21 16 17 20 12 22C7 20 3 16 3 11V5C6 5 9 4 12 2Z",
    layout: "M4 5H20Q22 5 22 7V17Q22 19 20 19H4Q2 19 2 17V7Q2 5 4 5Z",
    globe: "M12 2A10 10 0 1 1 12 22A10 10 0 1 1 12 2ZM2 12H22M12 2C6 8 6 16 12 22C18 16 18 8 12 2Z",
    credits: "M9 3H7V9L4 12 7 15V21H9M15 3H17V9L20 12 17 15V21H15",
    qr: "M3 3H9V9H3ZM15 3H21V9H15ZM3 15H9V21H3ZM15 15H18V18H21V21H15ZM21 12H12V21",
    document: "M5 2H15L20 7V22H5ZM15 2V7H20M8 11H17M8 15H17M8 19H14",
    privacy: "M8 12V4A2 2 0 0 1 12 4V10A2 2 0 0 1 16 9V12A2 2 0 0 1 20 11V17C20 24 10 24 7 19L3 13A2 2 0 0 1 6 11L8 14Z",
    subtitles: "M3 4H21V18H8L3 22ZM6 9H10M14 9H18M6 13H10M14 13H18",
    diagnostics: "M3 12H7L10 4L14 20L17 12H21",
    "chevron-right": "M9 5 16 12 9 19",
    Recommended: "M10 5 12 11 18 13 12 15 10 21 8 15 2 13 8 11ZM19 2 20 5 23 6 20 7 19 10 18 7 15 6 18 5Z",
    Collections: "M2 8 12 3 22 8 12 13ZM2 13 12 18 22 13M2 18 12 23 22 18",
    Browse: "M3 3H9V9H3ZM15 3H21V9H15ZM3 15H9V21H3ZM15 15H21V21H15Z",
    movies: "M7 3H17M5 6H19M3 9H21V21H3ZM7 9V21M17 9V21M3 13H7M3 17H7M17 13H21M17 17H21M7 15H17",
    series: "M3 7H21V20H3ZM7 2 12 7 17 2",
    mixed: "M2 8 12 3 22 8 12 13ZM2 13 12 18 22 13M2 18 12 23 22 18",
    watchlist: "M6 3H18V22L12 18 6 22Z",
    favorites: "M12 21 3 12C-2 4 8 0 12 7 16 0 26 4 21 12Z",
    notifications: "M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M10 20a2 2 0 0 0 4 0",
    requests: "M3 3L22 12 3 21 7 12ZM7 12H22",
    audiobooks: "M5 3H19V21H5ZM5 17H19M9 7H15",
    "watch-party": "M12 3A3.5 3.5 0 1 1 12 10 3.5 3.5 0 0 1 12 3ZM5 8A2.5 2.5 0 1 1 5 13 2.5 2.5 0 0 1 5 8ZM19 8A2.5 2.5 0 1 1 19 13 2.5 2.5 0 0 1 19 8ZM6 21V19C6 14 18 14 18 19V21M1 20V18C1 15 4 14 6 14.5M23 20V18C23 15 20 14 18 14.5",
    music: "M9 18V4L21 2V16M9 7L21 5M9 18A3 3 0 1 1 6 15M21 16A3 3 0 1 1 18 13",
    history: "M4 6A9 9 0 1 1 3 14M3 3V9H9M12 6V12L16 15",
    "switch-profile": "M8 3A4 4 0 1 1 8 11 4 4 0 0 1 8 3ZM1 22V18C1 12 15 12 15 18V22M18 4A4 4 0 0 1 18 12M19 15C23 15 23 19 23 22",
    settings: "M12 3 15 7 20 6 21 12 20 18 15 17 12 21 9 17 4 18 3 12 4 6 9 7ZM12 8A4 4 0 1 1 12 16 4 4 0 0 1 12 8Z",
    "switch-server": "M3 3H21V10H3ZM3 14H21V21H3ZM7 6H8M7 17H8",
    signout: "M10 3H3V21H10M8 12H22M17 7 22 12 17 17",
    reset: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5",
    xmark: "M5 5 19 19M19 5 5 19",
    "xmark-circle": "M12 2A10 10 0 1 1 12 22A10 10 0 1 1 12 2ZM9 9 15 15M15 9 9 15",
} as const;

/**
 * Apple's top-bar menus draw filled SF Symbols at 20 pt semibold in a 30 pt frame (silo-apple 7e478b2
 * `tvOS/Navigation/TVTopMenuBar.swift:1034-1037`, `:1061-1063`, `:1183-1200`; `Components/ProfileMenuRow.swift:51`).
 * These are original filled drawings in the same 24-unit box as the line icons, sized to each symbol's measured ink;
 * a glyph wider or taller than the box overruns it as Apple's does. Change Account keeps Apple's outlined circle, so it
 * adds a stroked part; Watch Party and Sign Out are Apple's outline symbols traced at the same size.
 */
const FILLED: Readonly<Record<string, { readonly fill: string; readonly stroke?: string; readonly strokeWidth?: number }>> = {
    "star.fill": { fill: PATHS.star },
    // Filled Settings symbols. The rectangles and people extend past their square frame.
    "settings-appearance": { fill: "M-3 4Q-3 2 0 2H12Q14 2 14 4V10H-3ZM-3 13H11V20Q11 22 9 22H0Q-3 22-3 20ZM14 12H16V6Q16 4 18 4H25Q27 4 27 6V19Q27 21 25 21H16Q14 21 14 19Z" },
    "settings-play": { fill: "M5 4Q5 1 8 2.7L22 10.5Q24 12 22 13.5L8 21.3Q5 23 5 20Z" },
    "settings-subtitles": { fill: "M0 5Q0 2 4 2H20Q24 2 24 5V16Q24 19 20 19H11L6 23Q5 24 5 22V19H4Q0 19 0 16ZM4 8V10H10V8ZM12 8V10H20V8ZM4 12V14H13V12ZM15 12V14H20V12Z" },
    "settings-warning": { fill: "M10.3 3.4Q12 .5 13.7 3.4L22.5 19Q24 22 20.8 22H3.2Q0 22 1.5 19ZM10.8 9A1.2 1.2 0 0 1 13.2 9L13 15H11ZM10.7 18A1.3 1.3 0 1 0 13.3 18A1.3 1.3 0 1 0 10.7 18Z" },
    "settings-info": { fill: "M.5 12A11.5 11.5 0 1 1 23.5 12A11.5 11.5 0 1 1 .5 12ZM10 6.5A2 2 0 1 0 14 6.5A2 2 0 1 0 10 6.5ZM9 10V12H10.6V17H9V19H15.5V17H13.5V10Z" },
    // speaker.wave.2.fill
    volume: { fill: "M3 9H7L12 4Q13 3 13 5V19Q13 21 12 20L7 15H3Q2 15 2 14V10Q2 9 3 9Z", stroke: "M16 8A6 6 0 0 1 16 16M19 5A10 10 0 0 1 19 19", strokeWidth: 2.5 },
    // person.2.fill
    "switch-profile": { fill: "M4.2 2.1A4.3 4.3 0 1 1 4.2 10.7 4.3 4.3 0 0 1 4.2 2.1ZM18.5 .8A5.3 5.3 0 1 1 18.5 11.4 5.3 5.3 0 0 1 18.5 .8ZM-3.7 20.2C-3.7 16.3 0 13.2 4.2 13.2C6.2 13.2 8 13.8 9.4 14.9C7.8 16.6 6.9 18.4 6.9 20.2V22.2H-1.7Q-3.7 22.2 -3.7 20.2ZM8.3 20.2C8.3 16 13 12.7 18 12.7S27.7 16 27.7 20.2Q27.7 22.2 25.7 22.2H10.3Q8.3 22.2 8.3 20.2Z" },
    // person.fill.badge.plus (silo-apple b4e4855e Components/ProfileMenuRow.swift:52)
    "add-profile": {
        fill: "M14.2 1.2A4.9 4.9 0 1 1 14.2 11 4.9 4.9 0 0 1 14.2 1.2ZM5.2 20.1C5.2 15.8 9.2 12.8 14.2 12.8S23.2 15.8 23.2 20.1Q23.2 22.2 21.1 22.2H7.3Q5.2 22.2 5.2 20.1Z",
        stroke: "M2.1 5.6V13.4M-1.8 9.5H6",
        strokeWidth: 2.5,
    },
    // clock.fill
    history: { fill: "M12 0A12 12 0 1 1 12 24 12 12 0 0 1 12 0ZM12 4.4A.95 .95 0 0 0 11.05 5.35V11.05H7.4A.95 .95 0 0 0 7.4 12.95H12A.95 .95 0 0 0 12.95 12V5.35A.95 .95 0 0 0 12 4.4Z" },
    // paperplane.fill
    requests: { fill: "M23.6 -.9 -.5 9.3Q-1.6 9.8 -.4 10.5L8.9 14.1ZM23.6 -.9 10.4 15.6 13.9 23.3Q14.5 24.3 15.1 23.2Z" },
    // gearshape.fill
    settings: { fill: "M9.16 2.72 9.29 -.2 14.71 -.2 14.84 2.72 16.55 3.44 18.72 1.46 22.54 5.28 20.56 7.45 21.28 9.16 24.2 9.29 24.2 14.71 21.28 14.84 20.56 16.55 22.54 18.72 18.72 22.54 16.55 20.56 14.84 21.28 14.71 24.2 9.29 24.2 9.16 21.28 7.45 20.56 5.28 22.54 1.46 18.72 3.44 16.55 2.72 14.84 -.2 14.71 -.2 9.29 2.72 9.16 3.44 7.45 1.46 5.28 5.28 1.46 7.45 3.44ZM12 9A3 3 0 1 1 12 15 3 3 0 0 1 12 9Z" },
    // person.crop.circle.badge.checkmark: the ring and person stop short of the badge, which carries a cut-out tick.
    "switch-server": {
        fill: "M1.8 11.5A6 6 0 1 1 1.8 23.5 6 6 0 0 1 1.8 11.5ZM-1.95 18.12 .93 21.14 5.48 15.89 4.12 14.71 .87 18.46 -.65 16.88Z",
        stroke: "M2.59 9.05A11.1 11.1 0 1 1 8.69 22.44M13.8 4.2A3.25 3.25 0 1 1 13.8 10.7 3.25 3.25 0 0 1 13.8 4.2ZM10 18.9C11.3 17.1 12.5 16.4 13.8 16.4C15.9 16.4 17.9 17.6 19.6 20.1",
    },
    // rectangle.portrait.and.arrow.forward, an outline symbol on Apple too (TVTopMenuBar.swift:1214 at silo-apple 5780c84):
    // 2.2 pt frame with a gap for the 2 pt arrow, ink 24.3 by 21.1 pt.
    signout: {
        fill: "M18.52 8.6V3.97A4.64 4.64 0 0 0 13.87 -.67H2.02A4.64 4.64 0 0 0 -2.63 3.97V20.03A4.64 4.64 0 0 0 2.02 24.67H13.87A4.64 4.64 0 0 0 18.52 20.03V15.37H15.79V20.09A2 2 0 0 1 13.79 22.09H2.08A2 2 0 0 1 .07 20.09V3.91A2 2 0 0 1 2.08 1.91H13.79A2 2 0 0 1 15.79 3.91V8.6Z",
        stroke: "M9.52 12H25.43M21.56 8.12 25.43 12 21.56 15.88",
        strokeWidth: 2.4,
    },
    // person.3, an outline symbol on Apple too (TVTopMenuBar.swift:1195 at silo-apple 5780c84): ink 38.9 by 17.8 pt,
    // wider than its 30 pt frame, so it overruns the box on both sides as Apple's does.
    "watch-party": { fill: "M6.66 6.72A5.33 5.33 0 1 1 17.32 6.72A5.33 5.33 0 1 1 6.66 6.72ZM9.02 6.72A2.96 3.2 0 1 0 14.95 6.72A2.96 3.2 0 1 0 9.02 6.72ZM1.34 20.64A10.66 7.12 0 0 1 22.66 20.64A1.98 1.98 0 0 1 20.68 22.62H3.32A1.98 1.98 0 0 1 1.34 20.64ZM3.85 20.46H20.15A8.15 5 0 0 0 3.85 20.46ZM-6.7 7.51A4.66 4.66 0 1 1 2.62 7.51A4.66 4.66 0 1 1 -6.7 7.51ZM-4.46 7.51A2.42 2.58 0 1 0 .38 7.51A2.42 2.58 0 1 0 -4.46 7.51ZM-.14 22.62H-9.36A1.98 1.98 0 0 1 -11.34 20.64A9.3 7.32 0 0 1 2.95 14.46L1.32 16.01A6.96 5.08 0 0 0 -9 20.46H-.52ZM30.7 7.51A4.66 4.66 0 1 0 21.38 7.51A4.66 4.66 0 1 0 30.7 7.51ZM28.46 7.51A2.42 2.58 0 1 1 23.62 7.51A2.42 2.58 0 1 1 28.46 7.51ZM24.14 22.62H33.36A1.98 1.98 0 0 0 35.34 20.64A9.3 7.32 0 0 0 21.05 14.46L22.68 16.01A6.96 5.08 0 0 1 33 20.46H24.52Z" },
    // bookmark.fill
    watchlist: { fill: "M5.6 -.5H18.4Q20.4 -.5 20.4 1.5V25.2Q20.4 26.8 19 25.8L12 19.4 5 25.8Q3.6 26.8 3.6 25.2V1.5Q3.6 -.5 5.6 -.5Z" },
    // heart.fill
    favorites: { fill: "M12 22.4C11.6 22.4 11.1 22.2 10.7 21.9C4.6 17.6 0 13 0 7.4C0 3.4 2.9 .4 6.6 .4C8.9 .4 10.8 1.7 12 3.7C13.2 1.7 15.1 .4 17.4 .4C21.1 .4 24 3.4 24 7.4C24 13 19.4 17.6 13.3 21.9C12.9 22.2 12.4 22.4 12 22.4Z" },
    // sparkles, also the library cascade's Recommended (tvOS/Screens/Libraries/TVLibraryPillRow.swift:30)
    Recommended: { fill: "M13.8 5.8Q15.72 13.48 23.4 15.4Q15.72 17.32 13.8 25Q11.88 17.32 4.2 15.4Q11.88 13.48 13.8 5.8ZM5.3 3.6Q6.24 7.36 10 8.3Q6.24 9.24 5.3 13Q4.36 9.24 .6 8.3Q4.36 7.36 5.3 3.6ZM11.3 -1.6Q11.88 .72 14.2 1.3Q11.88 1.88 11.3 4.2Q10.72 1.88 8.4 1.3Q10.72 .72 11.3 -1.6Z" },
};

/** A top-bar menu row's icon: Apple's filled glyph where it draws one, else the shared line drawing. */
export function menuIcon(name: string): SVGSVGElement {
    const shape = FILLED[name === "play" ? "settings-play" : name];
    const icon = navigationIcon(name);
    if (shape === undefined) return icon;
    icon.replaceChildren();
    icon.classList.add("skyline-menu-icon-filled");
    icon.setAttribute("stroke", "none");
    const fill = document.createElementNS(icon.namespaceURI, "path");
    fill.setAttribute("d", shape.fill);
    fill.setAttribute("fill", "currentColor");
    fill.setAttribute("fill-rule", "evenodd");
    icon.appendChild(fill);
    if (shape.stroke !== undefined) {
        const stroke = document.createElementNS(icon.namespaceURI, "path");
        stroke.setAttribute("d", shape.stroke);
        stroke.setAttribute("stroke", "currentColor");
        // SF semibold weight at 20 pt: about 1.8 pt, 2.2 units of this box, unless the glyph measured otherwise.
        stroke.setAttribute("stroke-width", String(shape.strokeWidth ?? 2.2));
        stroke.setAttribute("stroke-linecap", "round");
        stroke.setAttribute("stroke-linejoin", "round");
        icon.appendChild(stroke);
    }
    return icon;
}

/** Apple's `chevron.forward` and `...arrow.forward` symbols point the other way in a right-to-left language; the CSS flips these. */
const FORWARD_ICONS: ReadonlySet<string> = new Set(["chevron-right", "signout"]);

/** TVCascadeLibraryRowLabel (silo-apple b4e4855e TVCascadeSelector.swift:268, :579-581): trailing ✓ on the active library, › on others. */
export function trailingIcon(current: boolean): SVGSVGElement {
    const icon = navigationIcon(current ? "checkmark" : "chevron-right");
    icon.setAttribute("class", current ? "skyline-menu-trailing" : "skyline-menu-trailing icon-forward");
    icon.setAttribute("data-icon", current ? "checkmark" : "chevron");
    icon.setAttribute("stroke-width", "2.3");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    return icon;
}

/** Original line drawings substitute for platform-owned SF Symbols. */
export function navigationIcon(name: string): SVGSVGElement {
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("class", FORWARD_ICONS.has(name) ? "skyline-menu-icon icon-forward" : "skyline-menu-icon");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "1.8");
    const path = document.createElementNS(icon.namespaceURI, "path");
    path.setAttribute("d", name in PATHS ? PATHS[name as keyof typeof PATHS] : "M4 20 12 3 20 20M7 14H17");
    icon.appendChild(path);
    return icon;
}
