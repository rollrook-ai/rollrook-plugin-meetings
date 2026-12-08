import { Wire, plugin } from "@rollrook-ai/sdk";
import type { JsonObject, PluginMessage } from "@rollrook-ai/sdk";
import type { MeetingRecording } from "./live-speech.js";
import { MeetingError } from "./meeting-error.js";
import { MeetingJson } from "./meeting-json.js";
import { MeetingLink } from "./meeting-link.js";
import type { MeetingRecord } from "./meeting-record.js";
import { MeetingRecords } from "./meeting-record.js";
import type { ScheduledJoin } from "./scheduled-join.js";
import { ScheduledJoins } from "./scheduled-join.js";
import type { JoinMode, MeetingRetention, MeetingSettings, SecretaryService } from "./secretary.js";
import { Secretary, SecretaryServices } from "./secretary.js";

/** Where a sign-in in the secretary's browser stands. */
export type SignInStage = "starting" | "signing_out" | "waiting" | "succeeded" | "failed";

/** A sign-in or account switch in progress, shown on the sign-in card. */
export interface SignInState {
    service: SecretaryService;
    stage: SignInStage;
    /** Why it failed. */
    message: string;
    /** The account being switched from; undefined for a first sign-in. */
    previous: { name: string; email: string } | undefined;
    /** Whether the page is still signed in as the account being switched from. */
    is_previous_still_signed_in: boolean;
}

/** A calendar event ahead that links a meeting the secretary can be invited to. */
export interface UpcomingEvent {
    event_id: string;
    title: string;
    starts_at: Date;
    ends_at: Date;
    link: MeetingLink;
    calendar: string;
}

/** A speech-to-text model ready on the Mac. */
export interface ReadyModel {
    id: string;
    title: string;
    is_default: boolean;
}

/** Everything the views show, as the background view last knew it. */
export interface MeetingsState {
    settings: MeetingSettings;
    /** Changes whenever the secretary's picture does; 0 without one. */
    picture_version: number;
    list_meetings: MeetingRecord[];
    live: MeetingRecord | undefined;
    list_scheduled: ScheduledJoin[];
    list_upcoming: UpcomingEvent[];
    sign_in: SignInState | undefined;
    list_signing_out: SecretaryService[];
    map_account_problems: Partial<Record<SecretaryService, string>>;
    is_reading_accounts: boolean;
    join_problem: string | undefined;
    list_models: ReadyModel[];
    /** Why models cannot run now, as RollRook says; undefined while they can. */
    paused_reason: string | undefined;
    /** Whether Chrome is in Applications, which the secretary's browser needs. */
    is_browser_installed: boolean;
}

/** What a view asks of the background view. */
export type MeetingCommand =
    | { type: "join"; link: string; title?: string; join_mode?: JoinMode; event_id?: string; occurrence_start?: string }
    | { type: "leave" }
    | { type: "show_meeting" }
    | { type: "invite"; event_id: string; starts_at?: string }
    | { type: "cancel_invite"; event_id: string; starts_at?: string }
    | { type: "delete"; meeting_id: string }
    | { type: "retry"; meeting_id: string }
    | { type: "rename"; name: string }
    | { type: "picture_changed" }
    | { type: "retention"; retention: MeetingRetention }
    | { type: "join_mode"; service: SecretaryService; join_mode: JoinMode }
    | { type: "model"; model_id: string | undefined }
    | { type: "sign_in"; service: SecretaryService; is_switch: boolean }
    | { type: "sign_out"; service: SecretaryService }
    | { type: "dismiss_sign_in" }
    | { type: "show_sign_in" }
    | { type: "open_name_page"; service: SecretaryService }
    | { type: "refresh_accounts" }
    | { type: "refresh_upcoming" }
    | { type: "create_meeting"; meeting_id: string; title: string; started_at: string; ended_at?: string; link?: string; list_attendees: string[]; minutes?: string }
    | { type: "notes"; meeting_id: string; text: string }
    | { type: "minutes"; meeting_id: string; text: string };

/** What the views and the background view say to one another through `plugin.broadcast`. */
export type SyncMessage =
    | { type: "hello" }
    | { type: "command"; command_id: string; command: MeetingCommand }
    | { type: "refused"; command_id: string; message: string }
    | { type: "done"; command_id: string }
    | { type: "state"; state: MeetingsState }
    | { type: "recording"; meeting_id: string; recording: MeetingRecording };

/**
 * The messages between the plugin's pages: the background view owns the
 * meetings and the secretary's browser; views send it commands and show
 * each state it broadcasts.
 */
export class MeetingsSync {
    static readonly LIST_STAGES: readonly SignInStage[] = ["starting", "signing_out", "waiting", "succeeded", "failed"];

