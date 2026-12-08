import type { JsonObject, ToolPreview, ToolResult } from "@rollrook-ai/sdk";
import type { MeetingSummary } from "../processing/meeting-summary.js";
import { MeetingTranscript } from "../processing/meeting-transcript.js";
import type { SpeakerTurn } from "../processing/meeting-transcript.js";
import type { MeetingRecording } from "./live-speech.js";
import { MeetingError } from "./meeting-error.js";
import { MeetingIndex } from "./meeting-index.js";
import { MeetingJson } from "./meeting-json.js";
import { MeetingLink } from "./meeting-link.js";
import type { MeetingRecord } from "./meeting-record.js";
import { MeetingRecords } from "./meeting-record.js";
import type { MeetingSettings, SecretaryService } from "./secretary.js";
import { Secretary } from "./secretary.js";

/** What is written of a meeting besides its record: the transcript and the assistant's minutes once made, and the user's notes and pasted minutes. */
export interface MeetingContents {
    transcript: MeetingTranscript | undefined;
    summary: MeetingSummary | undefined;
    /** The user's notes, Markdown; empty when there are none. */
    notes: string;
    /** The minutes the user pasted, or undefined when none were. */
    pasted_minutes: string | undefined;
}

/** What the tools reach of the background view. */
export interface MeetingToolHost {
    readonly settings: MeetingSettings;
    readonly live: MeetingRecord | undefined;
    readonly recording: MeetingRecording;
    readonly list_meetings: readonly MeetingRecord[];
    /** The title of the speech model meetings are transcribed with, or undefined when none is ready. */
    transcription_model_title(): string | undefined;
    join(link: MeetingLink, options: { title: string | undefined; requester: "agent" }): Promise<MeetingRecord>;
    leave(): void;
    /** What is written of a meeting. */
    read_documents(meeting_id: string): Promise<MeetingContents>;
}

/**
 * The assistant's tools over the meeting secretary, as the app's
 * `meeting_*` tools gave them: `join` (confirmed by the user first),
 * `leave`, `status`, `list` and `get`.
 */
export class MeetingTools {
    static readonly LIST_TOOLS = ["join", "leave", "status", "list", "get"] as const;
    static readonly LIST_CONFIRMED_TOOLS: readonly string[] = ["join"];
    static readonly DEFAULT_LIST_LIMIT = 20;
    static readonly LIST_LIMIT_MAX = 200;
    /** The most transcript characters `get` gives; the rest is cut and said to be. */
    static readonly TRANSCRIPT_CHARACTER_LIMIT = 60_000;
    static readonly CUT_NOTE = "\n[the rest of the transcript is cut]";

    private readonly host: MeetingToolHost;

    /**
     * @param host - the background view
     */
    constructor(host: MeetingToolHost) {
        this.host = host;
    }

    /**
     * @param name - a confirmed tool
     * @param input - its input
     * @returns what the user approves
     */
    preview(name: string, input: JsonObject): ToolPreview {
        if (name !== "join") {
            throw new MeetingError(`${name} needs no approval`);
        }
        const link = MeetingTools.link(input);
        this.refuse_while_live();
        const title = MeetingTools.title(input, link);
        return { summary: `Send ${Secretary.display_name(this.host.settings)} to ${title} (${link.platform_title})` };
    }

    /**
     * @param name - a tool
     * @param input - its input
     * @returns its result
     */
    async run(name: string, input: JsonObject): Promise<ToolResult> {
        switch (name) {
            case "join":
                return this.join(input);
            case "leave":
                return this.leave();
            case "status":
                return this.status();
            case "list":
                return this.list(input);
            case "get":
                return this.get(input);
            default:
                throw new MeetingError(`no tool ${name}`);
        }
    }

    /**
     * A meeting as the tools give it.
     *
     * @param record - the meeting
     * @param now - the time a live meeting runs to
     * @returns its fields
     */
    static summary(record: MeetingRecord, now: Date): JsonObject {
        const map_fields: JsonObject = {
            id: record.id,
            index: record.index ?? null,
            title: record.title,
            service: MeetingRecords.where(record),
            state: MeetingRecords.state(record),
            phase: record.phase,
            started_at: MeetingJson.date(record.started_at),
            participants: [...record.list_participants],
        };
        if (record.origin === "manual") {
            map_fields["added_by_hand"] = true;
        }
        if (record.origin === "calendar") {
            map_fields["from_calendar"] = true;
        }
        if (record.minutes_pasted_at !== undefined) {
            map_fields["has_pasted_minutes"] = true;
        }
        if (record.notes_updated_at !== undefined) {
            map_fields["has_notes"] = true;
        }
        if (record.joined_at !== undefined) {
            map_fields["joined_at"] = MeetingJson.date(record.joined_at);
        }
        if (record.ended_at !== undefined) {
            map_fields["ended_at"] = MeetingJson.date(record.ended_at);
        }
        const duration = MeetingRecords.duration(record, now);
        if (duration !== undefined) {
            map_fields["minutes"] = Math.round(duration / 60 * 10) / 10;
        }
        if (record.outcome !== undefined && record.outcome !== "") {
            map_fields["outcome"] = record.outcome;
        }
        if (record.event_id !== undefined) {
            map_fields["event_id"] = record.event_id;
        }
        if (record.occurrence_start !== undefined) {
            map_fields["event_start"] = MeetingJson.date(record.occurrence_start);
        }
        if (record.link !== undefined) {
            map_fields["link"] = record.link.url;
        }
        if (record.transcript_state !== undefined) {
            map_fields["transcript_state"] = record.transcript_state;
        }
        if (record.summary_state !== undefined) {
            map_fields["summary_state"] = record.summary_state;
        }
        return map_fields;
    }

