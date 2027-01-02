// Ported (AGPL-3.0-or-later) from silo-apple b4e4855e:
// Screens/Collections/CollectionPlacementModel.swift (`AddToCollectionModel`)
// and tvOS/Screens/Detail/TVAddToCollectionMenu.swift.

import { ApiError } from "../api/errors.ts";
import { operations } from "../api/operations.ts";
import type { AddToCollectionSummary } from "../contracts/v2/discovery.ts";
import type { NativeSession } from "../session/session.ts";
import { errorMessage, errorState, writeMayHaveApplied } from "./errorState.ts";

export interface AddToCollectionEntry {
    readonly id: string;
    readonly name: string;
    /** Undefined when the server advertises neither contains_item nor item_collections (add-only mode). */
    containsItem: boolean | undefined;
    /** Undefined when stale after an add-only mutation whose count refresh failed. */
    itemCount: number | undefined;
}

function isRecoverableProbeError(error: unknown): boolean {
    return error instanceof ApiError && [403, 404, 405, 501].includes(error.status ?? 0);
}

function isOwnedByProfile(collection: AddToCollectionSummary, activeProfileId: string | undefined): boolean {
    const creator = collection.creatorProfileId?.trim();
    if (!creator) return true;
    if (!activeProfileId) return false;
    return creator === activeProfileId;
}

function isManualCollection(collection: AddToCollectionSummary): boolean {
    const kind = (collection.collectionType ?? "manual").trim().toLowerCase();
    return kind === "manual" || kind === "";
}

export class AddToCollectionModel {
    readonly contentId: string;
    entries: AddToCollectionEntry[] = [];
    hasLoaded = false;
    isLoading = false;
    readonly busyIds = new Set<string>();
    readonly unconfirmedIds = new Set<string>();
    hasMutationError = false;
    loadErrorMessage: string | undefined;
    errorMessage: string | undefined;

    private readonly session: NativeSession;
    private readonly changed: () => void;
    private readonly onMembershipChanged: ((collectionId: string) => void) | undefined;
    private loadController: AbortController | undefined;
    private loadGeneration = 0;
    private mutationGeneration = 0;
    private pendingMutations = 0;
    private readonly entryGeneration = new Map<string, number>();
    private readonly confirmedLocal = new Map<string, { readonly identity: string; readonly entry: AddToCollectionEntry }>();
    private entriesIdentity: string | undefined;
    private needsReconciliation = false;
    private pendingReconciliationError: string | undefined;
    private mutationFailureCount = 0;
    private acknowledgedFailureCount = 0;
    private stopped = false;

    constructor(
        session: NativeSession,
        contentId: string,
        changed: () => void,
        onMembershipChanged?: (collectionId: string) => void,
    ) {
        this.session = session;
        this.contentId = contentId;
        this.changed = changed;
        this.onMembershipChanged = onMembershipChanged;
    }

    private identity(): string {
        return `${this.session.authorityGeneration}:${this.session.activeProfile?.id ?? ""}`;
    }

    /** TVAddToCollectionMenu.open: loads on first open, reloads on reopen while idle. */
    open(): void {
        if (this.stopped) return;
        if (!this.hasLoaded || (!this.isLoading && this.busyIds.size === 0)) {
            void this.load();
        }
    }

    clearError(): void {
        this.errorMessage = undefined;
        this.hasMutationError = false;
        this.acknowledgedFailureCount = this.mutationFailureCount;
        this.changed();
    }

    stop(): void {
        this.stopped = true;
        this.loadGeneration++;
        this.loadController?.abort();
        this.loadController = undefined;
    }

