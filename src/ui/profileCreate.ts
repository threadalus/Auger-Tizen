import { ApiError } from "../api/errors.ts";
import { operations } from "../api/operations.ts";
import type { UserLibrary } from "../contracts/v2/catalog.ts";
import type { AvatarCategory } from "../contracts/v2/avatarCatalog.ts";
import type { ProfileCollection, ProfileCreateBody } from "../contracts/v2/wire.ts";
import type { ConnectedServer } from "../session/core.ts";
import { ProfileDraft } from "../session/profileDraft.ts";
import { ProfileManagement } from "../session/profileManagement.ts";
import { errorMessage, errorState } from "./errorState.ts";
import { isolated, markEnglishOnly } from "../i18n/direction.ts";
import { shownLanguage } from "../i18n/language.ts";
import { integerText } from "../i18n/numbers.ts";
import { onCatalogLoaded, translate, type MessageKey } from "../i18n/translate.ts";
import { centredDialog } from "./confirmationDialog.ts";
import { physicalKey } from "./keys.ts";
import { pinProblem, pinScreen } from "./pinScreen.ts";
import { showAllowedTitles } from "./profileAllowances.ts";
import { profileAvatar } from "./profilePicker.ts";
import { builtInAvatars, PROFILE_STYLES, profilePresets } from "./profilePresets.ts";
import { actions, button, el, loadingSpinner, type Control, type Screen } from "./screen.ts";
import { field, textInput } from "./marquee.ts";
import { navigationIcon } from "./navigationIcon.ts";
import { lateRedraw } from "./selectRelease.ts";

const PRESET_COLUMNS = 8;
const CONTENT_RATINGS = [
    ["G", "newProfile.rating.g"],
    ["PG", "newProfile.rating.pg"],
    ["PG-13", "newProfile.rating.pg13"],
    ["R", "newProfile.rating.r"],
] as const satisfies readonly (readonly [string, MessageKey])[];

export interface ProfileCreateFlow { destroy(): void; }
interface Options {
    readonly server: ConnectedServer;
    readonly household: ProfileCollection;
    readonly editId: string | undefined;
    readonly show: (screen: Screen, focus?: string) => void;
    readonly finished: (profileId?: string, uncertain?: boolean) => void;
}