    /**
     * A meeting in full for `get`: its summary fields, its minutes (pasted
     * by the user, written by the assistant, or both, each saying which),
     * the user's notes, where its transcript stands, and the transcript
     * itself, one line per turn cut at the limit, only when asked for.
     *
     * @param record - the meeting
     * @param contents - what is written of it
     * @param is_transcript_asked - whether to give the transcript
     * @param now - the time durations run to
     * @returns its fields
     */
    static details(record: MeetingRecord, contents: MeetingContents, is_transcript_asked: boolean, now: Date): JsonObject {
        const map_fields = MeetingTools.summary(record, now);
        const list_minutes: JsonObject[] = [];
        if (contents.pasted_minutes !== undefined && contents.pasted_minutes.trim() !== "") {
            list_minutes.push({ source: "pasted", text: contents.pasted_minutes });
        }
        if (contents.summary !== undefined) {
            list_minutes.push({ source: "assistant", ...contents.summary.to_json() });
        }
        map_fields["meeting_minutes"] = list_minutes;
        map_fields["notes"] = contents.notes;
        const transcript = contents.transcript;
        map_fields["has_transcript"] = transcript !== undefined && transcript.list_turns.length > 0;
        if (transcript !== undefined && is_transcript_asked) {
            let text = transcript.list_turns
                .map((turn: SpeakerTurn) => `[${MeetingTranscript.clock(turn.start)}] ${turn.name}: ${turn.list_texts.join(" ")}`)
                .join("\n");
            if (text.length > MeetingTools.TRANSCRIPT_CHARACTER_LIMIT) {
                text = text.slice(0, MeetingTools.TRANSCRIPT_CHARACTER_LIMIT) + MeetingTools.CUT_NOTE;
            }
            map_fields["transcript"] = text;
        }
        return map_fields;
    }

    private static link(input: JsonObject): MeetingLink {
        const text = typeof input["link"] === "string" ? input["link"] : "";
        const link = MeetingLink.parse(text);
        if (link === undefined) {
            throw new MeetingError(`${text} is not a Google Meet or Zoom meeting link`);
        }
        return link;
    }

    private static title(input: JsonObject, link: MeetingLink): string {
        const title = typeof input["title"] === "string" ? input["title"].trim() : "";
        return title === "" ? MeetingRecords.default_title(link) : title;
    }

    private refuse_while_live(): void {
        const live = this.host.live;
        if (live !== undefined) {
            throw new MeetingError(`the secretary is already in ${live.title}; it attends one meeting at a time`);
        }
    }

    private async join(input: JsonObject): Promise<ToolResult> {
        const link = MeetingTools.link(input);
        this.refuse_while_live();
        const record = await this.host.join(link, { title: MeetingTools.title(input, link), requester: "agent" });
        return {
            summary: `Sent ${Secretary.display_name(this.host.settings)} to ${record.title}`,
            id: record.id,
            open: { state: { meeting_id: record.id } },
        };
    }

    private leave(): ToolResult {
        const live = this.host.live;
        if (live === undefined) {
            throw new MeetingError("the secretary is not in a meeting");
        }
        this.host.leave();
        const text = `${Secretary.display_name(this.host.settings)} is leaving ${live.title}.`;
        return { summary: text, result: text };
    }

    private status(): ToolResult {
        const settings = this.host.settings;
        const state = (service: SecretaryService): string => settings.map_accounts[service]?.state ?? "unknown";
        const live = this.host.live;
        let meeting: JsonObject | null = null;
        if (live !== undefined) {
            meeting = { ...MeetingTools.summary(live, new Date()), speaking: [...this.host.recording.list_speaking_names] };
        }
        return {
            secretary: Secretary.display_name(settings),
            google: state("google"),
            zoom: state("zoom"),
            joins: { ...settings.map_join_modes },
            transcription_model: this.host.transcription_model_title() ?? null,
            meeting,
        };
    }

    private list(input: JsonObject): ToolResult {
        const raw = input["limit"];
        const limit = typeof raw === "number" ? Math.min(MeetingTools.LIST_LIMIT_MAX, Math.max(1, Math.floor(raw))) : MeetingTools.DEFAULT_LIST_LIMIT;
        const now = new Date();
        return { meetings: this.host.list_meetings.slice(0, limit).map((record: MeetingRecord) => MeetingTools.summary(record, now)) };
    }

    private async get(input: JsonObject): Promise<ToolResult> {
        const id = typeof input["id"] === "string" ? input["id"] : "";
        const list_records = this.host.live === undefined ? this.host.list_meetings : [this.host.live, ...this.host.list_meetings];
        const record = MeetingIndex.find(list_records, id);
        if (record === undefined) {
            throw new MeetingError(`no meeting ${id}`);
        }
        const contents = await this.host.read_documents(record.id);
        return MeetingTools.details(record, contents, input["include_transcript"] === true, new Date());
    }
}