    /**
     * @param message - a message to the plugin's other pages
     */
    static async send(message: SyncMessage): Promise<void> {
        await plugin.broadcast(MeetingsSync.encode(message));
    }

    /**
     * @param message - a message
     * @returns it as JSON
     */
    static encode(message: SyncMessage): JsonObject {
        switch (message.type) {
            case "state":
                return { type: "state", state: MeetingsSync.encode_state(message.state) };
            case "recording":
                return {
                    type: "recording",
                    meeting_id: message.meeting_id,
                    recording: {
                        map_track_seconds: message.recording.map_track_seconds,
                        list_speaking_tracks: message.recording.list_speaking_tracks,
                        list_speaking_names: message.recording.list_speaking_names,
                        list_participants: message.recording.list_participants,
                        map_track_levels: message.recording.map_track_levels,
                    },
                };
            case "command":
                return { type: "command", command_id: message.command_id, command: { ...message.command } as JsonObject };
            default:
                return { ...message };
        }
    }

    /**
     * Read a message from another page.
     *
     * @param received - the `message` event
     * @returns the message, or undefined when it is not one of ours or malformed
     */
    static receive(received: PluginMessage): SyncMessage | undefined {
        const raw = received.message;
        if (!Wire.is_record(raw)) {
            return undefined;
        }
        try {
            switch (raw["type"]) {
                case "hello":
                    return { type: "hello" };
                case "command":
                    return typeof raw["command_id"] === "string" && Wire.is_record(raw["command"]) && typeof raw["command"]["type"] === "string"
                        ? { type: "command", command_id: raw["command_id"], command: raw["command"] as unknown as MeetingCommand }
                        : undefined;
                case "refused":
                    return typeof raw["command_id"] === "string" && typeof raw["message"] === "string"
                        ? { type: "refused", command_id: raw["command_id"], message: raw["message"] }
                        : undefined;
                case "done":
                    return typeof raw["command_id"] === "string" ? { type: "done", command_id: raw["command_id"] } : undefined;
                case "state":
                    return { type: "state", state: MeetingsSync.decode_state(raw["state"]) };
                case "recording":
                    return typeof raw["meeting_id"] === "string"
                        ? { type: "recording", meeting_id: raw["meeting_id"], recording: MeetingsSync.decode_recording(raw["recording"]) }
                        : undefined;
                default:
                    return undefined;
            }
        } catch (err: unknown) {
            if (err instanceof MeetingError) {
                return undefined;
            }
            throw err;
        }
    }

    /**
     * @param state - the state
     * @returns it as JSON
     */
    static encode_state(state: MeetingsState): JsonObject {
        const map_problems: JsonObject = {};
        for (const service of SecretaryServices.LIST_SERVICES) {
            const problem = state.map_account_problems[service];
            if (problem !== undefined) {
                map_problems[service] = problem;
            }
        }
        return {
            settings: Secretary.encode(state.settings),
            picture_version: state.picture_version,
            list_meetings: state.list_meetings.map((record: MeetingRecord) => MeetingRecords.encode(record)),
            live: state.live === undefined ? null : MeetingRecords.encode(state.live),
            list_scheduled: state.list_scheduled.map((join: ScheduledJoin) => ScheduledJoins.encode(join)),
            list_upcoming: state.list_upcoming.map((event: UpcomingEvent) => ({
                event_id: event.event_id,
                title: event.title,
                starts_at: MeetingJson.date(event.starts_at),
                ends_at: MeetingJson.date(event.ends_at),
                link: event.link.encode(),
                calendar: event.calendar,
            })),
            sign_in: state.sign_in === undefined ? null : {
                service: state.sign_in.service,
                stage: state.sign_in.stage,
                message: state.sign_in.message,
                previous: state.sign_in.previous === undefined ? null : { ...state.sign_in.previous },
                is_previous_still_signed_in: state.sign_in.is_previous_still_signed_in,
            },
            list_signing_out: [...state.list_signing_out],
            map_account_problems: map_problems,
            is_reading_accounts: state.is_reading_accounts,
            join_problem: state.join_problem ?? null,
            list_models: state.list_models.map((model: ReadyModel) => ({ ...model })),
            paused_reason: state.paused_reason ?? null,
            is_browser_installed: state.is_browser_installed,
        };
    }

