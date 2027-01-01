import { operations } from "../api/operations.ts";
import { ApiError } from "../api/errors.ts";
import { abortedError, type RequestSpec } from "../api/http.ts";
import type { CatalogPage } from "../contracts/v2/catalog.ts";
import type { ProfileCreateBody, ProfileSummary } from "../contracts/v2/wire.ts";
import type { ConnectedServer } from "./core.ts";
import type { PinResult } from "./profiles.ts";
import { ProfileDraft } from "./profileDraft.ts";
import { linkSignals } from "./session.ts";

type SaveResult = "unchanged" | "saved" | "unconfirmed";
type ManagementServer = Pick<ConnectedServer, "session" | "profiles" | "profileLaunch">;

interface ManagementContext {
    readonly profileId: string | undefined;
    readonly generation: number;
    readonly borrowed: boolean;
}

/** A picker visit borrows the existing profile owner without changing remembered launch. */
export class ProfileManagement {
    private readonly server: ManagementServer;
    private readonly accountId: string | undefined;
    private context: ManagementContext | undefined;
    private primary: ProfileSummary | undefined;
    private pendingGeneration = 0;
    /** The PIN asked for renews the open primary's proof instead of borrowing it. */
    private renewing = false;
    private closed = false;
    private draft: ProfileDraft | undefined;
    private readonly lifetime = new AbortController();
    private allowancesFor: ProfileDraft | undefined;

    constructor(server: ManagementServer) {
        this.server = server;
        this.accountId = server.session.account?.id;
    }

    begin(profiles: readonly ProfileSummary[]): "ready" | "pin_required" | "primary_missing" | "ended" {
        const { session, profiles: owner } = this.server;
        if (this.closed || this.accountId === undefined || session.account?.id !== this.accountId) return "ended";
        if (profiles.length === 0) {
            this.context = { profileId: undefined, generation: session.authorityGeneration, borrowed: false };
            return "ready";
        }
        const primary = profiles.find(profile => profile.isPrimary);
        if (primary === undefined) return "primary_missing";
        this.primary = primary;
        const borrowed = session.activeProfile?.id !== primary.id;
        const generation = session.authorityGeneration;
        // AddProfileFromMenu (silo-apple 5780c84 `Screens/Profiles/AddProfileFromMenu.swift:46, 70-83`): the fresh list
        // decides. An open primary that now has a PIN may have been opened before it was set, so the PIN is asked for
        // again and the open profile stays open while its proof is renewed.
        if (!borrowed && primary.hasPin) {
            this.pendingGeneration = generation;
            this.renewing = true;
            return "pin_required";
        }
        const hadProfile = session.activeProfile !== undefined;
        const selected = !borrowed || owner.select(primary).status === "selected";
        if (session.account?.id !== this.accountId) return "ended";
        if (selected) {
            if (session.activeProfile?.id !== primary.id || session.authorityGeneration !== generation + (borrowed ? 1 : 0)) return "ended";
            this.context = { profileId: primary.id, generation: session.authorityGeneration, borrowed };
            if (this.closed) { this.release(); return "ended"; }
            return "ready";
        }
        if (this.closed || session.activeProfile !== undefined || session.authorityGeneration !== generation + (hadProfile ? 1 : 0)) return "ended";
        this.pendingGeneration = session.authorityGeneration;
        return "pin_required";
    }

    get primaryProfile(): ProfileSummary | undefined { return this.primary; }

    async verifyPin(pin: string, signal: AbortSignal): Promise<PinResult> {
        const primary = this.primary;
        const { session, profiles } = this.server;
        if (this.closed || primary === undefined || session.account?.id !== this.accountId || session.authorityGeneration !== this.pendingGeneration) return { status: "aborted" };
        const result = await profiles.verifyPin(primary.id, pin, signal);
        if (result.status !== "verified") return result;
        if (session.account?.id !== this.accountId || session.activeProfile?.id !== primary.id || session.authorityGeneration !== this.pendingGeneration + 1) return { status: "aborted" };
        this.context = { profileId: primary.id, generation: session.authorityGeneration, borrowed: !this.renewing };
        if (this.closed || signal.aborted) { this.release(); return { status: "aborted" }; }
        return result;
    }

    async create(body: ProfileCreateBody, signal: AbortSignal): Promise<ProfileSummary> {
        const context = this.context;
        if (this.closed || context === undefined || !this.owns(context)) throw new Error("Profile management context changed.");
        const profile = await this.server.session.call({ ...operations.createProfile(body), profileScoped: context.profileId !== undefined, signal });
        if (this.closed || !this.owns(context)) throw new Error("Profile management context changed.");
        return profile;
    }

