import { Wire } from "@rollrook-ai/sdk";
import type { CalendarEvent, JsonObject } from "@rollrook-ai/sdk";
import { MeetingError } from "./meeting-error.js";

/** A meeting service the secretary joins. */
export type JoinablePlatform = "meet" | "zoom";

/** A meeting service the plugin recognises in a calendar event: those the secretary joins, and those it only lists. */
export type MeetingPlatform = JoinablePlatform | "teams" | "webex";

/**
 * A meeting's link: the service, the link as given and the meeting's code
 * (Meet's `abc-defg-hij`, Zoom's number, Teams' meeting id, Webex's
 * meeting key). The secretary joins Meet and Zoom; Teams and Webex
 * meetings are only kept from the calendar. Kept in `meeting.json` and
 * `scheduled.json` as `{ platform, url, code }`.
 */
export class MeetingLink {
    static readonly LIST_PLATFORMS: readonly MeetingPlatform[] = ["meet", "zoom", "teams", "webex"];

    static readonly LIST_JOINABLE_PLATFORMS: readonly JoinablePlatform[] = ["meet", "zoom"];

    static readonly MAP_PLATFORM_TITLES: Readonly<Record<MeetingPlatform, string>> = {
        meet: "Google Meet",
        zoom: "Zoom",
        teams: "Microsoft Teams",
        webex: "Webex",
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
    private static readonly LIST_TEAMS_HOSTS = ["teams.microsoft.com", "teams.live.com"];
    private static readonly TEAMS_JOIN_PATTERN = /^\/l\/meetup-join\/([^/]+)/;
    private static readonly TEAMS_THREAD_PATTERN = /meeting_([A-Za-z0-9_-]+)@/;
    private static readonly TEAMS_MEET_PATTERN = /^\/meet\/(\d{6,})/;
    private static readonly WEBEX_SUFFIX = ".webex.com";
    private static readonly WEBEX_MEETING_NAME = "MTID";
    private static readonly WEBEX_ROOM_PATTERN = /^\/(?:meet|join)\/([A-Za-z0-9._-]+)/;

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
     * Read a link the secretary can join, with or without its scheme.
     *
     * @param text - what was typed or found
     * @returns the link, or undefined when it is not a Meet or Zoom meeting's
     */
    static parse(text: string): MeetingLink | undefined {
        const link = MeetingLink.recognise(text);
        return link?.is_joinable === true ? link : undefined;
    }

    /**
     * Read a link to a meeting on any service the plugin knows, with or without its scheme.
     *
     * @param text - what was typed or found
     * @returns the link, or undefined when it is no Meet, Zoom, Teams or Webex meeting's
     */
    static recognise(text: string): MeetingLink | undefined {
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
        if (MeetingLink.LIST_TEAMS_HOSTS.includes(host)) {
            const code = MeetingLink.teams_code(url);
            return code === undefined ? undefined : new MeetingLink("teams", trimmed, code);
        }
        if (host.endsWith(MeetingLink.WEBEX_SUFFIX)) {
            const code = MeetingLink.webex_code(url, host);
            return code === undefined ? undefined : new MeetingLink("webex", trimmed, code);
        }
        return undefined;
    }

    private static teams_code(url: URL): string | undefined {
        const thread = MeetingLink.TEAMS_JOIN_PATTERN.exec(url.pathname)?.[1];
        if (thread !== undefined) {
            let decoded = thread;
            try {
                decoded = decodeURIComponent(thread);
            } catch (err: unknown) {
                if (!(err instanceof URIError)) {
                    throw err;
                }
            }
            return MeetingLink.TEAMS_THREAD_PATTERN.exec(decoded)?.[1] ?? decoded;
        }
        return MeetingLink.TEAMS_MEET_PATTERN.exec(url.pathname)?.[1];
    }

    private static webex_code(url: URL, host: string): string | undefined {
        const meeting = url.searchParams.get(MeetingLink.WEBEX_MEETING_NAME);
        if (meeting !== null && meeting !== "") {
            return meeting;
        }
        const room = MeetingLink.WEBEX_ROOM_PATTERN.exec(url.pathname)?.[1];
        return room === undefined ? undefined : `${host.slice(0, -MeetingLink.WEBEX_SUFFIX.length)}/${room}`;
    }

    /**
     * Every Meet or Zoom meeting linked in a text, each meeting once.
     *
     * @param text - an invitation, notes or a location
     * @returns the links in the order they appear
     */
    static joinable(text: string): MeetingLink[] {
        return MeetingLink.all_in(text).filter((link: MeetingLink) => link.is_joinable);
    }

    /**
     * Every meeting on a service the plugin knows linked in a text, each meeting once.
     *
     * @param text - an invitation, notes or a location
     * @returns the links in the order they appear
     */
    static all_in(text: string): MeetingLink[] {
        const list_links: MeetingLink[] = [];
        for (const match of text.matchAll(MeetingLink.URL_PATTERN)) {
            const link = MeetingLink.recognise(match[0].replace(MeetingLink.TRAILING_PUNCTUATION, ""));
            if (link !== undefined && !list_links.some((known: MeetingLink) => known.key === link.key)) {
                list_links.push(link);
            }
        }
        return list_links;
    }

    /**
     * @param event - a calendar event
     * @returns the first Meet or Zoom meeting its address, location or notes link to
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
     * @param event - a calendar event
     * @returns the meeting it is held in: a Meet or Zoom meeting it links to, else the first meeting on any service it links to
     */
    static listed_of_event(event: CalendarEvent): MeetingLink | undefined {
        const joinable = MeetingLink.of_event(event);
        if (joinable !== undefined) {
            return joinable;
        }
        for (const text of [event.url, event.location, event.notes]) {
            const first = MeetingLink.all_in(text)[0];
            if (first !== undefined) {
                return first;
            }
        }
        return undefined;
    }

    /**
     * @param platform - a meeting service
     * @returns whether the secretary joins its meetings
     */
    static is_joinable_platform(platform: MeetingPlatform): platform is JoinablePlatform {
        return MeetingLink.LIST_JOINABLE_PLATFORMS.some((joinable: JoinablePlatform) => joinable === platform);
    }

    /** Whether the secretary can join this meeting. */
    get is_joinable(): boolean {
        return MeetingLink.is_joinable_platform(this.platform);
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
