import { RollRookError } from "@rollrook-ai/sdk";
import type { BindingOptions } from "@rollrook-ai/sdk";
import { MeetingFiles } from "../processing/meeting-files.js";
import type { MeetingPlatform } from "./meeting-link.js";
import { MeetingLog, MeetingPage } from "./meeting-page.js";
import type { FoundControl, MeetingBrowser, MeetingClock, MeetingLogFiles } from "./meeting-page.js";
import type { JoinRefusal, MeetingPhase } from "./meeting-record.js";
import type { ControlPattern, MeetingCallState, MeetingSelectors } from "./meeting-selectors.js";
import { CallWatch, MeetingCall } from "./meeting-selectors.js";

/** What a meeting run needs: the service, where to go, how to find its controls, the recorder, the name to type and the folder. */
export interface MeetingRunSettings {
    platform: MeetingPlatform;
    url: string;
    selectors: MeetingSelectors;
    /** The recorder hook, its config set first. */
    hook_source: string;
    tools_source: string;
    display_name: string;
    /** The meeting's folder in the data folder. */
    folder: string;
    /** The browser profile the secretary attends in. */
    profile: string;
    admission_limit_ms: number;
    call_limit_ms: number;
}

/** What a meeting run is driven with and reports to. */
export interface MeetingRunHost {
    browser: MeetingBrowser;
    files: MeetingLogFiles;
    clock: MeetingClock;
    /** Told each phase as the secretary reaches it. */
    on_phase(phase: MeetingPhase): void;
    /** Whether the secretary's browser is hidden now. */
    is_browser_hidden(): Promise<boolean>;
    /** Bring the browser forward with the meeting's page in front, for the user to act in. */
    show_page(page_id: string): Promise<void>;
    /** Hide the browser again. */
    hide_browser(): Promise<void>;
}

/** How a run ended. */
export interface MeetingRunOutcome {
    phase: MeetingPhase;
    joined_at: Date | undefined;
    ended_at: Date;
    reason: string;
    /** Why the meeting would not have the secretary as a guest, when it said so. */
    refusal: JoinRefusal | undefined;
}

/**
 * One meeting attended: opens a tab of its own in the secretary's browser
 * with the recorder injected, gets through the service's pre-join page,
 * waits to be let in, joins the audio muted, watches the call until it
 * ends or the secretary is told to leave, then leaves.
 */
export class MeetingRunner {
    static readonly ADMISSION_LIMIT_MS = 15 * 60 * 1000;
    static readonly CALL_LIMIT_MS = 240 * 60 * 1000;
    static readonly BLANK_URL = "about:blank";

    private static readonly STEP_PAUSE_MS = 1000;
    private static readonly MONITOR_PAUSE_MS = 250;
    private static readonly MONITOR_CHECKS_EVERY = 24;
    private static readonly JOIN_CLICK_LIMIT = 5;
    private static readonly JOIN_CLICK_PAUSE_MS = 2500;
    private static readonly NAVIGATE_PAUSE_MS = 3000;
    private static readonly BROWSER_LINK_PAUSE_MS = 2000;
    private static readonly STUCK_FIRST_MS = 6000;
    private static readonly STUCK_REPEAT_MS = 30_000;
    private static readonly AUDIO_JOIN_ATTEMPTS = 15;
    private static readonly AUDIO_JOIN_PAUSE_MS = 1500;
    private static readonly MUTE_ATTEMPTS = 3;
    private static readonly MUTE_PAUSE_MS = 800;
    private static readonly LEAVE_PAUSE_MS = 1200;
    private static readonly LEFT_PAUSE_MS = 1500;
    private static readonly MS_PER_MINUTE = 60_000;

    private readonly settings: MeetingRunSettings;
    private readonly host: MeetingRunHost;
    private readonly log: MeetingLog;
    private is_leave_requested = false;
    private is_tab_closed = false;
    private refusal: JoinRefusal | undefined = undefined;
    private current_page_id: string | undefined = undefined;

    /**
     * @param settings - what the run needs
     * @param host - the browser, the clock and who hears of each phase
     */
    constructor(settings: MeetingRunSettings, host: MeetingRunHost) {
        this.settings = settings;
        this.host = host;
        this.log = new MeetingLog(settings.folder, host.browser, host.files);
    }

    /**
     * The recorder's config and hook, as injected into every document of the tab.
     *
     * @param hook - the recorder's source
     * @param platform - the service
     * @param selectors - the service's selectors
     * @returns the source to inject
     */
    static hook_source(hook: string, platform: MeetingPlatform, selectors: MeetingSelectors): string {
        const config = {
            platform,
            frame_meta: "auto",
            output_tap: true,
            encoded_tap: true,
            encoded_decode: true,
            dom: selectors.dom,
        };
        return `window.__attendee_config = ${JSON.stringify(config)};\n${hook}`;
    }