    async openEditor(id: string, signal: AbortSignal): Promise<ProfileDraft> {
        const context = this.context;
        const { session } = this.server;
        if (this.closed || !context?.profileId || !this.owns(context) || signal.aborted) throw new Error("Profile management context changed.");
        const verified = this.primary?.hasPin === true && !!session.activeProfile?.token;
        const initial = await session.call({ ...operations.profileForEdit(id, context.profileId, verified), profileScoped: false, signal });
        if (this.closed || !this.owns(context) || signal.aborted) throw new Error("Profile management context changed.");
        this.draft = new ProfileDraft(initial);
        return this.draft;
    }

    async checkTitleAllowances(signal: AbortSignal): Promise<boolean> {
        const edit = this.draft?.initial;
        this.allowancesFor = undefined;
        if (!edit || edit.profile.isPrimary || (!edit.rating && edit.age == null)) return false;
        try {
            const available = await this.allowanceCall(operations.titleAllowanceCapability(), signal);
            if (available) this.allowancesFor = this.draft;
            return available;
        } catch (error) {
            if (error instanceof ApiError && error.status === 404) return false;
            throw error;
        }
    }

    async allowedTitles(cursor: string | undefined, signal: AbortSignal): Promise<CatalogPage> {
        return this.allowanceCall(operations.allowedTitles(this.allowanceProfileId(), cursor), signal);
    }

    async removeAllowedTitle(id: string, signal: AbortSignal): Promise<"removed" | "unconfirmed"> {
        const spec = operations.disallowTitle(this.allowanceProfileId(), id);
        try {
            await this.allowanceCall(spec, signal);
            return "removed";
        } catch (error) {
            if (!(error instanceof ApiError) || error.aborted) throw error;
            const code = error.status;
            if (code !== undefined && code >= 400 && code < 500 && code !== 408) throw error;
            return "unconfirmed";
        }
    }

    private allowanceProfileId(): string {
        const edit = this.draft?.initial;
        if (!edit || this.draft !== this.allowancesFor) throw abortedError();
        return edit.profile.id;
    }

    private async allowanceCall<T>(spec: RequestSpec<T>, signal: AbortSignal): Promise<T> {
        const context = this.context;
        const draft = this.draft;
        if (!context?.profileId || !this.owns(context) || signal.aborted) throw abortedError();
        const linked = linkSignals(this.lifetime.signal, signal);
        try {
            const result = await this.server.session.call({ ...spec, profileScoped: true, signal: linked.signal });
            if (linked.signal.aborted || !this.owns(context) || this.draft !== draft) throw abortedError();
            return result;
        } finally {
            linked.dispose();
        }
    }

    save(signal: AbortSignal): Promise<SaveResult> { return this.write("save", signal); }
    delete(signal: AbortSignal): Promise<SaveResult> { return this.write("delete", signal); }

    private async write(action: "save" | "delete", signal: AbortSignal): Promise<SaveResult> {
        const context = this.context;
        const draft = this.draft;
        const profile = draft?.initial?.profile;
        if (this.closed || !context?.profileId || !this.owns(context) || !draft || !profile || signal.aborted) {
            throw new Error("Profile management context changed.");
        }
        const patch = action === "save" ? draft.patch() : undefined;
        if (!patch && (profile.isPrimary || profile.id === context.profileId)) throw new Error("The primary profile cannot be deleted.");
        if (patch && Object.keys(patch).length === 0) return "unchanged";
        const spec = patch ? operations.updateProfile(profile.id, patch) : operations.deleteProfile(profile.id);
        const { session, profileLaunch, profiles } = this.server;
        const epoch = session.signInEpoch;
        this.draft = undefined;
        let result: SaveResult = "saved";
        try {
            await session.call({ ...spec, profileScoped: true, signal });
        } catch (error) {
            const code = error instanceof ApiError ? error.status : undefined;
            if (code !== undefined && code >= 400 && code < 500 && code !== 408) {
                this.draft = draft;
                throw error;
            }
            result = "unconfirmed";
        }
        if ((!patch || patch.pin !== undefined) && session.account?.id === this.accountId && session.signInEpoch === epoch) {
            profileLaunch.forgetProfile(profile.id);
            if (context.profileId === profile.id && this.owns(context)) profiles.clear();
        }
        return result;
    }

    close(): void {
        this.closed = true;
        this.lifetime.abort();
        this.release();
    }

    private owns(context: ManagementContext): boolean {
        const { session } = this.server;
        return session.account?.id === this.accountId && session.authorityGeneration === context.generation && session.activeProfile?.id === context.profileId;
    }

    private release(): void {
        const context = this.context;
        if (context?.borrowed && this.owns(context)) this.server.profiles.clear();
        this.context = undefined;
    }
}
