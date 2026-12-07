import { afterAll, beforeAll, describe, expect, test } from "vitest";
import selectors_json from "../src/assets/selectors.json";
import type { MeetingPlatform } from "../src/meeting/meeting-link.js";
import type { MeetingPhase } from "../src/meeting/meeting-record.js";
import { MeetingRunner } from "../src/meeting/meeting-runner.js";
import type { MeetingRunOutcome } from "../src/meeting/meeting-runner.js";
import { MeetingCall } from "../src/meeting/meeting-selectors.js";
import type { MeetingSelectors } from "../src/meeting/meeting-selectors.js";
import { FixtureBrowser, FixtureFiles, SteppedClock } from "./fixture-browser.js";

const SECRETARY = "Ada Lovelace";
const ADMISSION_LIMIT_MS = 10 * 60 * 1000;
const TEST_LIMIT_MS = 60_000;

let fixtures: FixtureBrowser;

function selectors(platform: MeetingPlatform): MeetingSelectors {
    const found = MeetingCall.read(selectors_json).get(platform);
    if (found === undefined) {
        throw new Error(`no selectors for ${platform}`);
    }
    return found;
}

/** A run over the fixture pages: each phase reached, with what the service does next. */
class FixtureRun {
    readonly files = new FixtureFiles();
    readonly clock = new SteppedClock();
    readonly list_phases: MeetingPhase[] = [];
    readonly runner: MeetingRunner;
    hides = 0;
    private readonly list_reactions: Promise<void>[] = [];

    constructor(options: {
        platform: MeetingPlatform;
        first_page: string;
        on_phase: (phase: MeetingPhase, run: FixtureRun) => Promise<void> | void;
        admission_limit_ms?: number;
    }) {
        const list_selectors = selectors(options.platform);
        this.runner = new MeetingRunner({
            platform: options.platform,
            url: FixtureBrowser.url(options.first_page),
            selectors: list_selectors,
            hook_source: "",
            tools_source: FixtureBrowser.tools_source(),
            display_name: SECRETARY,
            folder: "recordings/fixture",
            profile: "fixture",
            admission_limit_ms: options.admission_limit_ms ?? ADMISSION_LIMIT_MS,
            call_limit_ms: ADMISSION_LIMIT_MS,
        }, {
            browser: fixtures,
            files: this.files,
            clock: this.clock,
            on_phase: (phase: MeetingPhase) => {
                this.list_phases.push(phase);
                const reaction = options.on_phase(phase, this);
                if (reaction !== undefined) {
                    this.list_reactions.push(reaction);
                }
            },
            is_browser_hidden: async () => true,
            show_page: (page_id: string) => fixtures.focus(page_id),
            hide_browser: async () => {
                this.hides += 1;
            },
        });
    }

    async run(): Promise<MeetingRunOutcome> {
        const outcome = await this.runner.run();
        await Promise.all(this.list_reactions);
        return outcome;
    }

    async joined_name(): Promise<string | null> {
        return fixtures.page.evaluate(() => sessionStorage.getItem("joined_name"));
    }
}

beforeAll(async () => {
    fixtures = await FixtureBrowser.start();
});

afterAll(async () => {
    await fixtures.stop();
});

describe("joining Meet over its fixture pages", () => {
    test("types the name, asks to join, waits to be let in and hears it was denied", async () => {
        const run = new FixtureRun({
            platform: "meet",
            first_page: "meet-prejoin.html",
            on_phase: async (phase: MeetingPhase, current: FixtureRun) => {
                if (phase === "waiting") {
                    expect(await current.joined_name()).toBe(SECRETARY);
                    await fixtures.show("meet-denied.html");
                }
            },
        });
        const outcome = await run.run();
        expect(run.list_phases).toEqual(["joining", "waiting"]);
        expect(outcome.phase).toBe("failed");
        expect(outcome.reason).toBe(`The meeting did not let ${SECRETARY} in.`);
        expect(run.files.steps("fill_name")[0]).toMatchObject({ is_typed: true });
        expect(run.files.steps("join_click")[0]).toMatchObject({ clicked: "Ask to join" });
        expect(run.files.steps("prejoin_mic_muted").length).toBe(1);
        expect(run.files.steps("camera_on").length).toBe(1);
    }, TEST_LIMIT_MS);

    test("is let in, mutes, and leaves when asked", async () => {
        const run = new FixtureRun({
            platform: "meet",
            first_page: "meet-prejoin.html",
            on_phase: async (phase: MeetingPhase, current: FixtureRun) => {
                if (phase === "waiting") {
                    await fixtures.show("meet-in-call.html");
                } else if (phase === "in_call") {
                    current.runner.request_leave();
                }
            },
        });
        const outcome = await run.run();
        expect(run.list_phases).toEqual(["joining", "waiting", "in_call", "leaving"]);
        expect(outcome.phase).toBe("ended");
        expect(outcome.joined_at).toBeInstanceOf(Date);
        expect(run.files.steps("leave_click").length).toBe(1);
        expect(fixtures.page.url()).toContain("meet-left.html");
    }, TEST_LIMIT_MS);

    test("says plainly when the meeting lets in signed-in accounts only", async () => {
        const run = new FixtureRun({
            platform: "meet",
            first_page: "meet-prejoin.html?next=meet-guests-refused.html",
            on_phase: () => undefined,
        });
        const outcome = await run.run();
        expect(run.list_phases).toEqual(["joining"]);
        expect(outcome.phase).toBe("failed");
        expect(outcome.refusal).toBe("guests_refused");
        expect(outcome.reason).toBe(MeetingRunner.refusal_reason("guests_refused", SECRETARY));
        expect(outcome.reason).toContain("could not ask to join as a guest");
        expect(run.files.steps("stuck")[0]).toMatchObject({ reason: "guests_refused" });
    }, TEST_LIMIT_MS);

    test("gives up when no one lets it in in time", async () => {
        const run = new FixtureRun({
            platform: "meet",
            first_page: "meet-prejoin.html",
            on_phase: () => undefined,
            admission_limit_ms: 120_000,
        });
        const outcome = await run.run();
        expect(run.list_phases).toEqual(["joining", "waiting"]);
        expect(outcome.phase).toBe("failed");
        expect(outcome.reason).toBe(`No one let ${SECRETARY} in within 2 minutes.`);
    }, TEST_LIMIT_MS);

    test("stops waiting when told to", async () => {
        const run = new FixtureRun({
            platform: "meet",
            first_page: "meet-prejoin.html",
            on_phase: (phase: MeetingPhase, current: FixtureRun) => {
                if (phase === "waiting") {
                    current.runner.request_leave();
                }
            },
        });
        const outcome = await run.run();
        expect(outcome.phase).toBe("failed");
        expect(outcome.reason).toBe("stopped before getting in");
    }, TEST_LIMIT_MS);
});

