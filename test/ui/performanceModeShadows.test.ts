// Performance Mode focus shadows (src/ui/browse.css): each focused control outside cards drops its blurred drop shadow
// or glow, and controls that mark focus with a white ring keep only that ring. Fixtures carry the class chains the
// selectors match, so every rule is checked on and off without driving each screen to that control.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { suiteBrowser, openTv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

interface Fixture {
    readonly name: string;
    /** Markup appended to body; `data-focus-target` is focused, `data-measure` (or the focused node) is read. */
    readonly html: string;
    /** `::before` when the shadow sits on the pseudo element. */
    readonly pseudo?: string;
    /** The box-shadow left in Performance Mode. */
    readonly on: string;
}

const RING_2 = "rgb(255, 255, 255) 0px 0px 0px 2px inset";
const FIXTURES: readonly Fixture[] = [
    { name: "Watch Party button", html: '<div class="browse"><div class="watch-party-ui"><button class="watch-party-button" data-focus-target></button></div></div>', on: "none" },
    { name: "Watch Party code", html: '<div class="browse"><div class="watch-party-ui"><button class="watch-party-button watch-party-code-pill" data-focus-target></button></div></div>', on: "none" },
    { name: "Watch Party option", html: '<div class="browse"><div class="watch-party-sheet"><button class="watch-party-option" data-focus-target></button></div></div>', on: "none" },
    { name: "sign-in field", html: '<div class="signin"><div class="marquee-field" data-measure><input data-focus-target></div></div>', on: "none" },
    { name: "sign-in action", html: '<div class="signin signin-auth"><button class="marquee-button" data-focus-target></button></div>', on: "none" },
    { name: "Profile face", html: '<div class="signin profile-picker"><button class="profile-tile" data-focus-target><span class="profile-face" data-measure></span></button></div>', on: "none" },
    { name: "Profile footer", html: '<div class="signin"><div class="profile-footer"><button class="signin-button" data-focus-target></button></div></div>', on: "none" },
    { name: "Profile preset", html: '<div class="signin"><button class="profile-preset" data-focus-target></button></div>', on: "none" },
    { name: "Profile submit", html: '<div class="signin profile-editor"><button class="profile-create-submit" data-focus="create-submit" data-focus-target></button></div>', on: "none" },
    { name: "confirmation", html: '<div class="confirm-dialog"><div class="skyline-confirm-actions"><button data-focus-target></button></div></div>', on: "none" },
    { name: "menu confirmation", html: '<div class="skyline-selector" data-confirmation><button class="browse-button" data-focus-target></button></div>', on: "none" },
    { name: "account card", html: '<div class="accounts-screen"><div class="accounts-pane"><button class="account-card" data-focus-target></button></div></div>', on: "none" },
    { name: "account settings", html: '<div class="accounts-settings"><button data-focus-target></button></div>', on: "none" },
    { name: "Details cast card art", html: '<div class="browse"><div class="details-people"><button class="details-person" data-focus-target><span class="browse-art" data-measure></span></button></div></div>', on: "none" },
    { name: "Requests detail action", html: '<div class="browse"><div class="requests-detail-actions"><button class="browse-button" data-focus-target></button></div></div>', on: "none" },
    { name: "Details Play", html: '<div class="browse"><div class="details-editorial"><button class="details-play" data-focus-target></button></div></div>', on: "none" },
    { name: "Details circle button", html: '<div class="browse"><div class="details-editorial"><button class="details-circle" data-focus-target></button></div></div>', on: "none" },
    { name: "audiobook circle button, expanded", html: '<div class="browse"><div class="audiobook-actions"><button class="details-circle" aria-expanded="true"></button></div></div>', on: "none" },
    { name: "discovery collection", html: '<div class="browse"><button class="discovery-collection" data-focus-target></button></div>', on: "none" },
    { name: "Details extra still", html: '<div class="browse"><button class="details-extra" data-focus-target><span class="browse-still" data-measure></span></button></div>', on: "none" },
    { name: "season chip", html: '<div class="browse"><div class="details-season-chips"><button class="browse-button" data-focus-target></button></div></div>', on: "none" },
    { name: "audiobook pill", html: '<div class="browse"><button class="browse-button audiobook-pill" data-focus-target></button></div>', on: "none" },
    { name: "audiobook row", html: '<div class="browse"><button class="browse-button audiobook-row" data-focus-target></button></div>', on: "none" },
    { name: "card lifted by its menu", html: '<div class="browse"><div class="browse-card card-menu-lifted"><span class="browse-art" data-measure></span></div></div>', on: "none" },
    { name: "current audiobook chapter", html: '<button class="audiobook-chapter" data-current="true" data-focus-target></button>', on: "none" },
    { name: "rows editor add card", html: '<div class="rows-editor"><button class="rows-editor-add-card" data-focus-target></button></div>', on: "none" },
    { name: "settings category", html: '<div class="settings"><div class="settings-categories"><button class="browse-button" data-focus-target></button></div></div>', on: "none" },
    { name: "card menu row highlight", html: '<button class="card-menu-row" data-focus-target></button>', pseudo: "::before", on: "none" },
    { name: "rows editor row", html: '<div class="rows-editor"><button class="rows-editor-row" data-focus-target></button></div>', on: RING_2 },
    { name: "Requests failure button", html: '<div class="browse requests-scene"><div class="requests-failure"><button class="browse-button" data-focus-target></button></div></div>', on: `${RING_2}, rgb(255, 255, 255) 0px 0px 0px 2px` },
    { name: "personal list failure button", html: '<div class="personal-failure"><button class="browse-button" data-focus-target></button></div>', on: `${RING_2}, rgb(255, 255, 255) 0px 0px 0px 2px` },
    { name: "personal grid card art", html: '<div class="browse"><div class="personal-lists"><div class="personal-grid"><button class="browse-card" data-focus-target><span class="browse-art" data-measure></span></button></div></div></div>', on: "rgba(255, 255, 255, 0.7) 0px 0px 0px 4px" },
];

