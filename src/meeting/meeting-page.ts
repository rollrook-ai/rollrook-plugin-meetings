import { RollRookError, Wire } from "@rollrook-ai/sdk";
import type { BrowserApi, FilesApi, JsonObject, JsonValue } from "@rollrook-ai/sdk";
import { MeetingFiles } from "../processing/meeting-files.js";
import { MeetingJson } from "./meeting-json.js";
import type { ControlPattern } from "./meeting-selectors.js";
import { MeetingCall } from "./meeting-selectors.js";

/** A control found in the meeting's page: what it says, its value and its centre in the tab. */
export interface FoundControl {
    label: string;
    text: string;
    value: string;
    x: number;
    y: number;
    pattern: ControlPattern;
}

/** The calls of the secretary's browser a meeting's tab is driven with. */
export type MeetingBrowser = Pick<BrowserApi, "open" | "navigate" | "close" | "focus" | "evaluate" | "click" | "insert_text" | "screenshot" | "add_script" | "add_binding">;

/** The calls of the data folder the join log is written with. */
export type MeetingLogFiles = Pick<FilesApi, "write_bytes">;

/** Time as the secretary sees it, real in RollRook and stepped in tests. */
export interface MeetingClock {
    now(): number;
    pause(milliseconds: number): Promise<void>;
}

/** Waiting, in the worker's own time. */
export class Pause {
    static readonly REAL_CLOCK: MeetingClock = {
        now: () => Date.now(),
        pause: (milliseconds: number) => Pause.for(milliseconds),
    };

    /**
     * @param milliseconds - how long
     */
    static for(milliseconds: number): Promise<void> {
        return new Promise<void>((resolve: () => void) => setTimeout(resolve, milliseconds));
    }
}

/**
 * The join log, `join.jsonl` in the meeting's folder: one line per step the
 * secretary took, with screenshots of where it got stuck under
 * `screenshots/`.
 */
export class MeetingLog {
    static readonly FILE_NAME = "join.jsonl";
    static readonly SCREENSHOTS_FOLDER = "screenshots";
    static readonly SCREENSHOT_QUALITY = 60;

    private readonly folder: string;
    private readonly browser: MeetingBrowser;
    private readonly files: MeetingLogFiles;
    private screenshot_count = 0;
    private chain: Promise<void> = Promise.resolve();

    /**
     * @param folder - the meeting's folder in the data folder
     * @param browser - the browser that photographs its pages
     * @param files - the data folder the log is written to
     */
    constructor(folder: string, browser: MeetingBrowser, files: MeetingLogFiles) {
        this.folder = folder;
        this.browser = browser;
        this.files = files;
    }

    /**
     * Write a step, in order after those before it.
     *
     * @param step - what was done or seen
     * @param map_detail - what goes with it
     * @param page_id - the page to photograph with it, when it is worth a look
     */
    write(step: string, map_detail: JsonObject = {}, page_id?: string): Promise<void> {
        this.chain = this.chain.then(() => this.append(step, map_detail, page_id));
        return this.chain;
    }

    private async append(step: string, map_detail: JsonObject, page_id: string | undefined): Promise<void> {
        const map_record: JsonObject = { ...map_detail, step, time: MeetingJson.date(new Date()) };
        if (page_id !== undefined) {
            this.screenshot_count += 1;
            const name = `${String(this.screenshot_count).padStart(3, "0")}-${step}.jpg`;
            const path = MeetingFiles.join(this.folder, `${MeetingLog.SCREENSHOTS_FOLDER}/${name}`);
            try {
                await this.browser.screenshot(page_id, path, { quality: MeetingLog.SCREENSHOT_QUALITY });
                map_record["screenshot"] = `${MeetingLog.SCREENSHOTS_FOLDER}/${name}`;
            } catch (err: unknown) {
                if (!(err instanceof RollRookError)) {
                    throw err;
                }
            }
        }
        const line = new TextEncoder().encode(`${JSON.stringify(map_record)}\n`);
        try {
            await this.files.write_bytes(MeetingFiles.join(this.folder, MeetingLog.FILE_NAME), line, { append: true });
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            console.error(`cannot write the join log: ${err.message}`);
        }
    }
}

/**
 * The secretary's meeting tab, driven through the plugin's browser: finds
 * controls with the page tools evaluated in it, clicks them in that tab
 * alone and types into its fields.
 */
export class MeetingPage {
    private static readonly SETTLE_MS = 150;
    private static readonly STABLE_POLL_MS = 250;
    private static readonly STABLE_LIMIT_MS = 5000;
    private static readonly STABLE_DISTANCE = 1;
    private static readonly FOCUS_PAUSE_MS = 200;

    readonly page_id: string;
    readonly log: MeetingLog;
    private readonly tools_source: string;
    private readonly browser: MeetingBrowser;
    private readonly clock: MeetingClock;

    /**
     * @param options - the tab, the page tools (an object of functions as source), the join log, the browser and the clock
     */
    constructor(options: { page_id: string; tools_source: string; log: MeetingLog; browser: MeetingBrowser; clock: MeetingClock }) {
        this.page_id = options.page_id;
        this.tools_source = options.tools_source;
        this.log = options.log;
        this.browser = options.browser;
        this.clock = options.clock;
    }

    /**
     * @param name - a page tool's name
     * @param list_arguments - its arguments
     * @returns what it gave, or null when the page could not run it
     */
    async call(name: string, list_arguments: JsonValue[] = []): Promise<JsonValue> {
        const expression = `(${this.tools_source}).${name}(${list_arguments.map((argument: JsonValue) => JSON.stringify(argument)).join(", ")})`;
        try {
            return await this.browser.evaluate(this.page_id, expression);
        } catch (err: unknown) {
            if (err instanceof RollRookError) {
                return null;
            }
            throw err;
        }
    }

