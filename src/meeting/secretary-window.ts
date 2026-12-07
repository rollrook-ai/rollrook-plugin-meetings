import { Bridge, RollRookError, Wire } from "@rollrook-ai/sdk";

/**
 * The secretary's browser kept out of the user's way: started hidden, so
 * none of its windows comes in front of the user's or takes focus, and
 * hidden again once the user is done with it. RollRook's `browser.launch`
 * takes `isHidden` and `browser.hide` hides it; the SDK this plugin builds
 * on does not wrap them yet, so they go through the bridge.
 */
export class SecretaryWindow {
    /**
     * Start the browser hidden, with its camera, or do nothing when it runs.
     *
     * @param profile - the browser's profile
     * @param camera - the camera's picture, a PNG's path in the data folder
     */
    static async launch(profile: string, camera: string): Promise<void> {
        await Bridge.call("browser.launch", {
            profile,
            camera,
            isHidden: true,
        });
    }

    /**
     * @param profile - the browser's profile
     * @returns whether the browser runs hidden now
     */
    static async is_hidden(profile: string): Promise<boolean> {
        const status = await Bridge.call("browser.status", { profile });
        return Wire.is_record(status) && status["isHidden"] === true;
    }

    /**
     * Hide the browser until it is brought forward again; nothing when it
     * does not run, or RollRook cannot hide it.
     *
     * @param profile - the browser's profile
     */
    static async hide(profile: string): Promise<void> {
        try {
            await Bridge.call("browser.hide", { profile });
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
        }
    }
}
