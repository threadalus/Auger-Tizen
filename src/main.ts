import { confirmStarted } from "./appUpdate.ts";
import { boot } from "./bootstrap.ts";
import { probeYouTubeHandoff, runHardwareProbe, startMediaKeyCapture } from "./diagnosticsHardwareProbe.ts";
import "./theme.css";
import "./app.css";
import "./ui/signIn.css";
import "./ui/browse.css";
import "./ui/liveTV.css";
import "./ui/confirmationDialog.css";
import "./ui/accounts.css";
import "./player/player.css";
import "./player/audiobookPlayer.css";

const root = document.getElementById("screen");
if (root === null) {
    throw new Error("Auger's screen is missing");
}
export const app = boot(root, APP_VERSION);
confirmStarted(root);

(globalThis as Record<string, unknown>).__augerHardwareProbe = {
    run: () => runHardwareProbe(),
    probeYouTube: (videoId: string) => probeYouTubeHandoff(videoId),
    captureMediaKeys: () => startMediaKeyCapture(window),
};
