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
import { pinProblem, pinScreen } from "./pinScreen.ts";
import { profileAvatar } from "./profilePicker.ts";
import { builtInAvatars, PROFILE_STYLES, profilePresets } from "./profilePresets.ts";
import { field, textInput } from "./marquee.ts";
import { actions, button, el, type Control, type Screen } from "./screen.ts";
import { lateRedraw } from "./selectRelease.ts";
import { navigationIcon } from "./navigationIcon.ts";

const CONTENT_RATINGS = [
    ["G", "newProfile.rating.g"],
    ["PG", "newProfile.rating.pg"],
    ["PG-13", "newProfile.rating.pg13"],
    ["R", "newProfile.rating.r"],
] as const satisfies readonly (readonly [string, MessageKey])[];

type AccessPicker = "rating" | "age" | "quality";
interface AccessPickerState {
    readonly kind: AccessPicker;
    readonly rowKey: string;
    readonly title: string;
    readonly selected: string;
    readonly options: readonly { readonly id: string; readonly label: string }[];
}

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
    let alert: { readonly deleteName: string } | { readonly title: string; readonly message: string; readonly returnFocus: string; readonly reload?: boolean } | undefined;
    let pickerState: AccessPickerState | undefined;
    let updateLibraries = (): void => undefined;
    let redrawer: (() => void) | undefined;

    let blurTimer: number | undefined;
    let blurredField: HTMLInputElement | undefined;
    let catalogWaiting = false;
    let initialNameFocus = true;
    let pictureFocusTaken = false;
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
        const initial = draft.initial;
        const profile = initial?.profile;
        const child = draft.isChild;
        const access = draft.access;
        const { allowed, restricted, rating } = access;
        catalogWaiting = false;
        cancelPendingResume();
        late.clear();
        const rowControls: Control[] = [];
        updateLibraries = () => undefined;
        let row = 0;
        let drawLibraries: (() => void) | undefined;
        let submitControl: Control | undefined;
        let deleteControl: Control | undefined;
        const column = el("div", "profile-create-controls");
        const section = (title: string, content: HTMLElement, trailing?: HTMLElement): HTMLElement => {
            const block = el("section", "profile-create-section");
            const heading = el("div", "profile-create-section-heading");
            heading.appendChild(el("h2", "profile-create-label", title));
            if (trailing !== undefined) heading.appendChild(trailing);
            block.append(heading, content);
            return block;
        };
        const sortRows = (): void => {
            rowControls.sort((left, right) => (left.row ?? 0) - (right.row ?? 0));
        };
        const advanceRow = (): void => { row++; };
        const rowButton = (key: string, label: string, run: () => void, at = row): Control => {
            let control: Control;
            control = { ...button(key, label, () => { if (!ended && !submitting && !alert && control.element.getAttribute("aria-disabled") !== "true") run(); }), row: at };
            rowControls.push(control);
            return control;
        };
        const settingsChevron = (): SVGSVGElement => {
            const icon = navigationIcon("chevron-right");
            icon.classList.add("profile-settings-chevron");
            icon.setAttribute("viewBox", "7 3 12 18");
            icon.setAttribute("stroke-width", "2.5");
            icon.setAttribute("stroke-linecap", "round");
            icon.setAttribute("stroke-linejoin", "round");
            return icon;
        };
        const settingsRow = (control: Control, title: string, value?: string, checked?: boolean): void => {
            control.element.classList.add("profile-settings-row");
            if (checked === undefined) {
                control.element.replaceChildren(el("span", "settings-row-title", title), el("span", "settings-row-value", value ?? ""), settingsChevron());
                return;
            }
            const state = translate(checked ? "newProfile.on" : "newProfile.off");
            control.element.setAttribute("role", "switch");
            control.element.setAttribute("aria-checked", String(checked));
            control.element.setAttribute("aria-label", `${title}: ${state}`);
            control.element.replaceChildren(el("span", "settings-row-title", title), el("span", "settings-switch"));
        };
        const presetGrid = (presets: readonly { reference: string; label: string; url?: string }[], firstRow: number): HTMLElement => {
            const grid = el("div", "profile-preset-grid");
            presets.forEach(({ reference, label, url }, index) => {
                const control = rowButton(`preset:${index}`, label, () => {
                    if (pictures !== "dicebear" && draft.avatar === reference) draft.chooseAvatar();
                    else draft.chooseAvatar(reference, url);
                    render(`preset:${index}`);
                }, firstRow + Math.floor(index / 6));
                control.element.className = "profile-preset";
                control.element.setAttribute("aria-pressed", String(draft.avatar === reference));
                const avatar = profileAvatar({ id: `preset-${index}`, name: draft.name, hasPin: false, isPrimary: false, isChild: child,
                    avatar: reference, avatarUrl: url }, options.server.server.http.base.baseUrl, 88);
                avatar.style.background = "none";
                avatar.querySelector(".navigation-avatar-fallback")?.remove();
                control.element.appendChild(avatar);
                grid.appendChild(control.element);
            });
            return grid;
        };
        if (pictures === "dicebear") {
            const styles = el("div", "profile-style-row");
            const stylesToShow = PROFILE_STYLES.filter(([id]) => !(profile !== undefined && id === "initials"));
            for (const [id, key] of stylesToShow) {
                const control = rowButton(`style:${id}`, translate(key), () => {
                    style = id;
                    if (id === "initials") draft.chooseAvatar();
                    else if (!profile) draft.chooseAvatar(profilePresets(style, batch)[0]);
                    render(`style:${id}`);
                });
                control.element.setAttribute("aria-pressed", String(style === id));
                styles.appendChild(control.element);
            }
            advanceRow();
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
                advanceRow();
                column.appendChild(section(translate("profiles.form.avatar"), presetGrid(presets, row), shuffle.element));
                row += Math.ceil(presets.length / 6);
            } else column.appendChild(section(translate("profiles.form.avatar"), el("p", "signin-text", translate("profiles.form.initialsTitle"))));
        } else {
            // Add only the picture rows above row zero. A late read must leave the IME, inputs and held Select intact.
            insertPictures = () => {
                if (pictures === "loading" || pictures === "dicebear" || column.querySelector(".profile-farm-pictures") !== null) return;
                const groups = pictures === "built-in" ? builtInAvatars() : pictures;
                const category = groups.find(group => group.id === categoryId) ??
                    groups.find(group => group.presets.some(preset => preset.reference === draft.avatar)) ?? groups[0];
                if (!category) return;
                categoryId = category.id;
                const firstRow = -Math.ceil(category.presets.length / 6);
                const content = el("div", "profile-farm-pictures");
                const categories = el("div", "profile-style-row");
                for (const group of groups) {
                    const key = `category:${group.id}`;
                    const chip = rowButton(key, group.label, () => { categoryId = group.id; render(key); }, firstRow - 1);
                    chip.element.setAttribute("aria-pressed", String(category === group));
                    categories.appendChild(chip.element);
                }
                content.append(categories, presetGrid(category.presets, firstRow));
                const active = document.activeElement;
                const shouldFocusPreset = active instanceof HTMLInputElement && active.dataset.focus === "create-name" && !pictureFocusTaken;
                column.prepend(section(translate("profiles.form.avatar"), content));
                if (active instanceof HTMLElement && column.contains(active)) {
                    const overflow = active.getBoundingClientRect().bottom - column.getBoundingClientRect().bottom;
                    if (overflow > 0) column.scrollTop += overflow;
                }
                if (shouldFocusPreset) rowControls.find(control => control.key === "preset:0")?.element.focus();
                sortRows();
            };
            insertPictures();
        }
        if (profile !== undefined) {
            const selected = draft.avatar === "" && draft.avatarUrl === undefined;
            const initials = rowButton("avatar-initials", translate("profiles.avatarStyle.initials"), () => {
                draft.chooseAvatar();
                render("avatar-initials", column.scrollTop);
            });
            settingsRow(initials, translate("profiles.avatarStyle.initials"));
            const checkmark = el("span", "profile-settings-checkmark", "✓");
            checkmark.hidden = !selected;
            checkmark.setAttribute("aria-hidden", "true");
            initials.element.replaceChildren(el("span", "settings-row-title", translate("profiles.avatarStyle.initials")), checkmark);
            column.appendChild(initials.element);
            advanceRow();
        }
        const nameInput = textInput("create-profile-name", "create-name", translate("newProfile.namePlaceholder"), translate("newProfile.namePlaceholder"), draft.name);
        nameInput.maxLength = 64;
        nameInput.autocomplete = "off";
        const nameControl: Control = { key: "create-name", element: nameInput, row: row++, done: "create-pin" };
        rowControls.push(nameControl);
        column.appendChild(section(translate("newProfile.name"), field(nameInput, "person")));
        const pinInput = textInput("create-profile-pin", "create-pin", translate("newProfile.pinPlaceholder"), translate("newProfile.pinPlaceholder"), draft.pin);
        pinInput.type = "password";
        pinInput.inputMode = "numeric";
        pinInput.maxLength = 4;
        pinInput.autocomplete = "off";
        const pinAcceptable = (): boolean => draft.pin === "" || /^\d{4}$/.test(draft.pin);
        const pinHint = el("p", "profile-create-pin-hint", translate(profile ? "profiles.error.pinLength" : "newProfile.pinHint"));
        pinHint.id = "profile-create-pin-hint";
        pinHint.setAttribute("role", "status");
        pinInput.setAttribute("aria-describedby", pinHint.id);
        const syncPinHint = (): void => { pinHint.hidden = pinAcceptable(); };
        syncPinHint();
        if (!draft.removePin) {
            rowControls.push({ key: "create-pin", element: pinInput, row: row++, done: profile?.hasPin ? "edit-remove-pin" : "create-submit" });
            const pinBlock = el("div", "profile-create-pin-block");
            pinBlock.append(field(pinInput, "lock"), pinHint);
            column.appendChild(section(translate(profile?.hasPin ? "profiles.edit.pinLabel" : "newProfile.pin"), pinBlock));
        }
        const addToggle = (key: string, label: MessageKey, value: boolean, change: () => void, detail?: MessageKey): void => {
            const control = rowButton(key, translate(label), () => { change(); render(key, column.scrollTop); });
            settingsRow(control, translate(label), undefined, value);
            const group = el("div", "profile-create-switch");
            group.appendChild(control.element);
            if (detail !== undefined) group.appendChild(el("p", "profile-create-switch-detail", translate(detail)));
            column.appendChild(group);
            advanceRow();
        };
        const accessPickerOptions = (kind: AccessPicker): readonly { readonly id: string; readonly label: string }[] => {
            let ids: string[];
            if (kind === "rating") {
                ids = initial ? ["", "G", "6", "PG", "12", "PG-13", "15", "16", "R"] : CONTENT_RATINGS.map(([value]) => value);
            } else if (kind === "age") {
                ids = ["", ...Array.from({ length: 21 }, (_unused, index) => String(index + 1))];
            } else {
                ids = ["", "1080p", "2160p"];
            }
            const selected = kind === "rating" ? access.rating : kind === "quality" ? access.quality : access.age === null ? "" : String(access.age ?? "");
            if (selected !== "" && !ids.includes(selected)) ids = [selected, ...ids];
            return ids.map(id => ({
                id,
                label: id === "" ? translate("settings.noLimit") : kind === "rating" ? (CONTENT_RATINGS.find(([value]) => value === id) === undefined ? id : translate(CONTENT_RATINGS.find(([value]) => value === id)![1])) : id,
            }));
        };
        const pickerLabel = (picker: AccessPicker, value: string): string => {
            const selected = accessPickerOptions(picker).find(option => option.id === value);
            return selected?.label ?? (value === "" ? translate("settings.noLimit") : value);
        };
        const addPicker = (key: string, label: MessageKey, value: string, picker: AccessPicker): void => {
            const known = pickerLabel(picker, value);
            const control = rowButton(key, translate(label), () => {
                const options = accessPickerOptions(picker);
                const selected = picker === "rating" ? access.rating : picker === "quality" ? access.quality : access.age === null ? "" : String(access.age ?? "");
                pickerState = { kind: picker, rowKey: key, title: translate(label), selected, options };
                render(key, column.scrollTop);
            });
            settingsRow(control, translate(label), known);
            column.appendChild(control.element);
            advanceRow();
        };
        if (profile?.hasPin) {
            addToggle("edit-remove-pin", "profiles.edit.removePin", draft.removePin, () => {
                draft.removePin = !draft.removePin;
                draft.pin = "";
            });
        }
        if (!bootstrap) {
            const childControl = rowButton("create-child", translate("newProfile.child"), () => {
                draft.isChild = !draft.isChild;
                render("create-child", column.scrollTop);
            });
            settingsRow(childControl, translate("newProfile.child"), undefined, child);
            const childGroup = el("div", "profile-create-switch");
            const switchDetail = el("p", "profile-create-switch-detail", translate("newProfile.childDetail"));
            switchDetail.id = "profile-create-child-detail";
            childControl.element.setAttribute("aria-describedby", switchDetail.id);
            childGroup.append(childControl.element, switchDetail);
            column.appendChild(childGroup);
            advanceRow();
            if (child || initial) {
                addPicker("create-rating", "newProfile.rating", rating, "rating");
                if (initial?.age !== undefined) {
                    const age = access.age ?? 0;
                    addPicker("edit-age", "profiles.edit.age", age ? integerText(age) : translate("settings.noLimit"), "age");
                    if (age && initial.requireAge !== undefined) addToggle("edit-require-age", "profiles.edit.requireAge", access.requireAge === true, () => { access.requireAge = !access.requireAge; });
                }
                if (initial) addPicker("edit-quality", "profiles.edit.quality", access.quality || translate("settings.noLimit"), "quality");
            }
            const requestsSupported = initial === undefined ? options.household.requestsAllowedSupported : initial.requests !== undefined;
            if (requestsSupported) addToggle("edit-requests", "newProfile.requestsAllowed", access.requests === true, () => { draft.setRequestsAllowed(!access.requests); }, "newProfile.requestsAllowedHelp");
            if (child || initial) {
                if (!profile?.isPrimary) {
                    const restrictControl = rowButton("create-libraries", translate("newProfile.restrict"), () => {
                        access.restricted = !access.restricted;
                        render("create-libraries", column.scrollTop);
                    });
                    settingsRow(restrictControl, translate("newProfile.restrict"), undefined, restricted);
                    column.appendChild(restrictControl.element);
                    advanceRow();
                    if (restricted) {
                        const slot = el("div", "profile-library-options");
                        const firstRow = row;
                        drawLibraries = () => {
                            const active = document.activeElement;
                            const activeKey = active instanceof HTMLElement ? active.dataset.focus : undefined;
                            for (let index = rowControls.length - 1; index >= 0; index--) {
                                const key = rowControls[index]?.key;
                                if (key === "libraries-retry" || key?.startsWith("library:")) rowControls.splice(index, 1);
                            }
                            const content: HTMLElement[] = [];
                            let count = 0;
                            if (libraries === undefined) {
                                content.push(el("p", "signin-text", librariesFailed ? translate("newProfile.librariesFailedDetail", { message: librariesError }) : translate("newProfile.librariesLoading")));
                                if (librariesFailed) {
                                    const retry = rowButton("libraries-retry", translate("profiles.access.retry"), loadLibraries, firstRow);
                                    content.push(retry.element);
                                    count = 1;
                                }
                            } else if (libraries.length === 0) {
                                content.push(el("p", "signin-text", translate("newProfile.librariesEmpty")));
                            } else {
                                content.push(el("p", "profile-create-subheading", translate("newProfile.allowed")));
                                for (const library of libraries) {
                                    const control = rowButton(`library:${library.id}`, library.name, () => {
                                        if (allowed.has(library.id)) allowed.delete(library.id); else allowed.add(library.id);
                                        const focused = document.activeElement;
                                        const scroll = column.scrollTop;
                                        render(control.key, scroll);
                                        if (focused instanceof HTMLElement && focused.dataset.focus === control.key) document.querySelector<HTMLElement>(`[data-focus="${control.key}"]`)?.focus();
                                    }, firstRow + count);
                                    settingsRow(control, library.name, undefined, allowed.has(library.id));
                                    content.push(control.element);
                                    count++;
                                }
                            }
                            slot.replaceChildren(...content);
                            if (submitControl !== undefined) {
                                const submitIndex = rowControls.findIndex(control => control.key === submitControl?.key);
                                if (submitIndex >= 0) rowControls[submitIndex] = { ...submitControl, row: firstRow + count };
                                if (deleteControl !== undefined) {
                                    const deleteIndex = rowControls.findIndex(control => control.key === deleteControl?.key);
                                    if (deleteIndex >= 0) rowControls[deleteIndex] = { ...deleteControl, row: firstRow + count + 1 };
                                }
                            } else row = firstRow + count;
                            rowControls.sort((left, right) => (left.row ?? 0) - (right.row ?? 0));
                            if (activeKey !== undefined && (active === null || !active.isConnected)) {
                                rowControls.find(control => control.key === activeKey)?.element.focus();
                            }
                        };
                        drawLibraries();
                        column.appendChild(slot);
                    }
                }
            }
        }
        const needsLibraries = !bootstrap && !profile?.isPrimary && (profile === undefined
            ? restricted
            : restricted && draft.patch().library_restrictions_enabled === true && allowed.size === 0);
        const isValid = (): boolean => draft.name.trim() !== "" && pinAcceptable() && (!needsLibraries || (libraries !== undefined && allowed.size > 0));
        const changed = (): boolean => profile === undefined || Object.keys(draft.patch()).length > 0;
        const submit = rowButton("create-submit", profile ? translate("common.save") : submitting ? "Creating profile" : translate("newProfile.create"), () => {
            draft.name = nameInput.value;
            draft.pin = pinInput.value;
            if (!isValid()) {
                if (needsLibraries) {
                    alert = { title: translate("newProfile.error.libraryTitle"), message: translate("newProfile.error.library"), returnFocus: "create-libraries" };
                    render("create-libraries", column.scrollTop);
                }
                return;
            }
            if (profile && !changed()) { finish(); return; }
            if (profile) {
                void submitEdit("save");
                draft.pin = "";
                pinInput.value = "";
                return;
            }
            const body: ProfileCreateBody = { name: draft.name.trim(), ...(draft.avatar && { avatar: draft.avatar }), ...(draft.pin && { pin: draft.pin }),
                ...(!bootstrap ? { is_child: child, ...(child ? { max_content_rating: rating, library_restrictions_enabled: restricted, ...(restricted ? { allowed_library_ids: [...allowed].sort() } : {}) } : {}),
                    ...(options.household.requestsAllowedSupported && !access.requests ? { requests_allowed: false } : {}) } : {}) };
            submitting = true;
            draft.pin = "";
            pinInput.value = "";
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
        submitControl = submit;
        if (submitting && !profile) markEnglishOnly(submit.element, "Creating profile");
        submit.element.classList.add("profile-primary-action");
        const syncValidity = (): void => {
            const disabled = !submitting && (!isValid() || (profile !== undefined && !changed()));
            submit.element.setAttribute("aria-disabled", String(disabled));
            if (disabled) submit.element.setAttribute("data-navigation-disabled", "true");
            else submit.element.removeAttribute("data-navigation-disabled");
        };
        syncValidity();
        column.appendChild(submit.element);
        advanceRow();
        if (profile && !profile.isPrimary) {
            const remove = rowButton("delete-profile", translate("profiles.delete.option"), () => {
                alert = { deleteName: profile.name };
                render("delete-profile", column.scrollTop);
            });
            deleteControl = remove;
            remove.element.classList.add("profile-settings-row", "profile-settings-destructive");
            column.appendChild(remove.element);
            advanceRow();
        }
        const preview = el("div", "profile-create-preview");
        const tilePreview = el("div", "profile-create-preview-tile");
        const previewHint = el("p", "profile-create-preview-hint", translate("newProfile.preview"));
        preview.append(tilePreview, previewHint);
        const updatePreview = (): void => {
            const previewName = draft.name === "" ? translate("newProfile.previewName") : draft.name;
            const avatar = profileAvatar({ id: profile?.id ?? "new-profile", name: previewName, hasPin: draft.pin !== "", isPrimary: false, isChild: child,
                avatarUrl: draft.avatarUrl, avatar: draft.avatar }, options.server.server.http.base.baseUrl);
            if (child) avatar.appendChild(el("span", "profile-child", translate("profiles.kids")));
            tilePreview.replaceChildren(avatar, el("h2", "profile-name", previewName));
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
        rowControls.push(headerCancel);
        const heading = el("div", "profile-create-heading");
        heading.appendChild(el("h1", "profile-create-title", translate(profile ? "profiles.edit.title" : "newProfile.title")));
        heading.appendChild(el("p", "profile-create-subtitle", translate(profile ? "profiles.edit.subtitle" : "newProfile.pickLook")));
        header.append(heading, headerCancel.element);
        const body = el("div", "profile-create-body"); body.append(preview, column);
        redrawer = () => {
            const active = document.activeElement;
            const currentFocus = active instanceof HTMLElement ? active.dataset.focus : undefined;
            render(currentFocus ?? focus, column.scrollTop);
        };
        updateLibraries = () => {
            const active = document.activeElement;
            if (editing()) { catalogWaiting = true; return; }
            render(active instanceof HTMLElement ? active.dataset.focus : focus, column.scrollTop);
        };
        const mainContent = [header, body];
        if (pickerState !== undefined) {
            const currentPicker = pickerState;
            const overlay = el("div", "settings-modal-scrim profile-access-picker-scrim");
            const card = el("div", "settings-modal settings-controls profile-access-picker");
            card.setAttribute("role", "dialog");
            card.setAttribute("aria-modal", "true");
            card.setAttribute("aria-label", currentPicker.title);
            const title = el("h1", "browse-title settings-picker-title", currentPicker.title);
            const hint = el("p", "settings-picker-subtitle", translate("settings.picker.chooseOption"));
            const list = el("div", "settings-modal-options");
            const pickerControls: Control[] = [];
            for (const option of currentPicker.options) {
                const selected = option.id === currentPicker.selected;
                const control = { ...button(`picker:${currentPicker.kind}:${option.id || "none"}`, option.label, () => {
                    if (pickerState !== currentPicker) return;
                    if (currentPicker.kind === "rating") access.rating = option.id;
                    else if (currentPicker.kind === "quality") access.quality = option.id;
                    else access.age = option.id === "" ? null : Number(option.id);
                    pickerState = undefined;
                    render(currentPicker.rowKey, column.scrollTop);
                }), row: pickerControls.length };
                control.element.classList.add("browse-button");
                control.element.setAttribute("role", "radio");
                control.element.setAttribute("aria-checked", String(selected));
                control.element.setAttribute("aria-label", option.label);
                control.element.replaceChildren(el("span", "settings-option-label", option.label));
                const checkmark = el("span", "settings-checkmark");
                checkmark.hidden = !selected;
                checkmark.setAttribute("aria-hidden", "true");
                control.element.appendChild(checkmark);
                pickerControls.push(control);
                list.appendChild(control.element);
            }
            card.append(title, hint, el("div", "settings-picker-divider"), list);
            overlay.appendChild(card);
            const selectedFocus = pickerControls.find(control => control.element.getAttribute("aria-checked") === "true")?.key ?? pickerControls[0]?.key ?? focus;
            const closePicker = (): void => {
                const returnFocus = pickerState?.rowKey ?? focus;
                pickerState = undefined;
                render(returnFocus, column.scrollTop);
            };
            options.show({ name: "profile-create", content: [...mainContent, overlay], controls: pickerControls, focus: selectedFocus, back: closePicker, translated: true }, selectedFocus);
            return;
        }
        sortRows();
        if (alert !== undefined) {
            if ("deleteName" in alert) {
                const confirmation = alert;
                const dismiss = (): void => { if (!submitting) { alert = undefined; render("delete-profile", column.scrollTop); } };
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
                return;
            }
            const currentAlert = alert;
            const dismiss = (): void => {
                if (currentAlert.reload) { finish(); return; }
                alert = undefined;
                render(currentAlert.returnFocus, column.scrollTop);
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
        const availableFocus = rowControls.some(control => control.key === focus)
            ? focus
            : style === "initials" ? "style:initials" : rowControls[0]?.key ?? focus;
        options.show({ name: "profile-create", content: mainContent, controls: rowControls, focus: availableFocus, back: cancel, translated: true }, availableFocus);
        updateLibraries = () => { drawLibraries?.(); };
        if (scrollTop !== undefined) column.scrollTop = scrollTop;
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
