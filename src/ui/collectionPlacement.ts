// silo-apple 9cf66a72 CollectionPlacementModel and TVCollectionPage.
import { ApiError } from "../api/errors.ts";
import type { RequestSpec } from "../api/http.ts";
import { operations } from "../api/operations.ts";
import type { UserLibrary } from "../contracts/v2/catalog.ts";
import type { CollectionDetails, LibraryCollection, PersonalCollectionDetails } from "../contracts/v2/discovery.ts";
import { HOME_SCOPE, type ProfileSectionsScope } from "../contracts/v2/profileSections.ts";
import { translate } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import { errorMessage, errorState, writeMayHaveApplied } from "./errorState.ts";
import { layoutOverrides, pinnedCollectionRow, setCollectionPin } from "./profileHomeLayout.ts";

export interface CollectionPageSource {
    readonly id: string;
    readonly title: string;
    readonly personal: boolean;
    readonly libraryId: string;
    readonly curated?: LibraryCollection | undefined;
    readonly opener?: CollectionDetails | undefined;
}

type Target = ProfileSectionsScope | { readonly kind: "share" };
interface LibraryPin { readonly id: string; readonly name: string; readonly pinned: boolean | undefined }

function unavailable(error: unknown): boolean {
    return error instanceof ApiError && [403, 404, 405, 501].includes(error.status ?? 0);
}

export class CollectionPlacement {
    readonly source: CollectionPageSource;
    private readonly session: NativeSession;
    private readonly authority: AbortSignal;
    private readonly controller = new AbortController();
    private readonly visibleLibraries: () => readonly UserLibrary[];
    private readonly changed: (focus?: "menu" | "more") => void;
    private readonly invalidate: (scope?: ProfileSectionsScope) => void;
    private libraryIds: readonly string[] = [];
    private version: string | undefined;
    private loadedLibraries = false;
    private libraryRead: AbortController | undefined;
    private writing: Target | undefined;
    private failedPin: ProfileSectionsScope | undefined;
    private canonicalTitle: string | undefined;
    details: CollectionDetails | undefined;
    resolved = false;
    loaded = false;
    home: boolean | undefined;
    shared: boolean | undefined;
    libraries: LibraryPin[] = [];
    phase: "closed" | "opening" | "menu" | "saving" = "closed";
    error: string | undefined;

    constructor(session: NativeSession, source: CollectionPageSource, visibleLibraries: () => readonly UserLibrary[],
        changed: (focus?: "menu" | "more") => void, invalidate: (scope?: ProfileSectionsScope) => void) {
        this.session = session;
        this.authority = session.authoritySignal;
        this.source = source;
        this.visibleLibraries = visibleLibraries;
        this.changed = changed;
        this.invalidate = invalidate;
        this.details = source.curated ?? source.opener;
    }

    private get active(): boolean { return !this.controller.signal.aborted && !this.authority.aborted; }
    get title(): string { return this.source.title.trim() || this.canonicalTitle || translate("collections.collection"); }
    get menuVisible(): boolean { return this.phase === "opening" || this.phase === "menu"; }
    get canPlace(): boolean { return !this.source.personal || this.source.libraryId === ""; }
    get offersMore(): boolean { return this.loaded && this.canPlace; }
    get canRetry(): boolean {
        return this.error !== undefined || this.home === undefined || this.libraries.some(lib => lib.pinned === undefined);
    }

    stop(): void {
        if (this.active && this.writing) this.invalidate(this.writing.kind === "share" ? undefined : this.writing);
        this.libraryRead?.abort();
        this.controller.abort();
    }

    private call<T>(spec: RequestSpec<T>, signal = this.controller.signal): Promise<T> {
        this.controller.signal.throwIfAborted();
        this.authority.throwIfAborted();
        return this.session.call({ ...spec, signal, profileScoped: true });
    }