    /**
     * Where the recorder's calls go: audio into `tracks/<track>.s16`, indexed
     * in `pcm-index.jsonl`, the rest into their JSON-lines files; the page's
     * tiles, speaking marks, roster and each audio chunk's level forwarded.
     *
     * @param folder - the meeting's folder
     * @returns the binding's options
     */
    static binding(folder: string): BindingOptions {
        const map_files: Record<string, string> = {};
        for (const type of ["pcm", "sources", "encoded_frames", "frame_meta_sample", ...MeetingFiles.SET_DOM_TYPES]) {
            map_files[type] = MeetingFiles.file_name(MeetingFiles.file_for_type(type));
        }
        return {
            record: {
                folder,
                map_files,
                other_file: MeetingFiles.file_name("events"),
                chunks: {
                    list_types: ["pcm"],
                    field: "pcm",
                    key_field: "track",
                    folder: MeetingFiles.TRACKS_FOLDER,
                    extension: MeetingFiles.TRACK_EXTENSION,
                    format: "s16le",
                },
            },
            list_forward: ["pcm", "tiles", "speaking", "roster"],
        };
    }

    /**
     * What the secretary says when a meeting would not have it as a guest.
     *
     * @param refusal - why
     * @param display_name - the secretary's name
     * @returns the sentence
     */
    static refusal_reason(refusal: JoinRefusal, display_name: string): string {
        if (refusal === "guests_refused") {
            return `This Google Meet lets in only people signed in to a Google account, so ${display_name} could not ask to join as a guest.`;
        }
        return `This Zoom meeting is only for people signed in to Zoom, so ${display_name} could not join as a guest.`;
    }

    /**
     * Whether the pre-join page's name field needs the secretary's name
     * typed: when it is empty, or holds another name, such as the signed-in
     * Zoom account's or one left from an earlier join.
     *
     * @param field_value - what the field holds
     * @param display_name - the secretary's name
     * @returns whether to type the name over it
     */
    static needs_name(field_value: string, display_name: string): boolean {
        return field_value.trim() !== display_name.trim();
    }

    /** The tab the meeting runs in, once it is open. */
    get page_id(): string | undefined {
        return this.current_page_id;
    }

    /** Ask the secretary to leave, or to stop trying to get in. */
    request_leave(): void {
        this.is_leave_requested = true;
    }

    /** Note that the tab closed, by the user's hand or the browser's quitting. */
    note_tab_closed(): void {
        this.is_tab_closed = true;
    }

    /**
     * @returns how the meeting went
     */
    async run(): Promise<MeetingRunOutcome> {
        let joined_at: Date | undefined = undefined;
        let phase: MeetingPhase = "failed";
        let reason = "";
        try {
            const page = await this.open_tab();
            this.host.on_phase("joining");
            await this.log.write("open", { platform: this.settings.platform, origin: new URL(this.settings.url).host });
            await this.host.browser.navigate(page.page_id, this.settings.url);
            await this.host.clock.pause(MeetingRunner.NAVIGATE_PAUSE_MS);
            const join_reason = await this.join(page);
            if (join_reason === undefined) {
                joined_at = new Date();
                this.host.on_phase("in_call");
                await this.after_join(page);
                reason = await this.watch_call(page);
                phase = "ended";
                if (!this.is_tab_closed) {
                    this.host.on_phase("leaving");
                    await this.leave(page);
                }
            } else {
                reason = join_reason;
                await this.log.write("join_failed", { reason });
            }
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            reason = err.message;
            await this.log.write("error", { message: reason });
        }
        const page_id = this.current_page_id;
        if (page_id !== undefined && !this.is_tab_closed) {
            try {
                await this.host.browser.close(page_id);
            } catch (err: unknown) {
                if (!(err instanceof RollRookError)) {
                    throw err;
                }
            }
        }
        return {
            phase,
            joined_at,
            ended_at: new Date(),
            reason,
            refusal: this.refusal,
        };
    }

    private async open_tab(): Promise<MeetingPage> {
        const page_id = await this.host.browser.open(MeetingRunner.BLANK_URL, {
            profile: this.settings.profile,
            is_background: true,
        });
        this.current_page_id = page_id;
        await this.host.browser.add_script(page_id, this.settings.hook_source);
        await this.host.browser.add_binding(page_id, MeetingFiles.BINDING_NAME, MeetingRunner.binding(this.settings.folder));
        return new MeetingPage({
            page_id,
            tools_source: this.settings.tools_source,
            log: this.log,
            browser: this.host.browser,
            clock: this.host.clock,
        });
    }

