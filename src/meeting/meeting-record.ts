import { Wire } from "@rollrook-ai/sdk";
import type { JsonObject } from "@rollrook-ai/sdk";
import { MeetingError } from "./meeting-error.js";
import { MeetingJson } from "./meeting-json.js";
import { MeetingLink } from "./meeting-link.js";
import type { JoinMode } from "./secretary.js";
import { Secretary } from "./secretary.js";

/** Where the secretary is with a meeting. */
export type MeetingPhase = "joining" | "waiting" | "in_call" | "leaving" | "ended" | "failed" | "verifying";

/** Where a meeting's transcript or minutes stand. */
export type MeetingStepState = "waiting" | "working" | "done" | "failed";

/** Why a meeting would not have the secretary as a guest: Meet lets in signed-in accounts only, or Zoom signed-in users only. */
export type JoinRefusal = "guests_refused" | "sign_in_required";

/** Who sent the secretary: the user, a code agent through the assistant, or a calendar invitation. */
export type MeetingRequester = "user" | "agent" | "calendar";

/** How the meeting came to be kept: the secretary attended it, or the user added it by hand to hold minutes and notes. */
export type MeetingOrigin = "secretary" | "manual";

/** A meeting the secretary attended or is attending, as its `meeting.json` holds it. */
export interface MeetingRecord {
    /** Its folder's name under `recordings/`. */
    id: string;
    /** Its short id the user reads and writes, `MTG-0042`; undefined until one is given. */
    index: string | undefined;
    origin: MeetingOrigin;
    /** Its Meet or Zoom link; undefined for a meeting added by hand. */
    link: MeetingLink | undefined;
    title: string;
    event_id: string | undefined;
    requester: MeetingRequester;
    /** The name the meeting showed it under. */
    secretary_name: string;
    /** Whether it joined as a guest or with the service's account; undefined for meetings from before it could join as a guest. */
    join_mode: JoinMode | undefined;
    phase: MeetingPhase;
    started_at: Date;
    joined_at: Date | undefined;
    ended_at: Date | undefined;
    /** How it ended or why it did not join. */
    outcome: string | undefined;
    /** Why the meeting would not have it as a guest, when that is why it did not join. */
    refusal: JoinRefusal | undefined;
    transcript_state: MeetingStepState | undefined;
    summary_state: MeetingStepState | undefined;
    /** Why the last transcript or minutes step failed. */
    step_problem: string | undefined;
    list_participants: string[];
    /** When the user last changed the meeting's notes, `notes.md`; undefined while it has none. */
    notes_updated_at: Date | undefined;
    /** When the user last pasted the meeting's minutes, `minutes.md`; undefined while it has none pasted. */
    minutes_pasted_at: Date | undefined;
}

/** Reading, writing and the rules of meeting records. */
export class MeetingRecords {
    static readonly FILE_NAME = "meeting.json";

    static readonly LIST_PHASES: readonly MeetingPhase[] = ["joining", "waiting", "in_call", "leaving", "ended", "failed", "verifying"];

    static readonly LIST_STEP_STATES: readonly MeetingStepState[] = ["waiting", "working", "done", "failed"];

    static readonly LIST_REQUESTERS: readonly MeetingRequester[] = ["user", "agent", "calendar"];

    static readonly LIST_REFUSALS: readonly JoinRefusal[] = ["guests_refused", "sign_in_required"];

    static readonly LIST_ORIGINS: readonly MeetingOrigin[] = ["secretary", "manual"];

    /** The first part of a meeting's folder name when it was added by hand. */
    static readonly MANUAL_PREFIX = "manual";

    /** How a meeting added by hand reads where a service would. */
    static readonly MANUAL_TITLE = "Added by hand";

    static readonly MAP_PHASE_TITLES: Readonly<Record<MeetingPhase, string>> = {
        joining: "Joining",
        waiting: "Waiting to be let in",
        in_call: "In the meeting",
        leaving: "Leaving",
        ended: "Ended",
        failed: "Did not join",
        verifying: "Needs you to finish a check",
    };

    /**
     * @param phase - a phase
     * @returns whether the secretary is still with the meeting
     */
    static is_live(phase: MeetingPhase): boolean {
        return phase === "joining" || phase === "waiting" || phase === "verifying" || phase === "in_call" || phase === "leaving";
    }

    /**
     * A new meeting's folder name: its key and when it started, in the
     * Mac's time zone.
     *
     * @param link - the meeting's link
     * @param date - when the secretary set off
     * @returns `meet-abc-defg-hij-20261205-194640`
     */
    static folder_name(link: MeetingLink, date: Date): string {
        const pad = (value: number): string => String(value).padStart(2, "0");
        const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
        const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
        return `${link.key}-${day}-${time}`;
    }

