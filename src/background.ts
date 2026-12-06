import { assistant } from "@rollrook-ai/sdk";
import type { JsonObject } from "@rollrook-ai/sdk";
import manifest from "../rollrook-plugin.json";
import { MeetingTools } from "./meeting/meeting-tools.js";
import { MeetingsWorker } from "./meeting/meetings-worker.js";

if (import.meta.env.DEV) {
    const { MockHost } = await import("@rollrook-ai/sdk/mock");
    MockHost.install({ manifest });
    const { DemoData } = await import("./demo-data.js");
    await DemoData.seed(new Date());
}

/**
 * The hidden page RollRook keeps loaded: it owns the meetings and the
 * secretary's browser, processes recordings, and answers the assistant's
 * tools.
 */
class MeetingsBackground {
    readonly worker = new MeetingsWorker();
    private readonly tools = new MeetingTools(this.worker);

    async start(): Promise<void> {
        for (const name of MeetingTools.LIST_TOOLS) {
            const run = (input: JsonObject) => this.tools.run(name, input);
            assistant.tool(name, MeetingTools.LIST_CONFIRMED_TOOLS.includes(name)
                ? { run, preview: (input: JsonObject) => this.tools.preview(name, input) }
                : { run });
        }
        await this.worker.start();
    }
}

const background = new MeetingsBackground();
await background.start();
if (import.meta.env.DEV) {
    const { DemoData } = await import("./demo-data.js");
    DemoData.live(background.worker, new Date());
}
