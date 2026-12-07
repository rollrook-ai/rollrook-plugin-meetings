import { Wire } from "@rollrook-ai/sdk";
import type { JsonObject, JsonValue } from "@rollrook-ai/sdk";
import { MeetingError } from "./meeting-error.js";
import type { MeetingPlatform } from "./meeting-link.js";
import { MeetingLink } from "./meeting-link.js";
import type { JoinRefusal } from "./meeting-record.js";

/** One way to find a control in a meeting's page: a CSS selector, an accessible label or visible text, the last two regular expressions. */
export interface ControlPattern {
    css?: string;
    label?: string;
    text?: string;
}

/** How many of an element prove the secretary is in the call and not alone in a lobby. */
export interface InCallEvidence {
    css: string;
    min_count: number;
}

/** What the secretary looks for in one service's pages, from `selectors.json`. */
export interface MeetingSelectors {
    list_in_call: ControlPattern[];
    list_dismiss: ControlPattern[];
    list_name_input: ControlPattern[];
    list_passcode_input: ControlPattern[] | undefined;
    list_browser_link: ControlPattern[] | undefined;
    list_join: ControlPattern[];
    list_mic: ControlPattern[];
    list_preview_mic: ControlPattern[] | undefined;
    mic_muted_label: string;
    list_camera: ControlPattern[];
    camera_off_label: string;
    list_audio_join: ControlPattern[] | undefined;
    lobby_text: string;
    denied_text: string;
    /** What the page says when it asks a person to prove they are one. */
    captcha_text: string;
    /** The frames and boxes of such a check. */
    captcha_css: string;
    /** What Meet says when the meeting lets in signed-in accounts only. */
    guests_refused_text: string;
    /** What Zoom says when the meeting is for signed-in users only. */
    sign_in_required_text: string;
    ended_text: string;
    list_leave: ControlPattern[];
    list_leave_confirm: ControlPattern[];
    in_call_evidence: InCallEvidence | undefined;
    /** The recorder's page reading settings, handed to the hook as they are. */
    dom: JsonValue;
}

/** What a look at the page says of the call. */
export type MeetingCallState = "in_call" | "lobby" | "other";

/** Reading `selectors.json` and judging a page by it. */
export class MeetingCall {
    /**
     * @param raw - the parsed `selectors.json`
     * @returns each service's selectors
     * @throws MeetingError when a service's entry is malformed
     */
    static read(raw: unknown): Map<MeetingPlatform, MeetingSelectors> {
        const map_selectors = new Map<MeetingPlatform, MeetingSelectors>();
        if (!Wire.is_record(raw)) {
            throw new MeetingError("selectors.json is not an object");
        }
        for (const platform of MeetingLink.LIST_PLATFORMS) {
            const entry = raw[platform];
            if (entry !== undefined) {
                map_selectors.set(platform, MeetingCall.selectors(entry, platform));
            }
        }
        return map_selectors;
    }

    /**
     * @param pattern - a regular expression, matched case-insensitively
     * @param text - text from the page
     * @returns whether it matches; an empty pattern never does
     */
    static matches(pattern: string, text: string): boolean {
        return pattern !== "" && new RegExp(pattern, "i").test(text);
    }

    /**
     * Judge where the secretary is: a lobby's text means waiting; else in the
     * call only with a call control and, where the service needs it, enough
     * others in it.
     *
     * @param options - the page's text, whether it shows a call control, how many tiles, and the service's selectors
     * @returns the state
     */
    static judge(options: {
        text: string;
        has_call_control: boolean;
        tile_count: number;
        selectors: MeetingSelectors;
    }): MeetingCallState {
        if (MeetingCall.matches(options.selectors.lobby_text, options.text)) {
            return "lobby";
        }
        if (!options.has_call_control) {
            return "other";
        }
        const evidence = options.selectors.in_call_evidence;
        if (evidence !== undefined && options.tile_count < evidence.min_count) {
            return "lobby";
        }
        return "in_call";
    }