    /**
     * A meeting added by hand's folder name: when it started, numbered from
     * 2 when another meeting has it already.
     *
     * @param date - when it started
     * @param set_taken - the ids of the meetings kept
     * @returns `manual-20261205-194640`
     */
    static manual_id(date: Date, set_taken: ReadonlySet<string>): string {
        const pad = (value: number): string => String(value).padStart(2, "0");
        const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
        const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
        const base = `${MeetingRecords.MANUAL_PREFIX}-${day}-${time}`;
        let candidate = base;
        let number = 1;
        while (set_taken.has(candidate)) {
            number += 1;
            candidate = `${base}-${number}`;
        }
        return candidate;
    }

    /**
     * @param options - its id, index, title, when it started and ended, and who attended
     * @returns a meeting the user added by hand, which the secretary did not attend
     */
    static manual(options: {
        id: string;
        index: string | undefined;
        title: string;
        started_at: Date;
        ended_at: Date | undefined;
        list_attendees: readonly string[];
    }): MeetingRecord {
        const list_participants: string[] = [];
        for (const name of options.list_attendees) {
            const trimmed = name.trim();
            if (trimmed !== "" && !list_participants.includes(trimmed)) {
                list_participants.push(trimmed);
            }
        }
        return {
            id: options.id,
            index: options.index,
            origin: "manual",
            link: undefined,
            title: options.title.trim(),
            event_id: undefined,
            requester: "user",
            secretary_name: "",
            join_mode: undefined,
            phase: "ended",
            started_at: options.started_at,
            joined_at: undefined,
            ended_at: options.ended_at,
            outcome: undefined,
            refusal: undefined,
            transcript_state: undefined,
            summary_state: undefined,
            step_problem: undefined,
            list_participants,
            notes_updated_at: undefined,
            minutes_pasted_at: undefined,
        };
    }

    /**
     * @param record - a meeting
     * @returns its service's name, or that it was added by hand
     */
    static where(record: MeetingRecord): string {
        return record.link?.platform_title ?? MeetingRecords.MANUAL_TITLE;
    }

    /**
     * @param record - a meeting
     * @returns when it last changed: its end, its notes or its pasted minutes, whichever is latest
     */
    static updated_at(record: MeetingRecord): Date {
        const list_times = [record.started_at, record.joined_at, record.ended_at, record.notes_updated_at, record.minutes_pasted_at]
            .filter((date: Date | undefined): date is Date => date !== undefined)
            .map((date: Date) => date.getTime());
        return new Date(Math.max(...list_times));
    }

    /**
     * @param link - a meeting's link
     * @returns the title of a meeting with no other: its service and code
     */
    static default_title(link: MeetingLink): string {
        return `${link.platform_title} ${link.code}`;
    }

    /**
     * @param options - the meeting's link, title, event, who sent it, the name shown, how it joins and when
     * @returns a meeting just set off to
     */
    static start(options: {
        link: MeetingLink;
        title: string;
        event_id: string | undefined;
        requester: MeetingRequester;
        secretary_name: string;
        join_mode?: JoinMode;
        started_at: Date;
        index?: string;
    }): MeetingRecord {
        return {
            id: MeetingRecords.folder_name(options.link, options.started_at),
            index: options.index,
            origin: "secretary",
            link: options.link,
            title: options.title,
            event_id: options.event_id,
            requester: options.requester,
            secretary_name: options.secretary_name,
            join_mode: options.join_mode,
            phase: "joining",
            started_at: options.started_at,
            joined_at: undefined,
            ended_at: undefined,
            outcome: undefined,
            refusal: undefined,
            transcript_state: undefined,
            summary_state: undefined,
            step_problem: undefined,
            list_participants: [],
            notes_updated_at: undefined,
            minutes_pasted_at: undefined,
        };
    }

    /**
     * @param record - a meeting
     * @param now - the time a live meeting runs to
     * @returns how long the secretary was in it, or a meeting added by hand lasted, in seconds; undefined when the secretary never got in or the user gave no end
     */
    static duration(record: MeetingRecord, now: Date): number | undefined {
        if (record.origin === "manual") {
            return record.ended_at === undefined ? undefined : (record.ended_at.getTime() - record.started_at.getTime()) / 1000;
        }
        if (record.joined_at === undefined) {
            return undefined;
        }
        return ((record.ended_at ?? now).getTime() - record.joined_at.getTime()) / 1000;
    }

    /**
     * Note someone seen in the meeting, once, never the secretary itself.
     *
     * @param record - the meeting, changed in place
     * @param name - the name the meeting showed
     */
    static note_participant(record: MeetingRecord, name: string): void {
        const trimmed = name.trim();
        if (
            trimmed === ""
            || trimmed.toLowerCase() === record.secretary_name.toLowerCase()
            || record.list_participants.includes(trimmed)
        ) {
            return;
        }
        record.list_participants.push(trimmed);
    }

