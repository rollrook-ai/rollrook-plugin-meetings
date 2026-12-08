import { assistant } from "@rollrook-ai/sdk";
import type { CalendarEvent, JsonObject } from "@rollrook-ai/sdk";
import manifest from "../rollrook-plugin.json";
import { MeetingTools } from "./meeting/meeting-tools.js";
import { MeetingsWorker } from "./meeting/meetings-worker.js";

let read_events: ((start: Date, end: Date) => Promise<CalendarEvent[]>) | undefined = undefined;
if (import.meta.env.DEV) {
    const { MockHost } = await import("@rollrook-ai/sdk/mock");
    MockHost.install({ manifest });
    const { DemoData } = await import("./demo-data.js");
    await DemoData.seed(new Date());
    read_events = (start: Date, end: Date) => DemoData.read_events(start, end);
}

/**
 * The hidden page RollRook keeps loaded: it owns the meetings and the
 * secretary's browser, processes recordings, and answers the assistant's
 * tools.
 */
class MeetingsBackground {
    readonly worker: MeetingsWorker;
    private readonly tools: MeetingTools;

    /**
     * @param worker - the model of the secretary and its meetings
     */
    constructor(worker: MeetingsWorker) {
        this.worker = worker;
        this.tools = new MeetingTools(worker);
    }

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

const background = new MeetingsBackground(new MeetingsWorker({ read_events }));
await background.start();
if (import.meta.env.DEV) {
    const { DemoData } = await import("./demo-data.js");
    DemoData.live(background.worker, new Date());
}
