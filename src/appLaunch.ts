// Opening another app on the TV with one value for it. Needs the application.launch privilege in app/config.xml.

export interface LaunchEnvironment {
    readonly tizen?: {
        readonly ApplicationControl?: new (operation: string, uri?: string | null, mime?: string | null, category?: string | null, data?: unknown[]) => unknown;
        readonly ApplicationControlData?: new (key: string, value: string[]) => unknown;
        readonly application?: {
            launchAppControl?(appControl: unknown, id: string, onSuccess?: () => void, onError?: (error: unknown) => void): void;
        };
    };
    readonly ApplicationControl?: new (operation: string, uri?: string | null, mime?: string | null, category?: string | null, data?: unknown[]) => unknown;
    readonly ApplicationControlData?: new (key: string, value: string[]) => unknown;
}

export interface LaunchRequest {
    readonly appId: string;
    readonly operation: string;
    readonly key: string;
    readonly value: string;
}

export type LaunchResult = { readonly launched: boolean; readonly error?: string };

export function formatPlatformError(error: unknown): string {
    if (error instanceof Error) return error.message || error.name;
    if (typeof error === "object" && error !== null) {
        const record = error as { readonly name?: unknown; readonly message?: unknown };
        const name = typeof record.name === "string" && record.name !== "" ? record.name : undefined;
        const message = typeof record.message === "string" && record.message !== "" ? record.message : undefined;
        if (name !== undefined && message !== undefined) return `${name}: ${message}`;
        if (message !== undefined) return message;
        if (name !== undefined) return name;
    }
    return String(error);
}

export function canLaunchApps(env: LaunchEnvironment): boolean {
    return typeof env.tizen?.application?.launchAppControl === "function"
        && typeof (env.tizen.ApplicationControl ?? env.ApplicationControl) === "function"
        && typeof (env.tizen.ApplicationControlData ?? env.ApplicationControlData) === "function";
}

/** Settles within `timeoutMs`, because the platform can refuse a launch without calling back. */
export function launchApp(request: LaunchRequest, env: LaunchEnvironment, timeoutMs: number): Promise<LaunchResult> {
    const application = env.tizen?.application;
    const Control = env.tizen?.ApplicationControl ?? env.ApplicationControl;
    const ControlData = env.tizen?.ApplicationControlData ?? env.ApplicationControlData;
    if (application === undefined || typeof application.launchAppControl !== "function" || typeof Control !== "function" || typeof ControlData !== "function") {
        return Promise.resolve({ launched: false, error: "launchAppControl_unavailable" });
    }
    return new Promise((resolve) => {
        const finish = (result: LaunchResult): void => {
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => finish({ launched: false, error: "launchAppControl_timeout" }), timeoutMs);
        try {
            const control = new Control(request.operation, null, null, null, [new ControlData(request.key, [request.value])]);
            application.launchAppControl?.(
                control,
                request.appId,
                () => finish({ launched: true }),
                (error) => finish({ launched: false, error: formatPlatformError(error) }),
            );
        } catch (error) {
            finish({ launched: false, error: formatPlatformError(error) });
        }
    });
}
