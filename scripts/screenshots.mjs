import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

/**
 * Renders the README's screenshots: starts the dev server, where the mock
 * host stands in for RollRook and the background view seeds made-up demo
 * meetings, and photographs each view in RollRook's bundled headless
 * Chromium with a throwaway profile, in the light and the dark theme.
 */
class ScreenshotRun {
    static OUT_DIR = "screenshots";

    /** Where the renders are copied for comparison with the native ones, when asked. */
    static COPY_DIR = process.env.MEETINGS_RENDER_COPY ?? "";

    static SCALE = 2;

    static SETTLE_MS = 1600;

    /** CSS transitions run on real time, whatever the page's clock says. */
    static TRANSITION_MS = 1200;

    static PAGE_SIZE = { width: 1100, height: 720 };

    static DETAIL_SIZE = { width: 1100, height: 980 };

    static SETTINGS_SIZE = { width: 720, height: 600 };

    static TOOLBAR_TAG = "rollrook-mock-host";

    static LIVE_KEY = "meetings-demo-live";

    /** The moment the demo is set at: midday, after the morning's calendar meetings nobody sent the secretary to. */
    static DEMO_NOW = new Date("2026-12-08T12:05:00+08:00");

    /**
     * @param browser - the headless browser
     * @param base_url - where the dev server listens
     * @param options - the theme, the view's html file, the viewport, whether a meeting is live, and what to wait for
     * @returns a page showing the view, its demo data loaded
     */
    static async open(browser, base_url, options) {
        const context = await browser.newContext({
            viewport: options.size,
            deviceScaleFactor: ScreenshotRun.SCALE,
            colorScheme: options.scheme,
            reducedMotion: "no-preference",
            locale: "en-US",
            timezoneId: "Asia/Singapore",
        });
        if (options.is_live) {
            await context.addInitScript((key) => localStorage.setItem(key, "1"), ScreenshotRun.LIVE_KEY);
        }
        await context.clock.install({ time: ScreenshotRun.DEMO_NOW });
        const page = await context.newPage();
        page.on("pageerror", (err) => console.error(`${options.view}: ${err.message}`));
        page.on("console", (message) => {
            if (message.type() === "error") {
                console.error(`${options.view}: ${message.text()}`);
            }
        });
        await page.goto(`${base_url}${options.view}`);
        await page.addStyleTag({ content: `${ScreenshotRun.TOOLBAR_TAG} { display: none !important; }` });
        await ScreenshotRun.until(page, options.ready);
        await ScreenshotRun.settle(page);
        return page;
    }

    /**
     * Run the page's faked clock until something shows.
     *
     * @param page - a page
     * @param selector - what must show
     */
    static async until(page, selector) {
        for (let attempt = 0; attempt < 60; attempt += 1) {
            if (await page.locator(selector).count() > 0) {
                return;
            }
            await page.clock.runFor(250);
            await page.waitForTimeout(50);
        }
        throw new Error(`${selector} never showed`);
    }

    /**
     * Let the animations finish: the demo's clock is faked, so time is run forward by hand.
     *
     * @param page - a page
     */
    static async settle(page) {
        await page.clock.runFor(ScreenshotRun.SETTLE_MS);
        await page.waitForTimeout(ScreenshotRun.TRANSITION_MS);
    }

    /**
     * @param page - a page
     * @param name - the file's name without extension
     */
    static async save(page, name) {
        const file_path = path.join(ScreenshotRun.OUT_DIR, `${name}.png`);
        await page.screenshot({ path: file_path });
        if (ScreenshotRun.COPY_DIR !== "") {
            fs.copyFileSync(file_path, path.join(ScreenshotRun.COPY_DIR, `${name}.png`));
        }
        console.log(file_path);
    }

    /**
     * @param browser - the headless browser
     * @param base_url - where the dev server listens
     * @param scheme - light or dark
     */
    static async shoot(browser, base_url, scheme) {
        const home = await ScreenshotRun.open(browser, base_url, { scheme, view: "page.html", size: ScreenshotRun.PAGE_SIZE, is_live: false, ready: ".home-name:not(:empty)" });
        await ScreenshotRun.save(home, `page-home-${scheme}`);
        await home.context().close();

        const unattended = await ScreenshotRun.open(browser, base_url, { scheme, view: "page.html", size: ScreenshotRun.PAGE_SIZE, is_live: false, ready: ".status-label.is-not-attended" });
        await unattended.locator(".row-button", { hasText: "Simulator Sync" }).click();
        await ScreenshotRun.until(unattended, ".detail-title");
        await ScreenshotRun.settle(unattended);
        await ScreenshotRun.save(unattended, `page-unattended-${scheme}`);
        await unattended.context().close();

        const detail = await ScreenshotRun.open(browser, base_url, { scheme, view: "page.html", size: ScreenshotRun.DETAIL_SIZE, is_live: false, ready: ".row-button" });
        await detail.locator(".row-button", { hasText: "Design review" }).click();
        await ScreenshotRun.until(detail, ".turn");
        await ScreenshotRun.settle(detail);
        await ScreenshotRun.save(detail, `page-detail-${scheme}`);
        await detail.locator("button.segment", { hasText: "Transcript" }).click();
        await ScreenshotRun.settle(detail);
        await ScreenshotRun.save(detail, `page-transcript-${scheme}`);
        await detail.locator(".row-button", { hasText: "Weekly sync" }).click();
        await ScreenshotRun.settle(detail);
        await ScreenshotRun.save(detail, `page-waiting-${scheme}`);
        await detail.context().close();

        const live = await ScreenshotRun.open(browser, base_url, { scheme, view: "page.html", size: ScreenshotRun.PAGE_SIZE, is_live: true, ready: ".participant-chip" });
        await ScreenshotRun.save(live, `live-${scheme}`);
        await live.context().close();

        const settings = await ScreenshotRun.open(browser, base_url, { scheme, view: "settings.html", size: ScreenshotRun.SETTINGS_SIZE, is_live: false, ready: ".account-status" });
        await ScreenshotRun.save(settings, `settings-${scheme}`);
        const google = settings.locator(".account-row").first();
        await google.locator("button", { hasText: "Sign out" }).click();
        await ScreenshotRun.until(settings, ".account-row .rr-primary");
        await ScreenshotRun.settle(settings);
        await google.locator("button", { hasText: "Sign in" }).click();
        await ScreenshotRun.until(settings, ".sign-in-waiting");
        await ScreenshotRun.settle(settings);
        await ScreenshotRun.save(settings, `signin-${scheme}`);
        await settings.context().close();
    }
}

async function main() {
    fs.mkdirSync(ScreenshotRun.OUT_DIR, { recursive: true });
    if (ScreenshotRun.COPY_DIR !== "") {
        fs.mkdirSync(ScreenshotRun.COPY_DIR, { recursive: true });
    }
    const server = await createServer({ server: { port: 0, strictPort: false }, logLevel: "error" });
    await server.listen();
    const base_url = server.resolvedUrls?.local[0] ?? "http://localhost:5173/";
    const browser = await chromium.launch({ headless: true });
    try {
        for (const scheme of ["light", "dark"]) {
            await ScreenshotRun.shoot(browser, base_url, scheme);
        }
    } finally {
        await browser.close();
        await server.close();
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