    /**
     * @param list_patterns - the ways to find a control, tried in order
     * @param do_scroll - whether to scroll it into view
     * @returns the first visible match
     */
    async find(list_patterns: readonly ControlPattern[] | undefined, do_scroll = false): Promise<FoundControl | undefined> {
        if (list_patterns === undefined || list_patterns.length === 0) {
            return undefined;
        }
        const raw = await this.call("find", [list_patterns.map((pattern: ControlPattern) => MeetingCall.pattern_json(pattern)), do_scroll]);
        return MeetingPage.found(raw);
    }

    /**
     * @returns the page's visible text
     */
    async text(): Promise<string> {
        const raw = await this.call("text");
        return typeof raw === "string" ? raw : "";
    }

    /**
     * @param css - a selector
     * @returns how many visible elements match it
     */
    async count(css: string): Promise<number> {
        const raw = await this.call("count", [css]);
        return typeof raw === "number" ? raw : 0;
    }

    /**
     * @param css - a selector
     * @returns how many elements match it that a person sees: on screen and not hidden
     */
    async count_shown(css: string): Promise<number> {
        const raw = await this.call("count_shown", [css]);
        return typeof raw === "number" ? raw : 0;
    }

    /**
     * Click a control, found again after it settles.
     *
     * @param list_patterns - the ways to find it
     * @param step - the log's name for the click
     * @returns the control clicked, or undefined when there was none
     */
    async click(list_patterns: readonly ControlPattern[] | undefined, step: string): Promise<FoundControl | undefined> {
        const found = await this.find(list_patterns, true);
        if (found === undefined) {
            return undefined;
        }
        await this.clock.pause(MeetingPage.SETTLE_MS);
        const again = await this.find([found.pattern]) ?? found;
        await this.press(again);
        await this.log.write(step, { clicked: MeetingPage.caption(again) });
        return again;
    }

    /**
     * Type into a field once it stops moving.
     *
     * @param list_patterns - the ways to find it
     * @param text - what to type
     * @param step - the log's name for it
     * @returns whether the field holds the text after
     */
    async fill(list_patterns: readonly ControlPattern[] | undefined, text: string, step: string): Promise<boolean> {
        const found = await this.find_stable(list_patterns);
        if (found === undefined) {
            return false;
        }
        let is_focused = await this.call("focus_found") === true;
        if (!is_focused) {
            await this.press(found);
            await this.clock.pause(MeetingPage.FOCUS_PAUSE_MS);
            await this.find([found.pattern]);
            is_focused = await this.call("focus_found") === true;
        }
        if (!is_focused) {
            await this.log.write(`${step}_not_focused`, { field: MeetingPage.caption(found) });
            return false;
        }
        try {
            await this.browser.insert_text(this.page_id, text);
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
        }
        const typed = await this.call("found_value");
        const is_typed = typeof typed === "string" && typed.includes(text);
        await this.log.write(step, { field: MeetingPage.caption(found), is_typed });
        return is_typed;
    }

    /**
     * @param list_patterns - the ways to find a control
     * @returns it once two looks in a row find it in the same place
     */
    async find_stable(list_patterns: readonly ControlPattern[] | undefined): Promise<FoundControl | undefined> {
        const deadline = this.clock.now() + MeetingPage.STABLE_LIMIT_MS;
        let previous: FoundControl | undefined = undefined;
        while (this.clock.now() < deadline) {
            const found = await this.find(list_patterns);
            if (
                found !== undefined
                && previous !== undefined
                && Math.abs(found.x - previous.x) < MeetingPage.STABLE_DISTANCE
                && Math.abs(found.y - previous.y) < MeetingPage.STABLE_DISTANCE
            ) {
                return found;
            }
            previous = found;
            await this.clock.pause(MeetingPage.STABLE_POLL_MS);
        }
        return undefined;
    }

    /**
     * Log that the secretary is stuck, with a screenshot.
     *
     * @param reason - where
     */
    async stuck(reason: string): Promise<void> {
        await this.log.write("stuck", { reason }, this.page_id);
    }

    /**
     * @param control - a found control
     * @returns its label, else its text
     */
    static caption(control: FoundControl): string {
        return control.label === "" ? control.text : control.label;
    }

    /**
     * @param raw - what the `find` tool gave
     * @returns the control, or undefined when none was found
     */
    static found(raw: JsonValue): FoundControl | undefined {
        if (!Wire.is_record(raw) || typeof raw["x"] !== "number" || typeof raw["y"] !== "number" || !Wire.is_record(raw["pattern"])) {
            return undefined;
        }
        const pattern = raw["pattern"];
        const control: ControlPattern = {};
        if (typeof pattern["css"] === "string") {
            control.css = pattern["css"];
        }
        if (typeof pattern["label"] === "string") {
            control.label = pattern["label"];
        }
        if (typeof pattern["text"] === "string") {
            control.text = pattern["text"];
        }
        return {
            label: MeetingJson.text(raw["label"]),
            text: MeetingJson.text(raw["text"]),
            value: MeetingJson.text(raw["value"]),
            x: raw["x"],
            y: raw["y"],
            pattern: control,
        };
    }

    private async press(control: FoundControl): Promise<void> {
        try {
            await this.browser.click(this.page_id, control.x, control.y);
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
        }
    }
}