    private async call_state(page: MeetingPage): Promise<MeetingCallState> {
        const selectors = this.settings.selectors;
        const text = await page.text();
        const has_call_control = await page.find(selectors.list_in_call) !== undefined;
        const evidence = selectors.in_call_evidence;
        const tile_count = evidence !== undefined && has_call_control ? await page.count(evidence.css) : 0;
        return MeetingCall.judge({ text, has_call_control, tile_count, selectors });
    }

    private get is_stopped(): boolean {
        return this.is_leave_requested || this.is_tab_closed;
    }

    /** @returns undefined once in the call, else why it did not get in */
    private async join(page: MeetingPage): Promise<string | undefined> {
        const selectors = this.settings.selectors;
        const deadline = this.host.clock.now() + this.settings.admission_limit_ms;
        let is_prepared = false;
        let join_clicks = 0;
        let unknown_since: number | undefined = undefined;
        let last_stuck: number | undefined = undefined;
        let is_waiting = false;
        let is_checking = false;
        let was_hidden = false;
        while (this.host.clock.now() < deadline) {
            if (this.is_stopped) {
                return "stopped before getting in";
            }
            await this.host.clock.pause(MeetingRunner.STEP_PAUSE_MS);
            if (await this.is_captcha(page)) {
                if (!is_checking) {
                    is_checking = true;
                    unknown_since = undefined;
                    this.host.on_phase("verifying");
                    await page.stuck("captcha");
                    was_hidden = await this.host.is_browser_hidden();
                    await this.host.show_page(page.page_id);
                }
                continue;
            }
            if (is_checking) {
                is_checking = false;
                this.host.on_phase(is_waiting ? "waiting" : "joining");
                await this.log.write("captcha_done");
                if (was_hidden) {
                    await this.host.hide_browser();
                }
            }
            const state = await this.call_state(page);
            if (state === "in_call") {
                await this.log.write("in_call");
                return undefined;
            }
            if (state === "lobby") {
                unknown_since = undefined;
                if (!is_waiting) {
                    is_waiting = true;
                    this.host.on_phase("waiting");
                    await this.log.write("waiting_for_admission");
                }
                await page.click(selectors.list_dismiss, "dismiss_dialog");
                continue;
            }
            const text = await page.text();
            const refusal = MeetingCall.refusal(text, selectors);
            if (refusal !== undefined) {
                await page.stuck(refusal);
                this.refusal = refusal;
                return MeetingRunner.refusal_reason(refusal, this.settings.display_name);
            }
            if (MeetingCall.matches(selectors.denied_text, text)) {
                await page.stuck("denied");
                return `The meeting did not let ${this.settings.display_name} in.`;
            }
            if (await page.click(selectors.list_dismiss, "dismiss_dialog") !== undefined) {
                continue;
            }
            if (await page.click(selectors.list_browser_link, "join_from_browser") !== undefined) {
                await this.host.clock.pause(MeetingRunner.BROWSER_LINK_PAUSE_MS);
                continue;
            }
            const join_button = await page.find(selectors.list_join);
            const list_prejoin_mic = this.settings.platform === "meet" ? selectors.list_mic : selectors.list_preview_mic;
            const name_field = await page.find(selectors.list_name_input);
            const has_prejoin_mic = await page.find(list_prejoin_mic) !== undefined;
            if (join_button !== undefined || name_field !== undefined || has_prejoin_mic) {
                unknown_since = undefined;
                if (!is_prepared) {
                    is_prepared = true;
                    await this.prepare(page, name_field);
                    continue;
                }
                if (join_button !== undefined && join_clicks < MeetingRunner.JOIN_CLICK_LIMIT) {
                    join_clicks += 1;
                    await page.click(selectors.list_join, "join_click");
                    await this.host.clock.pause(MeetingRunner.JOIN_CLICK_PAUSE_MS);
                }
                continue;
            }
            const now = this.host.clock.now();
            unknown_since = unknown_since ?? now;
            if (
                now - unknown_since > MeetingRunner.STUCK_FIRST_MS
                && (last_stuck === undefined || now - last_stuck > MeetingRunner.STUCK_REPEAT_MS)
            ) {
                last_stuck = now;
                await page.stuck("no_known_control");
            }
        }
        await page.stuck("admission_timeout");
        const minutes = Math.max(1, Math.round(this.settings.admission_limit_ms / MeetingRunner.MS_PER_MINUTE));
        return `No one let ${this.settings.display_name} in within ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`;
    }

    /** Whether the page asks a person to prove they are one, which the secretary never answers. */
    private async is_captcha(page: MeetingPage): Promise<boolean> {
        const selectors = this.settings.selectors;
        if (selectors.captcha_css !== "" && await page.count_shown(selectors.captcha_css) > 0) {
            return true;
        }
        return MeetingCall.matches(selectors.captcha_text, await page.text());
    }

