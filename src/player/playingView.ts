import type { PlaybackView } from "./controller.ts";

/** A view with a picture: playing or paused. */
export type PlayingView = Extract<PlaybackView, { readonly phase: "playing" | "paused" }>;

export function playingView(view: PlaybackView): PlayingView | undefined {
    return view.phase === "playing" || view.phase === "paused" ? view : undefined;
}