    /**
     * @param raw - a parsed `meeting.json`
     * @returns the meeting
     * @throws MeetingError when it is not one
     */
    static decode(raw: unknown): MeetingRecord {
        if (!Wire.is_record(raw)) {
            throw new MeetingError("a meeting is not an object");
        }
        const id = raw["id"];
        const started_at = MeetingJson.read_date(raw["started_at"]);
        if (typeof id !== "string" || id === "" || started_at === undefined) {
            throw new MeetingError("a meeting lacks its id or start");
        }
        const phase = MeetingRecords.LIST_PHASES.find((candidate: MeetingPhase) => candidate === raw["phase"]);
        const requester = MeetingRecords.LIST_REQUESTERS.find((candidate: MeetingRequester) => candidate === raw["requester"]);
        const list_raw = raw["participants"];
        const origin = MeetingRecords.LIST_ORIGINS.find((candidate: MeetingOrigin) => candidate === raw["origin"]) ?? "secretary";
        const index = raw["index"];
        return {
            id,
            index: typeof index === "string" && index !== "" ? index : undefined,
            origin,
            link: origin === "manual" && raw["link"] === undefined ? undefined : MeetingLink.decode(raw["link"]),
            title: MeetingJson.text(raw["title"], id),
            event_id: MeetingJson.optional_text(raw["event_id"]),
            requester: requester ?? "user",
            secretary_name: MeetingJson.text(raw["secretary_name"]),
            join_mode: Secretary.LIST_JOIN_MODES.find((candidate: JoinMode) => candidate === raw["join_mode"]),
            phase: phase ?? "ended",
            started_at,
            joined_at: MeetingJson.read_date(raw["joined_at"]),
            ended_at: MeetingJson.read_date(raw["ended_at"]),
            outcome: typeof raw["outcome"] === "string" ? raw["outcome"] : undefined,
            refusal: MeetingRecords.LIST_REFUSALS.find((candidate: JoinRefusal) => candidate === raw["refusal"]),
            transcript_state: MeetingRecords.step_state(raw["transcript_state"]),
            summary_state: MeetingRecords.step_state(raw["summary_state"]),
            step_problem: typeof raw["step_problem"] === "string" ? raw["step_problem"] : undefined,
            list_participants: Array.isArray(list_raw) ? list_raw.filter((name: unknown): name is string => typeof name === "string") : [],
            notes_updated_at: MeetingJson.read_date(raw["notes_updated_at"]),
            minutes_pasted_at: MeetingJson.read_date(raw["minutes_pasted_at"]),
        };
    }

    /**
     * @param record - a meeting
     * @returns its `meeting.json`, as the native app wrote it
     */
    static encode(record: MeetingRecord): JsonObject {
        const map_fields: JsonObject = {
            id: record.id,
            title: record.title,
            requester: record.requester,
            secretary_name: record.secretary_name,
            phase: record.phase,
            started_at: MeetingJson.date(record.started_at),
            participants: [...record.list_participants],
        };
        if (record.link !== undefined) {
            map_fields["link"] = record.link.encode();
        }
        if (record.index !== undefined) {
            map_fields["index"] = record.index;
        }
        if (record.origin !== "secretary") {
            map_fields["origin"] = record.origin;
        }
        if (record.notes_updated_at !== undefined) {
            map_fields["notes_updated_at"] = MeetingJson.date(record.notes_updated_at);
        }
        if (record.minutes_pasted_at !== undefined) {
            map_fields["minutes_pasted_at"] = MeetingJson.date(record.minutes_pasted_at);
        }
        if (record.event_id !== undefined) {
            map_fields["event_id"] = record.event_id;
        }
        if (record.join_mode !== undefined) {
            map_fields["join_mode"] = record.join_mode;
        }
        if (record.joined_at !== undefined) {
            map_fields["joined_at"] = MeetingJson.date(record.joined_at);
        }
        if (record.ended_at !== undefined) {
            map_fields["ended_at"] = MeetingJson.date(record.ended_at);
        }
        if (record.outcome !== undefined) {
            map_fields["outcome"] = record.outcome;
        }
        if (record.refusal !== undefined) {
            map_fields["refusal"] = record.refusal;
        }
        if (record.transcript_state !== undefined) {
            map_fields["transcript_state"] = record.transcript_state;
        }
        if (record.summary_state !== undefined) {
            map_fields["summary_state"] = record.summary_state;
        }
        if (record.step_problem !== undefined) {
            map_fields["step_problem"] = record.step_problem;
        }
        return map_fields;
    }

    private static step_state(raw: unknown): MeetingStepState | undefined {
        return MeetingRecords.LIST_STEP_STATES.find((candidate: MeetingStepState) => candidate === raw);
    }
}