describe("joining Zoom's web client over its fixture pages", () => {
    test("types the name, mutes the preview, waits in the waiting room and joins the audio", async () => {
        const run = new FixtureRun({
            platform: "zoom",
            first_page: "zoom-prejoin.html",
            on_phase: async (phase: MeetingPhase, current: FixtureRun) => {
                if (phase === "waiting") {
                    expect(await current.joined_name()).toBe(SECRETARY);
                    await fixtures.show("zoom-in-call.html");
                } else if (phase === "in_call") {
                    current.runner.request_leave();
                }
            },
        });
        const outcome = await run.run();
        expect(run.list_phases).toEqual(["joining", "waiting", "in_call", "leaving"]);
        expect(outcome.phase).toBe("ended");
        expect(run.files.steps("fill_name")[0]).toMatchObject({ is_typed: true });
        expect(run.files.steps("preview_mic_mute_click").length).toBe(1);
        expect(run.files.steps("join_computer_audio").length).toBe(1);
        expect(run.files.steps("call_mic_muted").length).toBe(1);
    }, TEST_LIMIT_MS);

    test("says plainly when the meeting is for signed-in Zoom users only", async () => {
        const run = new FixtureRun({
            platform: "zoom",
            first_page: "zoom-prejoin.html?next=zoom-sign-in-required.html",
            on_phase: () => undefined,
        });
        const outcome = await run.run();
        expect(outcome.phase).toBe("failed");
        expect(outcome.refusal).toBe("sign_in_required");
        expect(outcome.reason).toBe(`This Zoom meeting is only for people signed in to Zoom, so ${SECRETARY} could not join as a guest.`);
    }, TEST_LIMIT_MS);

    test("a meeting that denied the request is not taken for one refusing guests", async () => {
        const run = new FixtureRun({
            platform: "meet",
            first_page: "meet-prejoin.html?next=meet-denied.html",
            on_phase: () => undefined,
        });
        const outcome = await run.run();
        expect(outcome.refusal).toBeUndefined();
        expect(outcome.reason).toBe(`The meeting did not let ${SECRETARY} in.`);
    }, TEST_LIMIT_MS);

    test("brings a CAPTCHA to the user without touching it, and goes on once it is done", async () => {
        const focused_before = fixtures.list_focused.length;
        const run = new FixtureRun({
            platform: "zoom",
            first_page: "zoom-prejoin.html?next=zoom-captcha.html",
            on_phase: async (phase: MeetingPhase, current: FixtureRun) => {
                if (phase === "verifying") {
                    for (let wait = 0; wait < 20; wait += 1) {
                        await current.clock.pause(1000);
                    }
                    expect(fixtures.list_focused.slice(focused_before)).toEqual([FixtureBrowser.PAGE_ID]);
                    expect(current.hides).toBe(0);
                    await fixtures.show("zoom-waiting-room.html");
                } else if (phase === "waiting") {
                    current.runner.request_leave();
                }
            },
        });
        const outcome = await run.run();
        expect(run.list_phases).toEqual(["joining", "verifying", "joining", "waiting"]);
        expect(outcome.reason).toBe("stopped before getting in");
        expect(run.hides).toBe(1);
        expect(run.files.steps("stuck")[0]).toMatchObject({ reason: "captcha" });
        expect(run.files.steps("captcha_done").length).toBe(1);
        expect(await fixtures.page.evaluate(() => sessionStorage.getItem("clicked_during_check"))).toBeNull();
    }, TEST_LIMIT_MS);

    test("does not take the invisible reCAPTCHA's badge for a check", async () => {
        const run = new FixtureRun({
            platform: "zoom",
            first_page: "zoom-prejoin.html",
            on_phase: (phase: MeetingPhase, current: FixtureRun) => {
                if (phase === "waiting") {
                    current.runner.request_leave();
                }
            },
        });
        await run.run();
        expect(run.list_phases).toEqual(["joining", "waiting"]);
    }, TEST_LIMIT_MS);

    test("leaves the name alone when the address filled it in", async () => {
        const run = new FixtureRun({
            platform: "zoom",
            first_page: `zoom-prejoin.html?uname=${encodeURIComponent(SECRETARY)}`,
            on_phase: (phase: MeetingPhase, current: FixtureRun) => {
                if (phase === "waiting") {
                    current.runner.request_leave();
                }
            },
        });
        await run.run();
        expect(run.files.steps("name_ready").length).toBe(1);
        expect(run.files.steps("fill_name").length).toBe(0);
        expect(await run.joined_name()).toBe(SECRETARY);
    }, TEST_LIMIT_MS);
});