    async load(preservingError?: string): Promise<void> {
        if (this.stopped) return;
        this.loadController?.abort();
        const controller = new AbortController();
        this.loadController = controller;
        const myLoadGen = ++this.loadGeneration;
        const startMutationGen = this.mutationGeneration;
        const startIdentity = this.identity();
        const activeProfileId = this.session.activeProfile?.id;
        this.isLoading = true;
        this.loadErrorMessage = undefined;
        if (preservingError === undefined && this.mutationFailureCount <= this.acknowledgedFailureCount) {
            this.errorMessage = undefined;
            this.hasMutationError = false;
        }
        this.changed();

        const canApplyLoad = (): boolean => !this.stopped
            && !controller.signal.aborted
            && this.loadGeneration === myLoadGen
            && this.identity() === startIdentity
            && this.pendingMutations === 0
            && this.mutationGeneration === startMutationGen;

        try {
            let supportsContainsItem = false;
            try {
                const caps = await this.session.call({ ...operations.collectionCapabilities(), profileScoped: true, signal: controller.signal });
                supportsContainsItem = caps.containsItem;
            } catch (error) {
                if (!isRecoverableProbeError(error)) throw error;
            }
            if (!canApplyLoad()) return;

            let list: AddToCollectionSummary[];
            let memberIds: Set<string> | undefined;
            let usesContainsField = false;

            if (supportsContainsItem) {
                try {
                    list = await this.session.call({ ...operations.listAddToCollections(this.contentId), profileScoped: true, signal: controller.signal });
                    usesContainsField = true;
                } catch (error) {
                    if (!isRecoverableProbeError(error)) throw error;
                    if (!canApplyLoad()) return;
                    list = await this.session.call({ ...operations.listAddToCollections(), profileScoped: true, signal: controller.signal });
                }
            } else {
                let supportsItemCollections = false;
                try {
                    const searchCaps = await this.session.call({ ...operations.getCatalogSearchCapabilities(), profileScoped: true, signal: controller.signal });
                    supportsItemCollections = searchCaps.itemCollections === true;
                } catch (error) {
                    if (!isRecoverableProbeError(error)) throw error;
                }
                if (!canApplyLoad()) return;
                if (supportsItemCollections) {
                    const [fetchedList, fetchedMembers] = await Promise.all([
                        this.session.call({ ...operations.listAddToCollections(), profileScoped: true, signal: controller.signal }),
                        this.session.call({ ...operations.listCatalogItemCollections(this.contentId), profileScoped: true, signal: controller.signal })
                            .then(result => new Set(result.cards.map(card => card.id)))
                            .catch(error => {
                                if (isRecoverableProbeError(error)) return undefined;
                                throw error;
                            }),
                    ]);
                    list = fetchedList;
                    memberIds = fetchedMembers;
                } else {
                    list = await this.session.call({ ...operations.listAddToCollections(), profileScoped: true, signal: controller.signal });
                }
            }
            if (!canApplyLoad()) return;

            const manualOwned = list.filter(col => isManualCollection(col) && isOwnedByProfile(col, activeProfileId));
            const authoritativeIds = new Set<string>();
            const loaded: AddToCollectionEntry[] = manualOwned.map(col => {
                const isMember = usesContainsField
                    ? col.containsItem
                    : memberIds !== undefined
                        ? memberIds.has(col.id)
                        : undefined;
                if (isMember !== undefined) authoritativeIds.add(col.id);
                const local = this.confirmedLocal.get(col.id);
                const localContains = local !== undefined && local.identity === startIdentity && !this.unconfirmedIds.has(col.id)
                    ? local.entry.containsItem
                    : undefined;
                return {
                    id: col.id,
                    name: col.name,
                    containsItem: isMember ?? localContains,
                    itemCount: col.itemCount,
                };
            });

            this.entries = loaded;
            this.entriesIdentity = startIdentity;
            this.hasLoaded = true;
            this.loadErrorMessage = undefined;

            const loadedIds = new Set(loaded.map(e => e.id));
            const confirmedIds = new Set(loaded.filter(e => e.containsItem !== undefined).map(e => e.id));
            for (const id of [...this.unconfirmedIds]) {
                if (!loadedIds.has(id) || confirmedIds.has(id)) this.unconfirmedIds.delete(id);
            }
            for (const [id, record] of [...this.confirmedLocal]) {
                if (record.identity !== startIdentity || this.unconfirmedIds.has(id) || !loadedIds.has(id) || authoritativeIds.has(id)) {
                    this.confirmedLocal.delete(id);
                }
            }
            this.needsReconciliation = this.unconfirmedIds.size > 0;
            this.pendingReconciliationError = undefined;
            const hasUnacknowledged = this.mutationFailureCount > this.acknowledgedFailureCount;
            if (preservingError !== undefined) {
                this.errorMessage = preservingError;
            } else if (!hasUnacknowledged) {
                this.errorMessage = undefined;
                this.hasMutationError = false;
                this.acknowledgedFailureCount = this.mutationFailureCount;
            }
        } catch (error) {
            if (!canApplyLoad()) return;
            if (this.entriesIdentity !== startIdentity) {
                this.entries = [];
                this.entriesIdentity = undefined;
            }
            this.hasLoaded = false;
            this.needsReconciliation = false;
            this.pendingReconciliationError = undefined;
            const loadMessage = errorMessage(errorState(error));
            this.loadErrorMessage = loadMessage;
            const hasUnacknowledged = this.mutationFailureCount > this.acknowledgedFailureCount;
            if (preservingError !== undefined) {
                this.errorMessage = preservingError;
            } else if (!hasUnacknowledged || this.errorMessage === undefined) {
                this.errorMessage = loadMessage;
            }
        } finally {
            if (this.loadGeneration === myLoadGen) {
                this.isLoading = false;
                if (this.loadController === controller) this.loadController = undefined;
                this.changed();
            }
        }
    }