    private async prepare(page: MeetingPage, name_field: FoundControl | undefined): Promise<void> {
        const selectors = this.settings.selectors;
        if (name_field !== undefined) {
            if (MeetingRunner.needs_name(name_field.value, this.settings.display_name)) {
                if (name_field.value !== "") {
                    await this.log.write("name_prefilled", { value: name_field.value });
                }
                await page.fill(selectors.list_name_input, this.settings.display_name, "fill_name");
            } else {
                await this.log.write("name_ready");
            }
        }
        const passcode = await page.find(selectors.list_passcode_input);
        if (passcode !== undefined && passcode.value === "") {
            await page.stuck("passcode_needed");
        }
        if (this.settings.platform === "meet") {
            await this.mute_microphone(page, selectors.list_mic, "prejoin_mic");
            await this.turn_camera_on(page);
        } else {
            await this.mute_microphone(page, selectors.list_preview_mic, "preview_mic");
        }
    }

    private async mute_microphone(page: MeetingPage, list_patterns: ControlPattern[] | undefined, step: string): Promise<boolean> {
        for (let attempt = 0; attempt < MeetingRunner.MUTE_ATTEMPTS; attempt += 1) {
            const found = await page.find(list_patterns);
            if (found === undefined) {
                await this.log.write(`${step}_not_found`);
                return false;
            }
            if (MeetingCall.matches(this.settings.selectors.mic_muted_label, MeetingPage.caption(found))) {
                await this.log.write(`${step}_muted`);
                return true;
            }
            await page.click(list_patterns, `${step}_mute_click`);
            await this.host.clock.pause(MeetingRunner.MUTE_PAUSE_MS);
        }
        await page.stuck(`${step}_cannot_mute`);
        return false;
    }

    private async turn_camera_on(page: MeetingPage): Promise<void> {
        const selectors = this.settings.selectors;
        const found = await page.find(selectors.list_camera);
        if (found === undefined) {
            await this.log.write("camera_not_found");
            return;
        }
        if (MeetingCall.matches(selectors.camera_off_label, MeetingPage.caption(found))) {
            await page.click(selectors.list_camera, "camera_on");
        }
    }

    private async after_join(page: MeetingPage): Promise<void> {
        const selectors = this.settings.selectors;
        if (this.settings.platform === "zoom") {
            let is_audio_joined = false;
            for (let attempt = 0; attempt < MeetingRunner.AUDIO_JOIN_ATTEMPTS && !is_audio_joined; attempt += 1) {
                await page.click(selectors.list_dismiss, "dismiss_dialog");
                if (await page.click(selectors.list_audio_join, "join_computer_audio") !== undefined) {
                    is_audio_joined = true;
                    await this.host.clock.pause(MeetingRunner.AUDIO_JOIN_PAUSE_MS);
                } else if (await page.find(selectors.list_mic) !== undefined) {
                    is_audio_joined = true;
                } else {
                    await this.host.clock.pause(MeetingRunner.STEP_PAUSE_MS);
                }
            }
            if (!is_audio_joined) {
                await page.stuck("join_audio_not_found");
            }
        }
        await page.click(selectors.list_dismiss, "dismiss_dialog");
        await this.mute_microphone(page, selectors.list_mic, "call_mic");
    }

    private async watch_call(page: MeetingPage): Promise<string> {
        const deadline = this.host.clock.now() + this.settings.call_limit_ms;
        const watch = new CallWatch();
        let tick = 0;
        while (this.host.clock.now() < deadline) {
            if (this.is_leave_requested) {
                return "left when asked";
            }
            if (this.is_tab_closed) {
                return "its window was closed";
            }
            await this.host.clock.pause(MeetingRunner.MONITOR_PAUSE_MS);
            tick += 1;
            if (tick % MeetingRunner.MONITOR_CHECKS_EVERY !== 0) {
                continue;
            }
            if (watch.observe(await this.call_state(page))) {
                await this.log.write("call_ended", {}, page.page_id);
                return "the call ended";
            }
        }
        return "it reached the longest call it stays for";
    }

    private async leave(page: MeetingPage): Promise<void> {
        const selectors = this.settings.selectors;
        if (await page.click(selectors.list_leave, "leave_click") !== undefined) {
            await this.host.clock.pause(MeetingRunner.LEAVE_PAUSE_MS);
            await page.click(selectors.list_leave_confirm, "leave_confirm");
            await this.host.clock.pause(MeetingRunner.LEFT_PAUSE_MS);
        } else {
            await this.log.write("leave_control_not_found");
        }
        await this.log.write("left");
    }
}
