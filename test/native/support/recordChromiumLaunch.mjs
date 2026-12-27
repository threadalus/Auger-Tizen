import { writeFileSync } from "node:fs";
import { chromium } from "playwright";

const marker = process.env.AUGER_CHROMIUM_LAUNCH_MARKER;
if (marker) {
    const launch = chromium.launch.bind(chromium);
    chromium.launch = (...args) => {
        writeFileSync(marker, "1");
        return launch(...args);
    };
}