    private async readEditor(sharing?: { version: string; value: boolean }): Promise<PersonalCollectionDetails> {
        let version: string | undefined;
        const capture = (etag: string | undefined) => { version = etag; };
        const result = await this.call(sharing === undefined ? operations.getCollection(this.source.id, capture)
            : operations.setCollectionShared(this.source.id, sharing.version, sharing.value, capture));
        if (this.active) {
            this.details = result;
            this.canonicalTitle = result.name.trim() || undefined;
            this.version = version !== undefined && /^"[^"\s]+"$/.test(version)
                && result.creatorProfileId && result.creatorProfileId === this.session.activeProfile?.id ? version : undefined;
        }
        return result;
    }

    private async readDetails(): Promise<void> {
        const editor = await this.readEditor().catch(() => undefined);
        if (!this.active || this.source.libraryId || !this.version || editor?.isShared === undefined) return;
        this.resolved = true;
        this.changed();
        try {
            if (await this.call(operations.getCollectionCapabilities()) && this.active) this.shared = editor.isShared;
        } catch (error) {
            if (this.active && !unavailable(error)) this.error = errorMessage(errorState(error));
        }
    }

    private async readCurated(): Promise<void> {
        const { id, libraryId, opener } = this.source;
        let record = this.source.curated;
        if (!record && libraryId) {
            const tab = await this.call(operations.getLibraryCollections(libraryId)).catch(() => undefined);
            if (!this.active) return;
            record = tab?.collections.find(collection => collection.id === id);
        }
        this.libraryIds = record?.libraryIds ?? [];
        if (record) this.details = {
            description: record.description ?? opener?.description,
            backdropUrl: record.backdropUrl ?? opener?.backdropUrl,
            backdropThumbhash: record.backdropUrl ? record.backdropThumbhash : opener?.backdropThumbhash,
        };
    }

    private eligibleLibraries(): readonly UserLibrary[] {
        const { libraryId, personal } = this.source;
        const videos = this.visibleLibraries().filter(lib => lib.type === "movies" || lib.type === "series" || lib.type === "mixed");
        if (personal) return videos;
        return [...videos.filter(lib => lib.id === libraryId), ...videos.filter(lib => lib.id !== libraryId && this.libraryIds.includes(lib.id))];
    }

    private async readPin(scope: ProfileSectionsScope, signal = this.controller.signal) {
        try {
            const rows = await this.call(operations.getProfileSectionSettings(scope), signal);
            return { pinned: !!pinnedCollectionRow(this.source.id, this.source.personal, rows) };
        } catch (error) {
            if (this.active && !signal.aborted && !unavailable(error)) this.error = errorMessage(errorState(error));
            return { pinned: undefined, denied: error instanceof ApiError && error.status === 403 };
        }
    }

    async load(): Promise<void> {
        const home = this.canPlace ? this.readPin(HOME_SCOPE) : undefined;
        if (this.source.personal) await this.readDetails();
        else await this.readCurated();
        if (!this.active) return;
        if (!this.resolved) {
            this.resolved = true;
            this.changed();
        }
        const result = await home;
        if (!this.active) return;
        this.home = result?.pinned;
        // A scope refusal leaves Library permissions unknown. Missing endpoints need no more probes.
        if (result?.denied) await this.readLibraries(this.controller.signal);
        if (!this.active) return;
        this.loaded = true;
        this.changed();
    }

    private async readLibraries(signal: AbortSignal): Promise<void> {
        const pins: LibraryPin[] = [];
        for (const lib of this.eligibleLibraries()) {
            const { pinned } = await this.readPin({ kind: "library", libraryId: lib.id }, signal);
            if (!this.active || signal.aborted) return;
            pins.push({ id: lib.id, name: lib.name, pinned });
        }
        this.libraries = pins;
        this.loadedLibraries = true;
    }

    async open(): Promise<void> {
        if (!this.active || this.phase !== "closed" || !this.offersMore) return;
        if (!this.loadedLibraries) {
            const read = this.libraryRead = new AbortController();
            this.phase = "opening";
            this.changed("menu");
            await this.readLibraries(read.signal);
            if (!this.active || read.signal.aborted) return;
            this.libraryRead = undefined;
        }
        this.phase = "menu";
        this.changed("menu");
    }

    close(): void {
        this.libraryRead?.abort();
        this.phase = "closed";
        this.changed("more");
    }

    async retry(): Promise<void> {
        if (!this.active || !this.canRetry || this.phase !== "menu") return;
        this.libraryRead?.abort();
        this.phase = "saving";
        this.error = undefined;
        this.changed("more");
        if (this.failedPin) {
            const scope = this.failedPin;
            const { pinned } = await this.readPin(scope);
            if (!this.active) return;
            this.setPin(scope, pinned);
            if (pinned === undefined) this.error ??= translate("collections.error.unconfirmedChange");
            else this.failedPin = undefined;
        } else {
            this.loadedLibraries = false;
            this.shared = undefined;
            this.libraries = [];
            await this.load();
            if (this.active && !this.loadedLibraries) await this.readLibraries(this.controller.signal);
        }
        this.finishSaving();
    }

    private setPin(scope: ProfileSectionsScope, pinned: boolean | undefined): void {
        if (scope.kind === "home") this.home = pinned;
        else this.libraries = this.libraries.map(lib => lib.id === scope.libraryId ? { ...lib, pinned } : lib);
    }

    private async pin(scope: ProfileSectionsScope, value: boolean): Promise<void> {
        const [rows, saved] = await Promise.all([
            this.call(operations.getProfileSectionSettings(scope)),
            this.call(operations.listProfileSectionOverrides(scope)),
        ]);
        if (!this.active) return;
        const next = setCollectionPin(rows, { ...this.source, title: this.canonicalTitle ?? this.title }, value);
        if (next === rows) {
            this.setPin(scope, value);
            this.invalidate(scope);
            return;
        }
        const overrides = layoutOverrides(next, rows, saved);
        this.writing = scope;
        await this.call(operations.replaceProfileSectionOverrides(overrides, scope));
        if (!this.active) return;
        this.writing = undefined;
        this.invalidate(scope);
        const { pinned } = await this.readPin(scope);
        if (!this.active) return;
        this.setPin(scope, pinned);
        if (pinned !== value) this.error ??= translate("collections.error.unconfirmedChange");
    }

    async toggle(target: Target): Promise<void> {
        if (!this.active || this.phase !== "menu") return;
        const current = target.kind === "share" ? this.shared : target.kind === "home" ? this.home
            : this.libraries.find(lib => lib.id === target.libraryId)?.pinned;
        if (current === undefined) return;
        this.phase = "saving";
        this.error = undefined;
        this.changed("more");
        try {
            if (target.kind !== "share") await this.pin(target, !current);
            else if (this.version !== undefined) {
                this.writing = target;
                const editor = await this.readEditor({ version: this.version, value: !current });
                if (!this.active) return;
                this.writing = undefined;
                this.shared = editor.isShared;
                this.invalidate();
                if (!this.version || this.shared === undefined) await this.refreshShare();
                if (this.active && this.shared !== !current) this.error = translate("collections.error.unconfirmedChange");
            }
        } catch (error) {
            if (!this.active) return;
            const uncertain = this.writing !== undefined && writeMayHaveApplied(error);
            this.writing = undefined;
            if (uncertain) this.invalidate(target.kind === "share" ? undefined : target);
            if (target.kind === "share") {
                if (unavailable(error)) this.shared = undefined;
                else await this.refreshShare();
            } else if (unavailable(error)) this.setPin(target, undefined);
            else if (uncertain) {
                const { pinned } = await this.readPin(target);
                if (this.active) this.setPin(target, pinned);
            }
            if (!this.active) return;
            this.error = errorMessage(errorState(error));
        }
        this.failedPin = this.error && target.kind !== "share" ? target : undefined;
        this.finishSaving();
    }

    private finishSaving(): void {
        if (!this.active) return;
        this.phase = this.error ? "menu" : "closed";
        this.changed(this.error ? "menu" : undefined);
    }

    private async refreshShare(): Promise<void> {
        const fresh = await this.readEditor().catch(() => undefined);
        if (this.active) this.shared = this.version ? fresh?.isShared : undefined;
    }
}