    async toggle(collectionId: string): Promise<void> {
        if (this.stopped) return;
        const startIdentity = this.identity();
        if (this.entriesIdentity !== startIdentity || this.busyIds.has(collectionId) || this.unconfirmedIds.has(collectionId)) return;
        const entry = this.entries.find(item => item.id === collectionId);
        if (entry === undefined) return;

        if (this.pendingMutations === 0) {
            this.errorMessage = undefined;
            this.hasMutationError = false;
            this.acknowledgedFailureCount = this.mutationFailureCount;
        }
        this.pendingMutations++;
        this.mutationGeneration++;
        const myEntryGen = (this.entryGeneration.get(collectionId) ?? 0) + 1;
        this.entryGeneration.set(collectionId, myEntryGen);
        this.busyIds.add(collectionId);

        const wasIn = entry.containsItem;
        const previousItemCount = entry.itemCount;
        const nextIn = wasIn === undefined ? true : !wasIn;
        if (wasIn !== undefined) {
            entry.containsItem = nextIn;
            if (previousItemCount !== undefined) entry.itemCount = Math.max(0, previousItemCount + (nextIn ? 1 : -1));
        } else {
            entry.containsItem = true;
            entry.itemCount = undefined;
        }
        this.changed();

        let toggleError: string | undefined;
        try {
            const spec = nextIn
                ? operations.addItemToCollection(collectionId, this.contentId)
                : operations.removeItemFromCollection(collectionId, this.contentId);
            await this.session.call({ ...spec, profileScoped: true });
            const sameIdentity = this.identity() === startIdentity;
            if (sameIdentity) {
                const current = this.entries.find(item => item.id === collectionId);
                if (current !== undefined) {
                    this.confirmedLocal.set(collectionId, { identity: startIdentity, entry: { ...current } });
                }
                this.onMembershipChanged?.(collectionId);
                if (wasIn === undefined || previousItemCount === undefined) {
                    const refreshed = await this.session.call({ ...operations.listAddToCollections(), profileScoped: true }).catch(() => undefined);
                    if (!this.stopped && refreshed !== undefined && this.identity() === startIdentity && this.entryGeneration.get(collectionId) === myEntryGen) {
                        const matched = refreshed.find(item => item.id === collectionId);
                        const target = this.entries.find(item => item.id === collectionId);
                        if (matched?.itemCount !== undefined && target !== undefined) target.itemCount = matched.itemCount;
                    }
                }
            }
        } catch (error) {
            if (this.identity() === startIdentity) {
                const message = errorMessage(errorState(error));
                this.mutationFailureCount++;
                toggleError = message;
                this.hasMutationError = true;
                this.errorMessage = message;
                if (!writeMayHaveApplied(error)) {
                    if (this.entryGeneration.get(collectionId) === myEntryGen) {
                        const target = this.entries.find(item => item.id === collectionId);
                        if (target !== undefined) {
                            target.containsItem = wasIn;
                            target.itemCount = previousItemCount;
                        }
                    }
                    this.onMembershipChanged?.(collectionId);
                } else {
                    this.onMembershipChanged?.(collectionId);
                    this.confirmedLocal.delete(collectionId);
                    this.unconfirmedIds.add(collectionId);
                    this.needsReconciliation = true;
                    this.pendingReconciliationError = message;
                }
            }
        } finally {
            this.pendingMutations = Math.max(0, this.pendingMutations - 1);
            this.mutationGeneration++;
            this.busyIds.delete(collectionId);
            if (!this.stopped) this.changed();
        }

        if (!this.stopped && this.pendingMutations === 0 && this.identity() === startIdentity) {
            if (this.needsReconciliation || !this.hasLoaded) {
                await this.load(toggleError ?? this.errorMessage ?? this.pendingReconciliationError);
            }
        }
    }
}