    /**
     * @param raw - a broadcast state
     * @returns the state
     * @throws MeetingError when it is not one
     */
    static decode_state(raw: unknown): MeetingsState {
        if (!Wire.is_record(raw)) {
            throw new MeetingError("a state is not an object");
        }
        const list_meetings = Array.isArray(raw["list_meetings"]) ? raw["list_meetings"].map((item: unknown) => MeetingRecords.decode(item)) : [];
        const sign_in = raw["sign_in"];
        const map_problems = raw["map_account_problems"];
        const map_account_problems: Partial<Record<SecretaryService, string>> = {};
        if (Wire.is_record(map_problems)) {
            for (const service of SecretaryServices.LIST_SERVICES) {
                const problem = map_problems[service];
                if (typeof problem === "string") {
                    map_account_problems[service] = problem;
                }
            }
        }
        return {
            settings: Secretary.decode(raw["settings"]),
            picture_version: typeof raw["picture_version"] === "number" ? raw["picture_version"] : 0,
            list_meetings,
            live: raw["live"] === null || raw["live"] === undefined ? undefined : MeetingRecords.decode(raw["live"]),
            list_scheduled: ScheduledJoins.decode_list(raw["list_scheduled"]),
            list_upcoming: MeetingsSync.decode_upcoming(raw["list_upcoming"]),
            sign_in: MeetingsSync.decode_sign_in(sign_in),
            list_signing_out: MeetingsSync.services(raw["list_signing_out"]),
            map_account_problems,
            is_reading_accounts: raw["is_reading_accounts"] === true,
            join_problem: MeetingJson.optional_text(raw["join_problem"]),
            list_models: Array.isArray(raw["list_models"])
                ? raw["list_models"].filter((item: unknown) => Wire.is_record(item) && typeof item["id"] === "string").map((item: Record<string, unknown>) => ({
                    id: MeetingJson.text(item["id"]),
                    title: MeetingJson.text(item["title"]),
                    is_default: item["is_default"] === true,
                }))
                : [],
            paused_reason: MeetingJson.optional_text(raw["paused_reason"]),
            is_browser_installed: raw["is_browser_installed"] !== false,
        };
    }

    /**
     * @param raw - a broadcast recording
     * @returns the recording, empty parts for what is missing
     */
    static decode_recording(raw: unknown): MeetingRecording {
        const record = Wire.is_record(raw) ? raw : {};
        return {
            map_track_seconds: MeetingsSync.numbers(record["map_track_seconds"]),
            list_speaking_tracks: MeetingsSync.strings(record["list_speaking_tracks"]),
            list_speaking_names: MeetingsSync.strings(record["list_speaking_names"]),
            list_participants: MeetingsSync.strings(record["list_participants"]),
            map_track_levels: MeetingsSync.numbers(record["map_track_levels"]),
        };
    }

    /**
     * @returns a recording with nothing heard yet
     */
    static empty_recording(): MeetingRecording {
        return {
            map_track_seconds: {},
            list_speaking_tracks: [],
            list_speaking_names: [],
            list_participants: [],
            map_track_levels: {},
        };
    }

    private static decode_sign_in(raw: unknown): SignInState | undefined {
        if (!Wire.is_record(raw)) {
            return undefined;
        }
        const service = SecretaryServices.LIST_SERVICES.find((candidate: SecretaryService) => candidate === raw["service"]);
        const stage = MeetingsSync.LIST_STAGES.find((candidate: SignInStage) => candidate === raw["stage"]);
        if (service === undefined || stage === undefined) {
            return undefined;
        }
        const previous = raw["previous"];
        return {
            service,
            stage,
            message: MeetingJson.text(raw["message"]),
            previous: Wire.is_record(previous) ? { name: MeetingJson.text(previous["name"]), email: MeetingJson.text(previous["email"]) } : undefined,
            is_previous_still_signed_in: raw["is_previous_still_signed_in"] === true,
        };
    }

    private static decode_upcoming(raw: unknown): UpcomingEvent[] {
        if (!Array.isArray(raw)) {
            return [];
        }
        const list_events: UpcomingEvent[] = [];
        for (const item of raw) {
            if (!Wire.is_record(item) || typeof item["event_id"] !== "string") {
                continue;
            }
            const starts_at = MeetingJson.read_date(item["starts_at"]);
            const ends_at = MeetingJson.read_date(item["ends_at"]);
            if (starts_at === undefined || ends_at === undefined) {
                continue;
            }
            list_events.push({
                event_id: item["event_id"],
                title: MeetingJson.text(item["title"]),
                starts_at,
                ends_at,
                link: MeetingLink.decode(item["link"]),
                calendar: MeetingJson.text(item["calendar"]),
            });
        }
        return list_events;
    }

    private static services(raw: unknown): SecretaryService[] {
        return Array.isArray(raw) ? SecretaryServices.LIST_SERVICES.filter((service: SecretaryService) => raw.includes(service)) : [];
    }

    private static strings(raw: unknown): string[] {
        return Array.isArray(raw) ? raw.filter((item: unknown): item is string => typeof item === "string") : [];
    }

    private static numbers(raw: unknown): Record<string, number> {
        const map_numbers: Record<string, number> = {};
        if (Wire.is_record(raw)) {
            for (const [key, value] of Object.entries(raw)) {
                if (typeof value === "number") {
                    map_numbers[key] = value;
                }
            }
        }
        return map_numbers;
    }
}
