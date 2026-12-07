import { Wire } from "@rollrook-ai/sdk";
import type { CalendarEvent, JsonObject } from "@rollrook-ai/sdk";
import { MeetingError } from "./meeting-error.js";

/** A meeting service the secretary joins. */
export type MeetingPlatform = "meet" | "zoom";

/**
 * A Google Meet or Zoom meeting's link: the service, the link as given and
 * the meeting's code (Meet's `abc-defg-hij`, Zoom's number). Kept in
 * `meeting.json` and `scheduled.json` as `{ platform, url, code }`.
 */
export class MeetingLink {
    static readonly LIST_PLATFORMS: readonly MeetingPlatform[] = ["meet", "zoom"];

    static readonly MAP_PLATFORM_TITLES: Readonly<Record<MeetingPlatform, string>> = {
        meet: "Google Meet",
        zoom: "Zoom",
    };

    private static readonly MEET_HOST = "meet.google.com";
    private static readonly ZOOM_HOST = "zoom.us";
    private static readonly LIST_ZOOM_SUFFIXES = [".zoom.us", ".zoom.com"];
    private static readonly ZOOM_WEB_CLIENT = "https://app.zoom.us/wc/join/";
    private static readonly ZOOM_PASSCODE_NAME = "pwd";
    private static readonly ZOOM_NAME_NAME = "uname";
    private static readonly ZOOM_WEB_CLIENT_PATH = "/wc/";
    private static readonly MEET_CODE_PATTERN = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:$|[/?#])/;
    private static readonly ZOOM_INVITE_PATTERN = /^\/(?:j|s|w)\/(\d{9,12})/;
    private static readonly ZOOM_NUMBER_PATTERN = /\/(\d{9,12})(?:$|[/?#])/;
    private static readonly URL_PATTERN = /https?:\/\/[^\s<>"'()[\]{}]+/gi;
    private static readonly TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"]+$/;
    private static readonly SCHEME_PATTERN = /^https?:\/\//i;

    readonly platform: MeetingPlatform;
    /** The link as given, with a scheme. */
    readonly url: string;
    readonly code: string;

    private constructor(platform: MeetingPlatform, url: string, code: string) {
        this.platform = platform;
        this.url = url;
        this.code = code;
    }

    /**
     * Read a link, with or without its scheme.
     *
     * @param text - what was typed or found
     * @returns the link, or undefined when it is not a Meet or Zoom meeting's
     */
    static parse(text: string): MeetingLink | undefined {
        let trimmed = text.trim();
        if (!MeetingLink.SCHEME_PATTERN.test(trimmed)) {
            trimmed = `https://${trimmed}`;
        }
        let url: URL;
        try {
            url = new URL(trimmed);
        } catch (err: unknown) {
            if (err instanceof TypeError) {
                return undefined;
            }
            throw err;
        }
        const host = url.hostname.toLowerCase();
        if (host === MeetingLink.MEET_HOST) {
            const code = MeetingLink.MEET_CODE_PATTERN.exec(url.pathname.toLowerCase())?.[1];
            return code === undefined ? undefined : new MeetingLink("meet", trimmed, code);
        }
        if (host === MeetingLink.ZOOM_HOST || MeetingLink.LIST_ZOOM_SUFFIXES.some((suffix: string) => host.endsWith(suffix))) {
            const code = MeetingLink.ZOOM_NUMBER_PATTERN.exec(url.pathname)?.[1];
            return code === undefined ? undefined : new MeetingLink("zoom", trimmed, code);
        }
        return undefined;
    }

    /**
     * Every Meet or Zoom meeting linked in a text, each meeting once.
     *
     * @param text - an invitation, notes or a location
     * @returns the links in the order they appear
     */
    static joinable(text: string): MeetingLink[] {
        const list_links: MeetingLink[] = [];
        for (const match of text.matchAll(MeetingLink.URL_PATTERN)) {
            const link = MeetingLink.parse(match[0].replace(MeetingLink.TRAILING_PUNCTUATION, ""));
            if (link !== undefined && !list_links.some((known: MeetingLink) => known.key === link.key)) {
                list_links.push(link);
            }
        }
        return list_links;
    }

    /**
     * @param event - a calendar event
     * @returns the first meeting its address, location or notes link to
     */
    static of_event(event: CalendarEvent): MeetingLink | undefined {
        for (const text of [event.url, event.location, event.notes]) {
            const first = MeetingLink.joinable(text)[0];
            if (first !== undefined) {
                return first;
            }
        }
        return undefined;
    }

    /**
     * @param raw - a kept link, `{ platform, url, code }`
     * @returns the link
     * @throws MeetingError when it is not one
     */
    static decode(raw: unknown): MeetingLink {
        if (!Wire.is_record(raw)) {
            throw new MeetingError("a meeting's link is not an object");
        }
        const platform = MeetingLink.LIST_PLATFORMS.find((candidate: MeetingPlatform) => candidate === raw["platform"]);
        const url = raw["url"];
        const code = raw["code"];
        if (platform === undefined || typeof url !== "string" || typeof code !== "string") {
            throw new MeetingError("a meeting's link lacks its service, address or code");
        }
        return new MeetingLink(platform, url, code);
    }

    /** The meeting's key, the same for every link to it: `meet-abc-defg-hij`, `zoom-81234567890`. */
    get key(): string {
        return `${this.platform}-${this.code}`;
    }

    /** The service's name. */
    get platform_title(): string {
        return MeetingLink.MAP_PLATFORM_TITLES[this.platform];
    }

    /** Where the secretary goes: Zoom's invitations open its web client, the passcode kept. */
    get join_url(): string {
        if (this.platform !== "zoom" || !MeetingLink.ZOOM_INVITE_PATTERN.test(new URL(this.url).pathname)) {
            return this.url;
        }
        const passcode = new URL(this.url).searchParams.get(MeetingLink.ZOOM_PASSCODE_NAME);
        const base = `${MeetingLink.ZOOM_WEB_CLIENT}${this.code}`;
        return passcode === null ? base : `${base}?${MeetingLink.ZOOM_PASSCODE_NAME}=${encodeURIComponent(passcode)}`;
    }

    /**
     * Where the secretary goes, with its name in the address where Zoom's web
     * client takes one to fill its name field.
     *
     * @param name - the name the secretary joins under
     * @returns the address
     */
    join_url_named(name: string): string {
        const url = new URL(this.join_url);
        if (this.platform !== "zoom" || !url.pathname.includes(MeetingLink.ZOOM_WEB_CLIENT_PATH) || name.trim() === "") {
            return this.join_url;
        }
        url.searchParams.set(MeetingLink.ZOOM_NAME_NAME, name.trim());
        return url.href;
    }

    /**
     * @returns the link as kept
     */
    encode(): JsonObject {
        return {
            platform: this.platform,
            url: this.url,
            code: this.code,
        };
    }
}
