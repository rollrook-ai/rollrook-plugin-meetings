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

/** A meeting the secretary attended or is attending, as its `meeting.json` holds it. */
export interface MeetingRecord {
    /** Its folder's name under `recordings/`. */
    id: string;
    link: MeetingLink;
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
}

/** Reading, writing and the rules of meeting records. */
export class MeetingRecords {
    static readonly FILE_NAME = "meeting.json";

    static readonly LIST_PHASES: readonly MeetingPhase[] = ["joining", "waiting", "in_call", "leaving", "ended", "failed", "verifying"];

    static readonly LIST_STEP_STATES: readonly MeetingStepState[] = ["waiting", "working", "done", "failed"];

    static readonly LIST_REQUESTERS: readonly MeetingRequester[] = ["user", "agent", "calendar"];

    static readonly LIST_REFUSALS: readonly JoinRefusal[] = ["guests_refused", "sign_in_required"];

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
    }): MeetingRecord {
        return {
            id: MeetingRecords.folder_name(options.link, options.started_at),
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
        };
    }

    /**
     * @param record - a meeting
     * @param now - the time a live meeting runs to
     * @returns how long the secretary was in it, in seconds, or undefined when it never got in
     */
    static duration(record: MeetingRecord, now: Date): number | undefined {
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
        return {
            id,
            link: MeetingLink.decode(raw["link"]),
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
        };
    }

    /**
     * @param record - a meeting
     * @returns its `meeting.json`, as the native app wrote it
     */
    static encode(record: MeetingRecord): JsonObject {
        const map_fields: JsonObject = {
            id: record.id,
            link: record.link.encode(),
            title: record.title,
            requester: record.requester,
            secretary_name: record.secretary_name,
            phase: record.phase,
            started_at: MeetingJson.date(record.started_at),
            participants: [...record.list_participants],
        };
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