export function createProfileFlow(options: Options): ProfileCreateFlow {
    const management = new ProfileManagement(options.server);
    const controller = new AbortController();
    const bootstrap = options.household.items.length === 0;
    let ended = false;
    let submitting = false;
    let draft = new ProfileDraft();
    let style = "fun-emoji", batch = 0;
    let pictures: "dicebear" | "loading" | "built-in" | AvatarCategory[] = "loading";
    let categoryId: string | undefined;
    let insertPictures: (() => void) | undefined;
    let libraries: UserLibrary[] | undefined;
    let librariesFailed = false;
    let librariesError = "";
    let alert: { readonly deleteName: string; readonly scrollTop: number } | { readonly title: string; readonly message: string; readonly returnFocus: string; readonly reload?: boolean } | undefined;
    let updateLibraries = (): void => undefined;
    let redrawer: (() => void) | undefined;

    let blurTimer: number | undefined;
    let blurredField: HTMLInputElement | undefined;
    let catalogWaiting = false;
    let initialNameFocus = true;
    let pictureFocusTaken = false;
    let pickerOpen = false;
    const cancelPendingResume = (): void => {
        if (blurTimer !== undefined) { window.clearTimeout(blurTimer); blurTimer = undefined; }
        if (blurredField !== undefined) { blurredField.removeEventListener("blur", onFieldBlur); blurredField = undefined; }
    };
    const onFieldBlur = (): void => {
        if (blurTimer !== undefined) window.clearTimeout(blurTimer);
        blurTimer = window.setTimeout(() => {
            blurTimer = undefined;
            blurredField = undefined;
            if (!ended && catalogWaiting) late.arrived();
        }, 0);
    };
    const editing = (): boolean => {
        const active = document.activeElement;
        if (active instanceof HTMLInputElement && (active.dataset.focus === "create-name" || active.dataset.focus === "create-pin")) {
            if (blurredField !== active) {
                blurredField?.removeEventListener("blur", onFieldBlur);
                blurredField = active;
                active.addEventListener("blur", onFieldBlur, { once: true });
            }
            return true;
        }
        return false;
    };
    const late = lateRedraw(editing, () => { catalogWaiting = false; cancelPendingResume(); if (!ended) redrawer?.(); });
    const stopCatalog = onCatalogLoaded(() => { catalogWaiting = true; late.arrived(); });
    const destroy = (): void => { ended = true; redrawer = undefined; catalogWaiting = false; cancelPendingResume(); stopCatalog(); late.clear(); controller.abort(); management.close(); draft.pin = ""; };
    const finish = (profileId?: string, uncertain = false): void => {
        try { destroy(); }
        catch {
            const heading = el("h1", "signin-title", "Could not leave profile management");
            markEnglishOnly(heading, "Could not leave profile management");
            const retry = button("cleanup-retry", translate("common.tryAgain"), () => finish(profileId, uncertain));
            options.show({ name: "profile-cleanup", content: [heading, actions([retry])], controls: [retry], focus: retry.key, back: undefined, translated: true });
            return;
        }
        options.finished(profileId, uncertain);
    };
    const showProblem = (line: string): void => {
        redrawer = undefined;
        catalogWaiting = false;
        cancelPendingResume();
        late.clear();
        const heading = el("h1", "signin-title", options.editId === undefined ? "Profile could not be created" : translate("profiles.edit.manage"));
        const detail = el("p", "signin-text signin-error", line);
        detail.setAttribute("role", "alert");
        const back = button("creation-back", "Choose profile", () => finish(undefined, submitting));
        if (options.editId === undefined) markEnglishOnly(heading, "Profile could not be created");
        markEnglishOnly(detail, line);
        markEnglishOnly(back.element, "Choose profile");
        options.show({ name: "profile-create-error", content: [heading, detail, actions([back])], controls: [back], focus: back.key, back: () => finish(undefined, submitting) });
    };
    const loadLibraries = (): void => {
        librariesFailed = false;
        librariesError = "";
        void options.server.session.call({ ...operations.listUserLibraries(), profileScoped: true, signal: controller.signal }).then(found => {
            if (ended) return;
            libraries = found;
            updateLibraries();
        }, (failure: unknown) => {
            if (!ended) {
                librariesFailed = true;
                librariesError = errorMessage(errorState(failure));
                updateLibraries();
            }
        });
    };

    let allowances: "hidden" | "failed" | "retrying" | "available" = "hidden";
    let updateAllowanceRow: (() => void) | undefined;
    const checkAllowances = async (): Promise<void> => {
        const authority = options.server.session.authoritySignal;
        if (allowances === "failed") {
            allowances = "retrying";
            updateAllowanceRow?.();
        }
        try {
            const available = await management.checkTitleAllowances(controller.signal);
            if (ended || authority.aborted) return;
            allowances = available ? "available" : "hidden";
        } catch {
            if (ended || authority.aborted) return;
            allowances = "failed";
        }
        updateAllowanceRow?.();
    };

    const submitEdit = async (action: "save" | "delete"): Promise<void> => {
        if (submitting || ended) return;
        submitting = true;
        try {
            const result = await (action === "delete" ? management.delete(controller.signal) : management.save(controller.signal));
            if (ended) return;
            if (result !== "unconfirmed") { finish(); return; }
            alert = { title: translate("profiles.edit.title"), message: translate("profiles.edit.unconfirmed"), returnFocus: "create-name", reload: true };
        } catch (failure) {
            if (ended) return;
            alert = { title: translate(action === "delete" ? "profiles.error.deleteFailed" : "profiles.error.updateFailed"),
                message: errorMessage(errorState(failure)), returnFocus: action === "delete" ? "delete-profile" : "create-name",
                reload: !(failure instanceof ApiError) || failure.status === 404 };
        }
        draft.pin = "";
        submitting = false;
        render();
    };

    const cancel = (): void => {
        if (!submitting || options.editId === undefined) finish(undefined, submitting);
    };
    const render = (focus = "create-name", scrollTop?: number): void => {
        if (ended) return;
        pickerOpen = false;
        const initial = draft.initial;
        const profile = initial?.profile;
        const child = draft.isChild;
        const access = draft.access;
        const { allowed, restricted, rating } = access;
        catalogWaiting = false;
        cancelPendingResume();
        late.clear();
        const controls: Control[] = [];
        updateLibraries = () => undefined;
        let drawLibraries: (() => void) | undefined;
        let row = 0;
        const column = el("div", "profile-create-controls");
        // Leave the neighbouring controls in view. ScreenHost moves focus after this listener, so wait for the frame.
        column.addEventListener("keydown", event => {
            const key = physicalKey(event);
            if (key !== "up" && key !== "down") return;
            requestAnimationFrame(() => {
                const target = document.activeElement;
                if (!(target instanceof HTMLElement) || !column.contains(target)) return;
                const bounds = column.getBoundingClientRect();
                const rect = target.getBoundingClientRect();
                const half = target instanceof HTMLInputElement ? 30 : target.offsetHeight / 2;
                const centre = rect.top + rect.height / 2;
                column.scrollTop += key === "up" ? Math.min(0, centre - half - bounds.top - 180)
                    : Math.max(0, centre + half - bounds.bottom + 180);
            });
        });
        const section = (title: string, content: HTMLElement, trailing?: HTMLElement): HTMLElement => {
            const block = el("section", "profile-create-section");
            const heading = el("div", "profile-create-section-heading");
            heading.appendChild(el("h2", "profile-create-label", title));
            if (trailing !== undefined) heading.appendChild(trailing);
            block.append(heading, content);
            return block;
        };
        const rowButton = (key: string, label: string, run: () => void, at = row): Control => {
            const control = { ...button(key, label, () => { if (!ended && !submitting && !alert) run(); }), row: at };
            controls.push(control);
            return control;
        };
        const presetGrid = (presets: readonly { reference: string; label: string; url?: string }[], firstRow: number): HTMLElement => {
            const grid = el("div", "profile-preset-grid");
            presets.forEach(({ reference, label, url }, index) => {
                const control = rowButton(`preset:${index}`, label, () => {
                    if (pictures !== "dicebear" && draft.avatar === reference) draft.chooseAvatar();
                    else draft.chooseAvatar(reference, url);
                    render(`preset:${index}`, column.scrollTop);
                }, firstRow + Math.floor(index / PRESET_COLUMNS));
                control.element.className = "profile-preset";
                control.element.setAttribute("aria-pressed", String(draft.avatar === reference));
                const avatar = profileAvatar({ id: `preset-${index}`, name: draft.name, hasPin: false, isPrimary: false, isChild: child,
                    avatar: reference, avatarUrl: url }, options.server.server.http.base.baseUrl, 104);
                avatar.style.background = "rgba(255,255,255,.04)";
                avatar.querySelector(".navigation-avatar-fallback")?.remove();
                control.element.appendChild(avatar);
                if (draft.avatar === reference) {
                    const check = el("span", "settings-checkmark");
                    check.setAttribute("aria-hidden", "true");
                    control.element.appendChild(check);
                }
                grid.appendChild(control.element);
            });
            return grid;
        };
        if (pictures === "dicebear") {
            const styles = el("div", "profile-style-row");
            for (const [id, key] of PROFILE_STYLES) {
                const control = rowButton(`style:${id}`, translate(key), () => {
                    style = id;
                    if (id === "initials") draft.chooseAvatar();
                    else if (!profile) draft.chooseAvatar(profilePresets(style, batch)[0]);
                    render(`style:${id}`);
                });
                control.element.setAttribute("aria-pressed", String(style === id));
                styles.appendChild(control.element);
            }
            row++;
            column.appendChild(section(translate("profiles.form.style"), styles));
            if (style !== "initials") {
                const shuffle = rowButton("shuffle-avatars", translate("profiles.form.shuffleAvatars"), () => {
                    batch++;
                    if (!profile) draft.chooseAvatar(profilePresets(style, batch)[0]);
                    render("shuffle-avatars");
                });
                const presets = profilePresets(style, batch).map((reference, index) => ({
                    reference, label: translate("profiles.avatar.preset", { seed: integerText(index + 1) }),
                }));
                row++;
                column.appendChild(section(translate("profiles.form.avatar"), presetGrid(presets, row), shuffle.element));
                row += Math.ceil(presets.length / PRESET_COLUMNS);
            } else column.appendChild(section(translate("profiles.form.avatar"), el("p", "signin-text", translate("profiles.form.initialsTitle"))));
        } else {
            // Keep the picture section, including the edit-only Initials row, in the form from the first paint.
            // Replacing that section when the catalog arrives leaves fields and a held Select untouched.
            let pictureSection: HTMLElement | undefined;
            let pictureControls: Control[] = [];
            const pictureInsertionIndex = controls.length;
            insertPictures = () => {
                const active = document.activeElement;
                const activeFocus = active instanceof HTMLElement ? active.dataset.focus : undefined;
                const activeInColumn = active instanceof HTMLElement && column.contains(active);
                const shouldFocusCategory = active instanceof HTMLInputElement && active.dataset.focus === "create-name" && !pictureFocusTaken;
                for (const old of pictureControls) {
                    const index = controls.indexOf(old);
                    if (index >= 0) controls.splice(index, 1);
                }
                pictureControls = [];
                pictureSection?.remove();
                const content = el("div", "profile-farm-pictures");
                const groups: AvatarCategory[] = pictures === "built-in" || pictures === "dicebear" ? builtInAvatars() : pictures === "loading" ? [] : pictures;
                const category = groups.find(group => group.id === categoryId) ??
                    groups.find(group => group.presets.some(preset => preset.reference === draft.avatar)) ?? groups[0];
                if (category !== undefined) {
                    categoryId = category.id;
                    const presetRows = Math.ceil(category.presets.length / PRESET_COLUMNS);
                    const firstRow = -presetRows - 1;
                    const categories = el("div", "profile-style-row");
                    for (const group of groups) {
                        const key = `category:${group.id}`;
                        const chip = rowButton(key, group.label, () => { categoryId = group.id; render(key); }, firstRow - 1);
                        pictureControls.push(chip);
                        chip.element.setAttribute("aria-pressed", String(category === group));
                        categories.appendChild(chip.element);
                    }
                    content.append(categories, presetGrid(category.presets, firstRow));
                }
                const initials = translate("profiles.edit.initials");
                const clear = profile ? rowButton("avatar-initials", initials, () => {
                    draft.chooseAvatar();
                    render("avatar-initials", column.scrollTop);
                }, -1) : undefined;
                if (clear !== undefined) {
                    pictureControls.push(clear);
                    clear.element.className = "browse-button profile-settings-row profile-avatar-initials";
                    clear.element.setAttribute("aria-label", initials);
                    clear.element.replaceChildren(el("span", "settings-row-title", initials));
                    clear.element.setAttribute("aria-pressed", String(draft.avatar === ""));
                    if (draft.avatar === "") {
                        const check = el("span", "settings-checkmark");
                        check.setAttribute("aria-hidden", "true");
                        clear.element.prepend(check);
                    }
                    content.appendChild(clear.element);
                }
                for (const control of pictureControls) {
                    const index = controls.indexOf(control);
                    if (index >= 0) controls.splice(index, 1);
                }
                controls.splice(pictureInsertionIndex, 0, ...pictureControls);
                pictureSection = section(translate("profiles.form.avatar"), content);
                column.prepend(pictureSection);
                if (!pickerOpen && shouldFocusCategory && category) {
                    pictureControls.find(control => control.key === `category:${category.id}`)?.element.focus();
                    column.scrollTop = 0;
                    return;
                }
                if (active instanceof HTMLElement && column.contains(active)) {
                    const overflow = active.getBoundingClientRect().bottom - column.getBoundingClientRect().bottom;
                    if (overflow > 0) column.scrollTop += overflow;
                }
                if (!pickerOpen && activeInColumn && activeFocus !== undefined) controls.find(control => control.key === activeFocus)?.element.focus({ preventScroll: true });
            };
            insertPictures();
        }
        const nameInput = textInput("create-profile-name", "create-name", translate("newProfile.namePlaceholder"), translate("newProfile.namePlaceholder"), draft.name);
        nameInput.maxLength = 64;
        controls.push({ key: "create-name", element: nameInput, row: row++, done: draft.removePin ? "edit-remove-pin" : "create-pin" });
        column.appendChild(section(translate("newProfile.name"), field(nameInput, "person")));
        const pinInput = textInput("create-profile-pin", "create-pin", translate("newProfile.pinPlaceholder"), translate("newProfile.pinPlaceholder"), draft.pin);
        pinInput.type = "password"; pinInput.inputMode = "numeric"; pinInput.maxLength = 4;
        if (!draft.removePin) controls.push({ key: "create-pin", element: pinInput, row: row++, done: "create-submit" });
        const pinHint = el("p", "profile-create-pin-hint", translate(profile ? "profiles.error.pinLength" : "newProfile.pinHint"));
        pinHint.id = "profile-create-pin-hint";
        pinHint.setAttribute("role", "status");
        pinInput.setAttribute("aria-describedby", pinHint.id);
        const pinAcceptable = (): boolean => draft.pin === "" || /^\d{4}$/.test(draft.pin);
        const isValid = (): boolean => draft.name.trim() !== "" && pinAcceptable();
        const syncPinHint = (): void => { pinHint.hidden = pinAcceptable(); };
        syncPinHint();
        const pinBlock = el("div", "profile-create-pin-block");
        pinBlock.append(field(pinInput, "lock"), pinHint);
        if (!draft.removePin) column.appendChild(section(translate(profile?.hasPin ? "profiles.edit.pinLabel" : "newProfile.pin"), pinBlock));
        const pickerOption = (value: string | number | null, label: string): readonly [string | number | null, string] => [value, label];
        const returnToRow = (returnFocus: string) => {
            const formScrollTop = column.scrollTop;
            const rowSelector = `[data-focus="${returnFocus}"]`;
            const rowTop = column.querySelector<HTMLElement>(rowSelector)?.offsetTop ?? 0;
            const close = (): void => {
                render(returnFocus, formScrollTop);
                // Pictures that landed behind the list push the row down, so follow it.
                const form = document.querySelector<HTMLElement>('[data-screen="profile-create"] .profile-create-controls');
                const row = form?.querySelector<HTMLElement>(rowSelector);
                if (form && row) form.scrollTop = formScrollTop + row.offsetTop - rowTop;
            };
            return { close, formScrollTop };
        };
        const showPicker = (key: string, returnFocus: string, title: string, choices: readonly (readonly [string | number | null, string])[], current: string | number | null, select: (value: string | number | null) => void): void => {
            const { close, formScrollTop } = returnToRow(returnFocus);
            const selected = choices.some(([value]) => value === current) ? current : choices[0]?.[0];
            const pickerControls: Control[] = [];
            const list = el("div", "settings-modal-options");
            for (const [value, label] of choices) {
                const option = button(`${key}:${String(value ?? "none")}`, label, () => { select(value); close(); });
                option.element.className = "browse-button settings-picker-option";
                option.element.setAttribute("role", "radio");
                option.element.setAttribute("aria-label", label);
                option.element.setAttribute("aria-checked", String(value === selected));
                if (value === selected) {
                    const check = el("span", "settings-checkmark");
                    check.setAttribute("aria-hidden", "true");
                    option.element.prepend(check);
                }
                pickerControls.push({ ...option, row: pickerControls.length });
                list.appendChild(option.element);
            }
            const card = el("div", "settings-modal settings-controls");
            card.setAttribute("role", "dialog");
            card.setAttribute("aria-modal", "true");
            card.setAttribute("aria-label", title);
            const heading = el("h2", "browse-title settings-picker-title", title);
            const subtitle = el("p", "settings-picker-subtitle", translate("settings.picker.chooseOption"));
            const hint = el("span", "settings-picker-hint");
            const backIcon = el("span", "", "↩︎");
            backIcon.setAttribute("aria-hidden", "true");
            hint.append(backIcon, el("span", "", translate("settings.picker.backToClose")));
            card.append(heading, subtitle, hint, el("div", "settings-picker-divider"), list);
            const scrim = el("div", "settings-modal-scrim");
            scrim.appendChild(card);
            options.show({
                name: "profile-create:picker",
                content: [header, body, scrim],
                controls: pickerControls,
                focus: pickerControls.find(control => control.element.getAttribute("aria-checked") === "true")?.key ?? pickerControls[0]?.key ?? "",
                back: close,
                translated: true,
            });
            // Moving the form into the picker screen resets its scroll position.
            column.scrollTop = formScrollTop;
            pickerOpen = true;
        };
        const pageLink = (control: Control): void => {
            let press: { pointerId: number; top: number } | undefined;
            const endPress = (event?: Event): void => {
                if (event && "pointerId" in event && event.pointerId !== press?.pointerId) return;
                document.removeEventListener("pointerup", endPress, true);
                document.removeEventListener("pointercancel", endPress, true);
                window.removeEventListener("blur", endPress);
                if (event?.type === "pointerup" && event.target instanceof Node && control.element.contains(event.target)) return;
                press = undefined;
            };
            control.element.addEventListener("pointerdown", event => {
                if (event.button !== 0) return;
                press = { pointerId: event.pointerId, top: column.scrollTop };
                document.addEventListener("pointerup", endPress, true);
                document.addEventListener("pointercancel", endPress, true);
                window.addEventListener("blur", endPress);
            }, { capture: true });
            // On the column, because before Chromium 89 a capture listener on the row itself ran after the one that opens the picker.
            column.addEventListener("click", event => {
                // Restore the pre-focus offset before the picker opens. Remote clicks have no click count.
                if (event.detail > 0 && press && (!("pointerId" in event) || event.pointerId === press.pointerId)) column.scrollTop = press.top;
                endPress();
            }, { capture: true });
            const chevron = navigationIcon("chevron-right");
            chevron.classList.add("settings-chevron");
            chevron.setAttribute("aria-hidden", "true");
            control.element.appendChild(chevron);
        };
        const allowedTitlesRow = (): void => {
            const quality = controls[controls.length - 1]!;
            const link = rowButton("edit-allowed-titles", "", () => {
                if (allowances === "failed") void checkAllowances();
                if (allowances !== "available") return;
                const { close } = returnToRow(link.key);
                pickerOpen = true;
                updateLibraries = () => undefined;
                redrawer = showAllowedTitles(management, options.server.session.authoritySignal, options.show, close);
            }, row++);
            link.element.className = "browse-button profile-settings-row";
            const error = el("p", "signin-text signin-error", translate("profiles.edit.allowancesError"));
            error.setAttribute("role", "alert");
            // A late answer must not remount the name or PIN field, or replace the focused retry button.
            updateAllowanceRow = () => {
                const index = controls.indexOf(link);
                if (allowances === "hidden") {
                    if (document.activeElement === link.element) quality.element.focus();
                    if (index >= 0) controls.splice(index, 1);
                    link.element.remove();
                    error.remove();
                    return;
                }
                if (index < 0) controls.splice(controls.indexOf(quality) + 1, 0, link);
                if (!link.element.parentNode) quality.element.after(link.element);
                const available = allowances === "available";
                const label = translate(available ? "web.profiles.allowedTitles.heading" : "profiles.access.retry");
                link.element.replaceChildren(el("span", "settings-row-title", label));
                link.element.setAttribute("aria-busy", String(allowances === "retrying"));
                link.element.setAttribute("aria-disabled", String(allowances === "retrying"));
                if (available) {
                    error.remove();
                    pageLink(link);
                } else {
                    link.element.before(error);
                    if (allowances === "retrying") link.element.appendChild(loadingSpinner());
                }
            };
            updateAllowanceRow();
        };
        const setting = (key: string, label: MessageKey, value: string | boolean, change: () => void, detail?: MessageKey,
            choices?: readonly (readonly [string | number | null, string])[], select?: (value: string | number | null) => void,
            pickerValue: string | number | null = typeof value === "string" ? value : null): void => {
            const title = translate(label);
            const display = typeof value === "string" ? value : translate(value ? "newProfile.on" : "newProfile.off");
            const control = rowButton(key, title, () => {
                if (choices !== undefined && select !== undefined) showPicker(key === "create-rating" ? "rating" : key.replace(/^edit-/, ""), key, title, choices, pickerValue, select);
                else { change(); render(key, column.scrollTop); }
            });
            control.element.className = "browse-button profile-settings-row";
            control.element.setAttribute("aria-label", choices === undefined || typeof value === "boolean" ? title : `${title}, ${display}`);
            const text = el("span", "settings-row-title", title);
            if (detail !== undefined) {
                const help = el("span", "profile-create-switch-detail", translate(detail));
                help.id = `profile-${key}-detail`;
                control.element.setAttribute("aria-describedby", help.id);
                const copy = el("span", "profile-create-switch-text");
                copy.append(text, help);
                control.element.replaceChildren(copy);
            } else control.element.replaceChildren(text);
            if (typeof value === "boolean") {
                control.element.classList.add("profile-create-switch");
                if (key === "create-child") control.element.classList.add("profile-create-child");
                control.element.setAttribute("role", "switch");
                control.element.setAttribute("aria-checked", String(value));
                const indicator = el("span", "settings-switch");
                indicator.setAttribute("aria-hidden", "true");
                control.element.appendChild(indicator);
            } else {
                control.element.appendChild(el("span", "settings-row-value", display));
            }
            if (choices !== undefined) pageLink(control);
            row++;
            column.appendChild(control.element);
        };
        if (profile?.hasPin) setting("edit-remove-pin", "profiles.edit.removePin", draft.removePin, () => {
            draft.removePin = !draft.removePin;
            draft.pin = "";
        });
        if (!bootstrap) {
            setting("create-child", "newProfile.child", child, () => { draft.isChild = !child; }, "newProfile.childDetail");
            const requestsSupported = (initial !== undefined && initial.requests !== undefined) || (initial === undefined && options.household.requestsAllowedSupported);
            if (child || initial) {
                const noLimit = translate("settings.noLimit");
                const ratings = initial ? [
                    pickerOption("", translate("profiles.access.anyRating")), pickerOption("G", translate("newProfile.rating.g")), pickerOption("6", "6 / FSK 6"),
                    pickerOption("PG", translate("newProfile.rating.pg")), pickerOption("12", "12 / 12A / FSK 12"), pickerOption("PG-13", translate("newProfile.rating.pg13")),
                    pickerOption("15", "15 / MA 15+"), pickerOption("16", "16"), pickerOption("R", translate("newProfile.rating.r")),
                ] : CONTENT_RATINGS.map(([value, message]) => pickerOption(value, translate(message)));
                const currentRating = ratings.find(([value]) => value === rating)?.[1] ?? rating;
                if (!ratings.some(([value]) => value === rating)) ratings.push(pickerOption(rating, rating));
                setting("create-rating", "newProfile.rating", currentRating, () => undefined, undefined, ratings, value => { access.rating = String(value ?? ""); }, rating);
                if (initial) {
                    if (initial.age !== undefined) {
                        const age = access.age ?? null;
                        const ages = [pickerOption(null, noLimit), ...Array.from({ length: 21 }, (_, index) => pickerOption(index + 1, integerText(index + 1)))];
                        if (age !== null && !ages.some(([value]) => value === age)) ages.push(pickerOption(age, integerText(age)));
                        setting("edit-age", "profiles.edit.age", age === null ? noLimit : integerText(age), () => undefined, undefined, ages, value => { access.age = value === null ? null : Number(value); }, age);
                        if (age && initial.requireAge !== undefined) setting("edit-require-age", "profiles.edit.requireAge", access.requireAge === true, () => { access.requireAge = !access.requireAge; });
                    }
                    const quality = [pickerOption("", noLimit), pickerOption("1080p", "1080p"), pickerOption("2160p", "4K (2160p)")];
                    if (access.quality !== "" && !quality.some(([value]) => value === access.quality)) quality.push(pickerOption(access.quality, access.quality));
                    setting("edit-quality", "profiles.edit.quality", quality.find(([value]) => value === access.quality)?.[1] ?? access.quality, () => undefined, undefined, quality, value => { access.quality = String(value ?? ""); }, access.quality);
                    allowedTitlesRow();
                }
                if (requestsSupported) setting("edit-requests", "newProfile.requestsAllowed", access.requests === true,
                    () => { draft.setRequestsAllowed(!access.requests); }, "newProfile.requestsAllowedHelp");
                if (!profile?.isPrimary) setting("create-libraries", "newProfile.restrict", restricted, () => { access.restricted = !restricted; });
                if (restricted && !profile?.isPrimary) {
                    const slot = el("div", "profile-library-options");
                    const firstRow = row;
                    let previous: Control[] = [];
                    drawLibraries = () => {
                        const active = document.activeElement;
                        const key = active instanceof HTMLElement ? active.dataset.focus : undefined;
                        for (const old of previous) { const index = controls.indexOf(old); if (index >= 0) controls.splice(index, 1); }
                        const content: HTMLElement[] = [];
                        previous = [];
                        if (libraries === undefined) {
                            content.push(el("p", "signin-text", librariesFailed ? translate("newProfile.librariesFailedDetail", { message: librariesError }) : translate("newProfile.librariesLoading")));
                            if (librariesFailed) { const retry = { ...button("libraries-retry", translate("profiles.access.retry"), loadLibraries), row: firstRow }; previous.push(retry); content.push(retry.element); }
                        } else if (libraries.length === 0) {
                            content.push(el("p", "signin-text", translate("newProfile.librariesEmpty")));
                        } else {
                            content.push(el("h2", "profile-create-label profile-create-subheading", translate("newProfile.allowed")));
                            for (const library of libraries) {
                                const control = { ...button(`library:${library.id}`, library.name, () => {
                                    if (submitting) return;
                                    if (allowed.has(library.id)) allowed.delete(library.id); else allowed.add(library.id);
                                    drawLibraries?.();
                                }), row: firstRow + previous.length };
                                control.element.className = "browse-button profile-settings-row";
                                control.element.setAttribute("role", "switch");
                                control.element.setAttribute("aria-label", library.name);
                                control.element.setAttribute("aria-checked", String(allowed.has(library.id)));
                                control.element.replaceChildren(el("span", "settings-row-title", library.name));
                                const indicator = el("span", "settings-switch");
                                indicator.setAttribute("aria-hidden", "true");
                                control.element.appendChild(indicator);
                                previous.push(control); content.push(control.element);
                            }
                        }
                        slot.replaceChildren(...content);
                        const actionRow = firstRow + previous.length;
                        for (let index = 0; index < controls.length; index++) {
                            const control = controls[index];
                            if (control?.key === "create-submit") controls[index] = { ...control, row: actionRow };
                            if (control?.key === "delete-profile") controls[index] = { ...control, row: actionRow + 1 };
                        }
                        const index = controls.findIndex(control => control.key === "create-submit");
                        controls.splice(index < 0 ? controls.length : index, 0, ...previous);
                        if (active !== null && !active.isConnected) (controls.find(control => control.key === key) ?? controls.find(control => control.key === "create-submit"))?.element.focus();
                    };
                    column.appendChild(slot);
                }
            } else if (requestsSupported) setting("edit-requests", "newProfile.requestsAllowed", access.requests === true,
                () => { draft.setRequestsAllowed(!access.requests); }, "newProfile.requestsAllowedHelp");
        }
        const submit = rowButton("create-submit", profile ? translate("common.save") : submitting ? "Creating profile" : translate("newProfile.create"), () => {
            draft.name = nameInput.value; draft.pin = pinInput.value;
            if (!isValid()) return;
            if (profile && Object.keys(draft.patch()).length === 0) {
                finish();
                return;
            }
            const changingLibraries = profile ? draft.patch().library_restrictions_enabled : child && restricted;
            if (changingLibraries && (libraries === undefined || allowed.size === 0)) {
                alert = { title: translate("newProfile.error.libraryTitle"), message: translate("newProfile.error.library"), returnFocus: "create-libraries" };
                render();
                return;
            }
            if (profile) {
                void submitEdit("save");
                draft.pin = ""; pinInput.value = "";
                return;
            }
            const body: ProfileCreateBody = { name: draft.name.trim(), ...(draft.avatar && { avatar: draft.avatar }), ...(draft.pin && { pin: draft.pin }),
                ...(!bootstrap ? { is_child: child, ...(child ? { max_content_rating: rating, library_restrictions_enabled: restricted, ...(restricted ? { allowed_library_ids: [...allowed].sort() } : {}) } : {}),
                    ...(options.household.requestsAllowedSupported && !access.requests ? { requests_allowed: false } : {}) } : {}) };
            submitting = true; draft.pin = ""; pinInput.value = "";
            syncPinHint();
            updatePreview();
            submit.element.setAttribute("aria-disabled", "false");
            submit.element.textContent = "Creating profile";
            markEnglishOnly(submit.element, "Creating profile");
            void management.create(body, controller.signal).then(profile => { if (!ended) finish(profile.id); }, (failure: unknown) => {
                if (ended) return;
                const httpStatus = failure instanceof ApiError ? failure.status : undefined;
                const certain = httpStatus !== undefined && [400, 403, 409, 422].includes(httpStatus);
                if (certain) {
                    submitting = false;
                    const title = httpStatus !== undefined && [403, 409, 422].includes(httpStatus)
                        ? translate("newProfile.refused.title")
                        : translate("newProfile.error.title");
                    alert = { title, message: errorMessage(errorState(failure)), returnFocus: "create-name" };
                    render();
                } else showProblem("The request may already have created this profile. Check the profile list before trying again.");
            });
        });
        if (submitting && !profile) markEnglishOnly(submit.element, "Creating profile");
        const syncValidity = (): void => {
            const changed = profile === undefined || Object.keys(draft.patch()).length > 0;
            const navigationDisabled = !submitting && (!isValid() || (profile !== undefined && !changed));
            submit.element.setAttribute("aria-disabled", String(!submitting && !isValid()));
            if (navigationDisabled) submit.element.setAttribute("data-navigation-disabled", "true");
            else submit.element.removeAttribute("data-navigation-disabled");
        };
        syncValidity();
        submit.element.classList.add("profile-create-submit");
        column.appendChild(actions([submit]));
        if (profile && !profile.isPrimary) {
            row++;
            const remove = rowButton("delete-profile", translate("profiles.delete.option"), () => {
                alert = { deleteName: profile.name, scrollTop: column.scrollTop };
                render();
            });
            remove.element.className = "browse-button profile-settings-row profile-delete-row";
            remove.element.replaceChildren(el("span", "settings-row-title", translate("profiles.delete.option")));
            column.appendChild(remove.element);
        }
        const preview = el("div", "profile-create-preview");
        const tilePreview = el("div", "profile-create-preview-tile");
        const previewHint = el("p", "profile-create-preview-hint", translate("newProfile.preview"));
        preview.append(tilePreview, previewHint);
        const updatePreview = (): void => {
            const previewName = draft.name === "" ? translate("newProfile.previewName") : draft.name;
            const avatar = profileAvatar({ id: profile?.id ?? "preview", name: previewName, hasPin: draft.pin !== "", isPrimary: false, isChild: child,
                avatarUrl: draft.avatarUrl, avatar: draft.avatar }, options.server.server.http.base.baseUrl);
            const face = el("span", "profile-face");
            face.appendChild(avatar);
            if (child) face.appendChild(el("span", "profile-child", translate("profiles.kids")));
            tilePreview.replaceChildren(face, el("h2", "profile-name", previewName));
            previewHint.hidden = draft.name.trim() !== "";
        };
        nameInput.addEventListener("focus", () => {
            if (initialNameFocus) initialNameFocus = false;
            else pictureFocusTaken = true;
        });
        nameInput.addEventListener("input", () => { pictureFocusTaken = true; draft.name = nameInput.value; updatePreview(); syncValidity(); });
        pinInput.addEventListener("input", () => { draft.pin = pinInput.value.replace(/\D/g, "").slice(0, 4); pinInput.value = draft.pin; syncPinHint(); updatePreview(); syncValidity(); });
        updatePreview();
        const header = el("div", "profile-create-header");
        const headerCancel = { ...button("create-header-cancel", translate("common.cancel"), cancel), row: -Infinity };
        const closeIcon = el("span", "profile-create-cancel-icon");
        closeIcon.setAttribute("aria-hidden", "true");
        closeIcon.innerHTML = '<svg viewBox="0 0 16 16"><path d="M3 3l10 10M13 3 3 13"/></svg>';
        headerCancel.element.prepend(closeIcon);
        controls.unshift(headerCancel);
        const heading = el("div", "profile-create-heading");
        heading.appendChild(el("h1", "profile-create-title", translate(profile ? "profiles.edit.title" : "newProfile.title")));
        heading.appendChild(el("p", "profile-create-subtitle", translate(profile ? "profiles.edit.subtitle" : "newProfile.pickLook")));
        header.append(heading, headerCancel.element);
        const body = el("div", "profile-create-body"); body.append(preview, column);
        redrawer = () => {
            if (pickerOpen) return;
            const active = document.activeElement;
            const currentFocus = active instanceof HTMLElement ? active.dataset.focus : undefined;
            render(currentFocus ?? focus);
        };
        if (alert !== undefined) {
            drawLibraries?.();
            updateLibraries = () => undefined;
            if ("deleteName" in alert) {
                const confirmation = alert;
                const dismiss = (): void => { if (!submitting) { alert = undefined; render("delete-profile", confirmation.scrollTop); } };
                const back = button("cancel-delete", translate("common.cancel"), dismiss);
                const remove = button("confirm-delete", translate("profiles.delete.option"), () => {
                    if (alert === confirmation) void submitEdit("delete");
                });
                const content = centredDialog({ style: "confirmation", id: "profile-delete", title: translate("profiles.delete.confirmTitle", { name: isolated(confirmation.deleteName) }),
                    message: translate("profiles.delete.body"), buttons: [back.element, remove.element], destructive: remove.element, behind: [header, body] });
                content.find(node => node.getAttribute("role") === "alertdialog")?.classList.add("profile-delete-confirmation");
                options.show({
                    name: "profile-create:alert",
                    content,
                    controls: [{ ...back, row: 0 }, { ...remove, row: 0 }],
                    focus: back.key, back: dismiss, translated: true,
                }, focus === remove.key ? remove.key : back.key);
                column.scrollTop = confirmation.scrollTop;
                return;
            }
            const currentAlert = alert;
            const dismiss = (): void => {
                if (currentAlert.reload) { finish(); return; }
                alert = undefined;
                render(currentAlert.returnFocus);
            };
            const ok = button("refusal-ok", translate("newProfile.ok"), dismiss);
            options.show({
                name: "profile-create:alert",
                content: centredDialog({
                    style: "alert",
                    id: "profile-create-refused",
                    title: currentAlert.title,
                    message: currentAlert.message,
                    buttons: [ok.element],
                    behind: [header, body],
                }),
                controls: [ok],
                focus: "refusal-ok",
                back: dismiss,
                translated: true,
            }, "refusal-ok");
            return;
        }
        const availableFocus = controls.some(control => control.key === focus)
            ? focus
            : style === "initials" ? "style:initials" : controls[0]?.key ?? focus;
        options.show({ name: "profile-create", content: [header, body], controls, focus: availableFocus, back: cancel, translated: true }, availableFocus);
        updateLibraries = drawLibraries ?? (() => undefined);
        drawLibraries?.();
        if (scrollTop !== undefined) {
            controls.find(control => control.key === availableFocus)?.element.focus({ preventScroll: true });
            column.scrollTop = scrollTop;
        }
    };

    const openForm = (): void => {
        if (draft.initial?.farmAvatarsSupported ?? options.household.farmAvatarsSupported) {
            const authority = options.server.session.authoritySignal;
            void options.server.session.call({ ...operations.getAvatarCatalog(shownLanguage()), profileScoped: false, signal: controller.signal })
                .catch(() => "built-in" as const).then(result => {
                    if (ended || authority.aborted) return;
                    pictures = result;
                    if (!alert) insertPictures?.();
                });
        } else {
            pictures = "dicebear";
            if (!draft.initial) draft.chooseAvatar(profilePresets(style, batch)[0]);
        }
        render(pictures === "dicebear" ? "preset:0" : "create-name");
        if (!bootstrap && !draft.initial?.profile.isPrimary) loadLibraries();
    };

    const ready = (): void => {
        if (options.editId === undefined) { openForm(); return; }
        const loading = el("div", "profile-loading-body", translate("profiles.loading"));
        loading.tabIndex = -1;
        loading.setAttribute("role", "status");
        options.show({ name: "profiles-loading", content: [loading], controls: [{ key: "loading", element: loading }], focus: "loading", back: cancel, translated: true });
        void management.openEditor(options.editId, controller.signal).then(fresh => {
            if (ended) return;
            draft = fresh;
            openForm();
            void checkAllowances();
        }, failure => { if (!ended) showProblem(errorMessage(errorState(failure))); });
    };
    const begin = management.begin(options.household.items);
    if (begin === "ready") ready();
    else if (begin === "pin_required" && management.primaryProfile !== undefined) {
        const primary = management.primaryProfile;
        const screen = pinScreen(primary, options.server.server.http.base.baseUrl, [], pin => {
            void management.verifyPin(pin, controller.signal).then(result => {
                if (ended) return;
                if (result.status === "verified") ready();
                else screen.reject(pinProblem(result), result.status === "wrong_pin" || result.status === "locked");
            }, () => { if (!ended) screen.reject("The PIN could not be checked. Try again.", false); });
        }, () => finish());
        options.show(screen.screen);
    } else showProblem(begin === "primary_missing" ? translate("profiles.error.noPrimaryManage") : "Profile management ended. Choose a profile again.");
    return { destroy };
}