test("focused controls drop blurred shadows in Performance Mode and keep their white rings, and keep every shadow by default", async () => {
    const tv = await openTv(browser, { app: "application" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "no-preference" });
        const read = async (on: boolean): Promise<string[]> => {
            const shadows: string[] = [];
            for (const fixture of FIXTURES) {
                await tv.page.evaluate(({ html, on }) => {
                    document.documentElement.toggleAttribute("data-performance-mode", on);
                    const host = document.createElement("div");
                    host.id = "shadow-fixture";
                    host.innerHTML = html;
                    document.body.appendChild(host);
                    host.querySelector<HTMLElement>("[data-focus-target]")?.focus();
                }, { html: fixture.html, on });
                // Past any box-shadow transition the default mode runs.
                await tv.jump(1000);
                shadows.push(await tv.page.evaluate(({ pseudo }) => {
                    const host = document.getElementById("shadow-fixture");
                    const node = host?.querySelector("[data-measure]") ?? host?.querySelector("[data-focus-target]") ?? host?.querySelector("button");
                    const shadow = node === null || node === undefined ? "missing" : getComputedStyle(node, pseudo ?? null).boxShadow;
                    host?.remove();
                    return shadow;
                }, { pseudo: fixture.pseudo }));
            }
            return shadows;
        };
        const off = await read(false);
        const on = await read(true);
        FIXTURES.forEach((fixture, index) => {
            assert.equal(on[index], fixture.on, `${fixture.name} in Performance Mode`);
            assert.notEqual(off[index], "none", `${fixture.name} keeps its shadow by default`);
            assert.notEqual(off[index], fixture.on, `${fixture.name} draws more than the Performance Mode shadow by default`);
        });
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Performance Mode keeps focus scale, spinners and player motion while stopping browse motion and glow", async () => {
    const tv = await openTv(browser, { app: "application" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "no-preference" });
        await tv.page.evaluate(() => {
            document.body.insertAdjacentHTML("beforeend", `
                <div class="browse">
                    <button class="browse-card"><span class="browse-art"></span><span class="browse-card-title">Title</span></button>
                    <div class="signin-shake"></div>
                    <div class="skyline-selector"></div><div class="requests-loading-spinner"></div>
                    <div class="browse-nav"><button class="skyline-profile"></button></div>
                </div>
                <div class="signin"><div class="signin-shake"></div><span class="marquee-spinner" id="signin-spinner"></span></div>
                <div class="player"><div class="player-error"></div></div>`);
            document.querySelector<HTMLElement>(".browse-card")?.focus();
        });
        const read = (on: boolean) => tv.page.evaluate(on => {
            document.documentElement.toggleAttribute("data-performance-mode", on);
            const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
            return {
                transition: style(".skyline-profile").transitionDuration,
                animation: style(".skyline-selector").animationName,
                shakes: Array.from(document.querySelectorAll(".signin-shake"), node => getComputedStyle(node).animationName),
                spinner: style(".requests-loading-spinner").animationName,
                signInSpinner: style("#signin-spinner").animationName,
                player: style(".player-error").transitionDuration,
                scale: new DOMMatrix(style(".browse-art").transform).a,
                glow: style(".browse-card-title").textShadow,
            };
        }, on);
        const off = await read(false);
        assert.notEqual(off.transition, "0s");
        assert.notEqual(off.animation, "none");
        assert.notEqual(off.glow, "none");
        assert.deepEqual(off.shakes, ["signin-shake", "signin-shake"]);
        assert.deepEqual(await read(true), {
            transition: "0s", animation: "none", shakes: ["none", "none"], spinner: "search-spin",
            signInSpinner: "marquee-spin", player: "0.12s", scale: 1.05, glow: "none",
        });
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const reduced = await read(false);
        assert.equal(reduced.scale, 1);
        assert.equal(reduced.signInSpinner, "none");
        assert.equal((await read(true)).signInSpinner, "none");
    } finally { await tv.page.context().close(); }
});
