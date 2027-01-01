import { settingsOperations } from "../api/settingsOperations.ts";
import { LAST_CHANNEL_KEY } from "../contracts/v2/settings.ts";
import type { NativeSession } from "../session/session.ts";

/** Keep saves in viewing order even if the previous channel's write is still in flight. */
export function lastChannelWriter(session: NativeSession, supported: () => Promise<boolean>): (id: string) => void {
    const signal = session.authoritySignal;
    let saved: string | undefined;
    let latest: string | undefined;
    let pending = Promise.resolve();
    return id => {
        latest = id;
        pending = pending.then(async () => {
            if (id !== latest || saved === id || !await supported() || signal.aborted) return;
            // Even a lost answer can mean the Server stored the new channel.
            saved = undefined;
            await session.call({ ...settingsOperations.putSetting(LAST_CHANNEL_KEY, id, "profile_device"), profileScoped: true, signal });
            saved = id;
        }).catch(() => { /* A failed save must not interrupt playback or block the next save. */ });
    };
}
