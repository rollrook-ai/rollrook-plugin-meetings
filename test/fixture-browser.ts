import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FailedError, Wire } from "@rollrook-ai/sdk";
import type { BindingOptions, JsonValue } from "@rollrook-ai/sdk";
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";
import type { MeetingBrowser, MeetingClock, MeetingLogFiles } from "../src/meeting/meeting-page.js";

/**
 * The secretary's browser stood in for by a headless Chromium with a
 * throwaway profile, showing the local fixture pages under
 * `fixtures/join/` that copy what Meet and Zoom show at each step of a
 * join. Clicks and typing go to the page alone, as RollRook sends them.
 */
export class FixtureBrowser implements MeetingBrowser {
    static readonly FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "join");
    static readonly TOOLS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "assets", "page-tools.js");
    static readonly PAGE_ID = "fixture-page";
    static readonly VIEWPORT = { width: 1000, height: 700 };

    readonly list_focused: string[] = [];
    readonly list_screenshots: string[] = [];
    private readonly chromium: Browser;
    readonly page: Page;

    private constructor(chromium_browser: Browser, page: Page) {
        this.chromium = chromium_browser;
        this.page = page;
    }

    /**
     * @returns a browser with one blank page
     */
    static async start(): Promise<FixtureBrowser> {
        const chromium_browser = await chromium.launch({ headless: true });
        const context = await chromium_browser.newContext({ viewport: FixtureBrowser.VIEWPORT });
        await context.route(/^https?:/, (route) => route.abort());
        return new FixtureBrowser(chromium_browser, await context.newPage());
    }

    /**
     * @param name - a fixture page's file name, with its query
     * @returns its address
     */
    static url(name: string): string {
        const [file, query] = name.split("?");
        const url = pathToFileURL(path.join(FixtureBrowser.FIXTURE_DIR, file ?? name));
        if (query !== undefined) {
            url.search = query;
        }
        return url.href;
    }

    /**
     * @returns the page tools, as the worker bundles them
     */
    static tools_source(): string {
        return fs.readFileSync(FixtureBrowser.TOOLS_PATH, "utf8");
    }

    /**
     * Show another fixture, as the service would when the host acts.
     *
     * @param name - the fixture page
     */
    async show(name: string): Promise<void> {
        await this.page.goto(FixtureBrowser.url(name));
    }

    async stop(): Promise<void> {
        await this.chromium.close();
    }

    async open(url: string): Promise<string> {
        if (url !== "about:blank") {
            await this.page.goto(url);
        }
        return FixtureBrowser.PAGE_ID;
    }

    async navigate(_page_id: string, url: string): Promise<void> {
        await this.page.goto(url);
    }

    async close(): Promise<void> {
        return Promise.resolve();
    }

    async focus(page_id: string): Promise<void> {
        this.list_focused.push(page_id);
    }

    async evaluate(_page_id: string, expression: string): Promise<JsonValue> {
        try {
            const value: unknown = await this.page.evaluate(expression);
            return Wire.is_json(value) ? value : null;
        } catch (err: unknown) {
            if (err instanceof Error) {
                throw new FailedError(err.message, "browser.evaluate");
            }
            throw err;
        }
    }

    async click(_page_id: string, x: number, y: number): Promise<void> {
        await this.page.mouse.click(x, y);
    }

    async insert_text(_page_id: string, text: string): Promise<void> {
        await this.page.keyboard.insertText(text);
    }

    async screenshot(_page_id: string, path_in_data: string): Promise<void> {
        this.list_screenshots.push(path_in_data);
    }

    async add_script(): Promise<string> {
        return "script";
    }

    async add_binding(_page_id: string, _name: string, _options?: BindingOptions): Promise<void> {
        return Promise.resolve();
    }
}

/** The join log kept in memory, one parsed line per step. */
export class FixtureFiles implements MeetingLogFiles {
    readonly list_steps: Record<string, unknown>[] = [];

    async write_bytes(_path: string, bytes: Uint8Array): Promise<number> {
        for (const line of new TextDecoder().decode(bytes).split("\n")) {
            const raw: unknown = line === "" ? undefined : JSON.parse(line);
            if (Wire.is_record(raw)) {
                this.list_steps.push(raw);
            }
        }
        return bytes.length;
    }

    /**
     * @param step - a step's name
     * @returns the steps of that name, in order
     */
    steps(step: string): Record<string, unknown>[] {
        return this.list_steps.filter((record: Record<string, unknown>) => record["step"] === step);
    }
}

/** Time that runs ahead as fast as the pages answer: each pause steps it, waiting only a moment. */
export class SteppedClock implements MeetingClock {
    static readonly REAL_PAUSE_MS = 5;

    time = 0;

    now(): number {
        return this.time;
    }

    async pause(milliseconds: number): Promise<void> {
        this.time += milliseconds;
        await new Promise<void>((resolve: () => void) => setTimeout(resolve, SteppedClock.REAL_PAUSE_MS));
    }
}
