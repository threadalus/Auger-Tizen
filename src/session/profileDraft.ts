import type { ProfileEdit, ProfilePatch } from "../contracts/v2/wire.ts";

type Access = Omit<ProfileEdit, "profile" | "farmAvatarsSupported">;

export class ProfileDraft {
    readonly initial: ProfileEdit | undefined;
    name: string;
    avatar: string;
    avatarUrl: string | undefined;
    pin = "";
    removePin = false;
    access: Access;
    private child: boolean;
    private otherAccess: Access | undefined;
    private requestsTouched = false;

    constructor(initial?: ProfileEdit) {
        this.initial = initial;
        this.name = initial?.profile.name ?? "";
        this.avatar = initial?.profile.avatar ?? "";
        this.avatarUrl = initial?.profile.avatarUrl;
        this.child = initial?.profile.isChild ?? false;
        this.access = initial ? { ...initial, allowed: new Set(initial.allowed) } : {
            rating: "PG", restricted: false, allowed: new Set(), age: null, requireAge: false, quality: "", requests: true,
        };
    }

    chooseAvatar(reference = "", url?: string): void {
        this.avatar = reference;
        this.avatarUrl = url;
    }

    setRequestsAllowed(allowed: boolean): void {
        this.requestsTouched = true;
        this.access.requests = allowed;
    }

    get isChild(): boolean { return this.child; }
    set isChild(child: boolean) {
        if (this.child === child) return;
        this.child = child;
        const previous = this.access;
        this.access = this.otherAccess ?? { ...previous, allowed: new Set(previous.allowed) };
        if (child && !this.otherAccess) {
            if (this.initial) {
                this.access.rating ||= "PG";
                this.access.restricted = !this.initial.profile.isPrimary;
            }
            if (!this.requestsTouched) this.access.requests = false;
        }
        this.otherAccess = previous;
    }

    patch(): ProfilePatch {
        const initial = this.initial;
        if (!initial) throw new Error("Choose a profile to edit.");
        const { profile } = initial;
        const patch: ProfilePatch = {};
        const name = this.name.trim();
        if (this.name !== profile.name && name !== profile.name) patch.name = name;
        if (this.avatar !== (profile.avatar ?? "")) patch.avatar = this.avatar || null;
        if (this.removePin && profile.hasPin) patch.pin = null;
        else if (this.pin !== "") patch.pin = this.pin;
        if (this.child !== profile.isChild) patch.is_child = this.child;
        const access = this.access;
        if (access.rating !== initial.rating) patch.max_content_rating = access.rating || null;
        if (access.quality !== initial.quality) patch.max_playback_quality = access.quality || null;
        if (initial.age !== undefined && access.age !== undefined) {
            if (access.age !== initial.age) patch.max_advisory_age = access.age;
            if (initial.requireAge !== undefined && (patch.max_advisory_age === null || (access.age !== null && access.requireAge !== initial.requireAge))) {
                patch.require_advisory_age = access.age !== null && access.requireAge === true;
            }
        }
        if (initial.requests !== undefined && access.requests !== undefined && access.requests !== initial.requests) patch.requests_allowed = access.requests;
        const changed = access.allowed.size !== initial.allowed.size || [...access.allowed].some(id => !initial.allowed.has(id));
        if (!profile.isPrimary && (access.restricted !== initial.restricted || (access.restricted && changed))) {
            patch.library_restrictions_enabled = access.restricted;
            patch.allowed_library_ids = access.restricted ? [...access.allowed].sort() : [];
        }
        return patch;
    }
}