    /**
     * @param text - the page's text
     * @param selectors - the service's selectors
     * @returns why the meeting does not let a guest in, or undefined when the page does not say it refuses one
     */
    static refusal(text: string, selectors: MeetingSelectors): JoinRefusal | undefined {
        if (MeetingCall.matches(selectors.guests_refused_text, text)) {
            return "guests_refused";
        }
        if (MeetingCall.matches(selectors.sign_in_required_text, text)) {
            return "sign_in_required";
        }
        return undefined;
    }

    private static selectors(raw: unknown, platform: string): MeetingSelectors {
        if (!Wire.is_record(raw)) {
            throw new MeetingError(`the ${platform} selectors are not an object`);
        }
        const evidence = raw["in_call_evidence"];
        return {
            list_in_call: MeetingCall.patterns(raw["in_call"]) ?? [],
            list_dismiss: MeetingCall.patterns(raw["dismiss"]) ?? [],
            list_name_input: MeetingCall.patterns(raw["name_input"]) ?? [],
            list_passcode_input: MeetingCall.patterns(raw["passcode_input"]),
            list_browser_link: MeetingCall.patterns(raw["browser_link"]),
            list_join: MeetingCall.patterns(raw["join"]) ?? [],
            list_mic: MeetingCall.patterns(raw["mic"]) ?? [],
            list_preview_mic: MeetingCall.patterns(raw["preview_mic"]),
            mic_muted_label: MeetingCall.text(raw["mic_muted_label"]),
            list_camera: MeetingCall.patterns(raw["camera"]) ?? [],
            camera_off_label: MeetingCall.text(raw["camera_off_label"]),
            list_audio_join: MeetingCall.patterns(raw["audio_join"]),
            lobby_text: MeetingCall.text(raw["lobby_text"]),
            denied_text: MeetingCall.text(raw["denied_text"]),
            captcha_text: MeetingCall.text(raw["captcha_text"]),
            captcha_css: MeetingCall.text(raw["captcha_css"]),
            guests_refused_text: MeetingCall.text(raw["guests_refused_text"]),
            sign_in_required_text: MeetingCall.text(raw["sign_in_required_text"]),
            ended_text: MeetingCall.text(raw["ended_text"]),
            list_leave: MeetingCall.patterns(raw["leave"]) ?? [],
            list_leave_confirm: MeetingCall.patterns(raw["leave_confirm"]) ?? [],
            in_call_evidence: Wire.is_record(evidence) && typeof evidence["css"] === "string" && typeof evidence["min_count"] === "number"
                ? { css: evidence["css"], min_count: evidence["min_count"] }
                : undefined,
            dom: Wire.is_json(raw["dom"]) ? raw["dom"] : null,
        };
    }

    private static patterns(raw: unknown): ControlPattern[] | undefined {
        if (!Array.isArray(raw)) {
            return undefined;
        }
        return raw.filter((item: unknown) => Wire.is_record(item)).map((item: Record<string, unknown>) => {
            const pattern: ControlPattern = {};
            if (typeof item["css"] === "string") {
                pattern.css = item["css"];
            }
            if (typeof item["label"] === "string") {
                pattern.label = item["label"];
            }
            if (typeof item["text"] === "string") {
                pattern.text = item["text"];
            }
            return pattern;
        });
    }

    private static text(raw: unknown): string {
        return typeof raw === "string" ? raw : "";
    }

    /**
     * @param pattern - a control pattern
     * @returns it as JSON, for the page's tools
     */
    static pattern_json(pattern: ControlPattern): JsonObject {
        const map_pattern: JsonObject = {};
        if (pattern.css !== undefined) {
            map_pattern["css"] = pattern.css;
        }
        if (pattern.label !== undefined) {
            map_pattern["label"] = pattern.label;
        }
        if (pattern.text !== undefined) {
            map_pattern["text"] = pattern.text;
        }
        return map_pattern;
    }
}

/** Watches the call's state: it has ended only after enough looks in a row find it out of the call. */
export class CallWatch {
    static readonly OUT_OF_CALL_LIMIT = 8;

    private out_of_call_count = 0;

    /**
     * @param state - the latest look
     * @returns whether the call has ended
     */
    observe(state: MeetingCallState): boolean {
        this.out_of_call_count = state === "in_call" ? 0 : this.out_of_call_count + 1;
        return this.out_of_call_count >= CallWatch.OUT_OF_CALL_LIMIT;
    }
}
