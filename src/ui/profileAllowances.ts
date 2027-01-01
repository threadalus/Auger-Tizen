import { isolated } from "../i18n/direction.ts";
import { translate } from "../i18n/translate.ts";
import type { ProfileManagement } from "../session/profileManagement.ts";
import { errorMessage, errorState, type ErrorState } from "./errorState.ts";
import { button, el, loadingSpinner, type Control, type Screen } from "./screen.ts";
import { readSectionCatalog, removeSectionTitle, type SectionSnapshot } from "./sectionCatalogState.ts";

const titleKey = (id: string): string => `allowed:${id}`;
const doneKey = "allowed-done";
const retryKey = "allowed-retry";
const moreKey = "allowed-more";

export function showAllowedTitles(
    management: ProfileManagement,
    authority: AbortSignal,
    show: (screen: Screen, focus: string) => void,
    back: () => void,
): () => void {
    const controller = new AbortController();
    const active = (): boolean => !controller.signal.aborted && !authority.aborted;
    const removed = new Set<string>();
    let snapshot: SectionSnapshot | undefined;
    let failed: { error: ErrorState; append: boolean; id?: string } | undefined;
    let unconfirmed = false;
    let busy = false;
    let saving = false;
    const close = (): void => {
        if (saving || controller.signal.aborted) return;
        controller.abort();
        back();
    };
    const focused = (): string | undefined => document.activeElement instanceof HTMLElement ? document.activeElement.dataset.focus : undefined;

    const draw = (focus = focused()): void => {
        if (!active()) return;
        const heading = el("h1", "profile-create-title", translate("web.profiles.allowedTitles.heading"));
        const hint = el("p", "profile-create-subtitle", translate("web.profiles.allowedTitles.hint"));
        const list = el("div", "profile-create-controls");
        const controls: Control[] = [];
        const row = (key: string, label: string, action: () => void, disabled = busy): HTMLElement => {
            const control = button(key, label, () => { if (active() && !disabled) action(); });
            control.element.className = "browse-button profile-settings-row";
            if (disabled) control.element.setAttribute("aria-disabled", "true");
            controls.push({ ...control, row: controls.length });
            list.appendChild(control.element);
            return control.element;
        };
        const problem = (): void => {
            if (!failed) return;
            const message = unconfirmed ? translate("profiles.edit.unconfirmed") : errorMessage(failed.error);
            const alert = el("p", "signin-text signin-error", message);
            alert.setAttribute("role", "alert");
            list.appendChild(alert);
        };
        const page = snapshot?.page;
        if (busy) {
            const loading = el("div", "allowed-titles-loading");
            loading.setAttribute("role", "status");
            loading.setAttribute("aria-label", translate("common.loading"));
            loading.appendChild(loadingSpinner());
            list.appendChild(loading);
        } else if (page?.items.length === 0 && !failed) {
            list.appendChild(el("p", "signin-text", translate("web.profiles.allowedTitles.none")));
        }
        for (const item of page?.items ?? []) {
            const title = row(titleKey(item.id), "", () => void remove(item.id), busy || unconfirmed);
            title.setAttribute("aria-label", translate("web.profiles.allowedTitles.stopAllowing", { title: isolated(item.title) }));
            title.appendChild(el("span", "settings-row-title", isolated(item.title)));
            if (item.year !== undefined) title.appendChild(el("span", "allowed-title-year", String(item.year)));
            const minus = el("span", "allowed-title-remove", "−");
            minus.setAttribute("aria-hidden", "true");
            title.appendChild(minus);
            if (failed?.id === item.id) problem();
        }
        if (failed) {
            if (!failed.id) problem();
            row(retryKey, translate("common.retry"), () => void load(failed?.append === true));
        } else if (page?.nextCursor !== undefined) {
            row(moreKey, translate("web.profiles.allowedTitles.showMore"), () => void load(true));
        }
        row(doneKey, translate("common.done"), close, saving);
        const target = controls.find(control => control.key === focus) ?? controls[0]!;
        show({ name: "profile-create:allowed-titles", content: [heading, hint, list], controls, focus: target.key, back: close, translated: true }, target.key);
    };

    const load = async (append: boolean, focus?: string): Promise<void> => {
        if (busy || !active()) return;
        busy = true;
        draw(focus);
        const previous = snapshot?.page.items ?? [];
        try {
            const next = await readSectionCatalog(snapshot, append, async cursor => {
                const page = await management.allowedTitles(cursor, controller.signal);
                return { ...page, items: page.items.filter(item => !removed.has(item.id)) };
            }, controller.signal, "titles");
            if (!active()) return;
            snapshot = next;
            failed = undefined;
            unconfirmed = false;
        } catch (error) {
            if (!active()) return;
            failed = { error: errorState(error), append };
        }
        busy = saving = false;
        const key = focused();
        const advance = key === retryKey || key === moreKey || (key === doneKey && !previous.length);
        if (failed) {
            draw(advance ? retryKey : key);
            return;
        }
        const items = snapshot?.page.items ?? [];
        if (!advance && items.some(item => titleKey(item.id) === key)) {
            draw(key);
            return;
        }
        // A lost DELETE can take the focused title away only when this read answers.
        const index = advance ? (append ? previous.length : 0) : previous.findIndex(item => titleKey(item.id) === key);
        const next = index < 0 ? undefined : items[index] ?? items.at(-1);
        draw(next ? titleKey(next.id) : doneKey);
    };

    const remove = async (id: string): Promise<void> => {
        if (busy || unconfirmed || !snapshot || !active()) return;
        busy = saving = true;
        failed = undefined;
        draw();
        try {
            const result = await management.removeAllowedTitle(id, controller.signal);
            if (!active()) return;
            unconfirmed = result === "unconfirmed";
            let focus = focused();
            if (!unconfirmed) {
                removed.add(id);
                const change = removeSectionTitle(snapshot.page, id)!;
                snapshot = { ...snapshot, page: change.page };
                if (focus === titleKey(id)) focus = change.neighbor ? titleKey(change.neighbor.id) : doneKey;
            }
            busy = false;
            await load(false, focus);
            // The answer was lost and the list still has the title, so the removal did not happen.
            if (result === "unconfirmed" && !failed && active() && snapshot.page.items.some(item => item.id === id)) {
                failed = { error: errorState(undefined), append: false, id };
                draw();
            }
        } catch (error) {
            if (!active()) return;
            busy = saving = false;
            failed = { error: errorState(error), append: false, id };
            draw();
        }
    };

    void load(false);
    return draw;
}
