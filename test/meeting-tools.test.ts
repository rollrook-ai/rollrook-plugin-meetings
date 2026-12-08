import { describe, expect, test } from "vitest";
import { MeetingTranscript } from "../src/processing/meeting-transcript.js";
import type { TranscriptLine } from "../src/processing/meeting-transcript.js";
import type { MeetingRecording } from "../src/meeting/live-speech.js";
import { MeetingError } from "../src/meeting/meeting-error.js";
import type { MeetingLink } from "../src/meeting/meeting-link.js";
import type { MeetingRecord } from "../src/meeting/meeting-record.js";
import { MeetingRecords } from "../src/meeting/meeting-record.js";
import { MeetingTools } from "../src/meeting/meeting-tools.js";
import type { MeetingContents, MeetingToolHost } from "../src/meeting/meeting-tools.js";
import { MeetingsSync } from "../src/meeting/meetings-sync.js";
import type { MeetingsState } from "../src/meeting/meetings-sync.js";
import { MeetingLink as Links } from "../src/meeting/meeting-link.js";
import { Secretary } from "../src/meeting/secretary.js";

function meet_link(): MeetingLink {
    const link = Links.parse("https://meet.google.com/abc-defg-hij");
    if (link === undefined) {
        throw new Error("no link");
    }
    return link;
}

function past(title: string, started_at: Date): MeetingRecord {
    const link = meet_link();
    const record = MeetingRecords.start({ link, title, event_id: undefined, requester: "user", secretary_name: "Ada", started_at });
    record.phase = "ended";
    record.joined_at = new Date(started_at.getTime() + 20_000);
    record.ended_at = new Date(started_at.getTime() + 20_000 + 31 * 60_000);
    record.transcript_state = "done";
    return record;
}

function transcript(count: number, text: string): MeetingTranscript {
    const list_lines: TranscriptLine[] = [];
    for (let index = 0; index < count; index += 1) {
        const name = index % 2 === 0 ? "Mia" : "Leo";
        list_lines.push({
            speaker: name,
            name,
            start: index * 10,
            end: index * 10 + 8,
            start_epoch_ms: 0,
            end_epoch_ms: 0,
            text,
            language: "en",
            language_reason: undefined,
            track: name,
        });
    }
    return new MeetingTranscript("tracks", undefined, 0, {}, list_lines, {});
}

class FakeHost implements MeetingToolHost {
    settings = Secretary.initial();
    live: MeetingRecord | undefined = undefined;
    recording: MeetingRecording = MeetingsSync.empty_recording();
    list_meetings: MeetingRecord[] = [];
    list_joined: { link: MeetingLink; title: string | undefined }[] = [];
    has_left = false;
    documents: MeetingContents = { transcript: undefined, summary: undefined, notes: "", pasted_minutes: undefined };

    transcription_model_title(): string | undefined {
        return "Whisper Base";
    }

    async join(link: MeetingLink, options: { title: string | undefined; requester: "agent" }): Promise<MeetingRecord> {
        this.list_joined.push({ link, title: options.title });
        const record = MeetingRecords.start({
            link,
            title: options.title ?? MeetingRecords.default_title(link),
            event_id: undefined,
            requester: options.requester,
            secretary_name: "Ada",
            started_at: new Date(),
        });
        this.live = record;
        return record;
    }

    leave(): void {
        this.has_left = true;
    }

    async read_documents(): Promise<MeetingContents> {
        return this.documents;
    }
}

describe("the assistant's tools", () => {
    test("join is previewed for approval and refused while the secretary is in a meeting", async () => {
        const host = new FakeHost();
        host.settings.secretary_name = "Ada";
        const tools = new MeetingTools(host);
        expect(tools.preview("join", { link: "https://meet.google.com/abc-defg-hij", title: "Standup" }).summary).toBe("Send Ada to Standup (Google Meet)");
        expect(() => tools.preview("join", { link: "https://example.com/x" })).toThrow("https://example.com/x is not a Google Meet or Zoom meeting link");
        const result = await tools.run("join", { link: "https://us02web.zoom.us/j/81234567890" });
        expect(host.list_joined[0]?.title).toBe("Zoom 81234567890");
        expect(result["id"]).toBe(host.live?.id);
        await expect(tools.run("join", { link: "https://meet.google.com/abc-defg-hij" })).rejects.toThrow("the secretary is already in Zoom 81234567890; it attends one meeting at a time");
    });

    test("leave says who leaves what, and fails outside a meeting", async () => {
        const host = new FakeHost();
        const tools = new MeetingTools(host);
        await expect(tools.run("leave", {})).rejects.toThrow(MeetingError);
        host.live = past("Standup", new Date());
        const result = await tools.run("leave", {});
        expect(result["result"]).toBe("Secretary is leaving Standup.");
        expect(host.has_left).toBe(true);
    });

    test("status tells the accounts, the model and the meeting with who speaks", async () => {
        const host = new FakeHost();
        host.settings.map_accounts.google = { name: "", email: "", state: "signedIn", checked_at: new Date(0) };
        host.live = past("Standup", new Date());
        host.recording = { ...MeetingsSync.empty_recording(), list_speaking_names: ["Mia"] };
        const status = await new MeetingTools(host).run("status", {});
        expect(status).toMatchObject({ secretary: "Secretary", google: "signedIn", zoom: "unknown", joins: { google: "guest", zoom: "guest" }, transcription_model: "Whisper Base" });
        expect(status["meeting"]).toMatchObject({ title: "Standup", service: "Google Meet", speaking: ["Mia"] });
    });

    test("list gives the newest meetings first, within its limit", async () => {
        const host = new FakeHost();
        host.list_meetings = Array.from({ length: 30 }, (_, index) => past(`Meeting ${index}`, new Date(Date.UTC(2026, 10, 30 - index))));
        const tools = new MeetingTools(host);
        const listed = await tools.run("list", {});
        expect(Array.isArray(listed["meetings"]) && listed["meetings"].length).toBe(MeetingTools.DEFAULT_LIST_LIMIT);
        const two = await tools.run("list", { limit: 2 });
        expect(two["meetings"]).toMatchObject([{ title: "Meeting 0", minutes: 31, phase: "ended" }, { title: "Meeting 1" }]);
        const clamped = await tools.run("list", { limit: 0 });
        expect(Array.isArray(clamped["meetings"]) && clamped["meetings"].length).toBe(1);
    });

    test("get gives the transcript one turn a line, cut at the limit", async () => {
        const host = new FakeHost();
        const record = past("Review", new Date("2026-11-30T00:53:00Z"));
        host.list_meetings = [record];
        host.documents = { transcript: transcript(2, "Hello there."), summary: undefined, notes: "", pasted_minutes: undefined };
        const tools = new MeetingTools(host);
        const without = await tools.run("get", { id: record.id });
        expect(without["transcript"]).toBeUndefined();
        expect(without["has_transcript"]).toBe(true);
        const short = await tools.run("get", { id: record.id, include_transcript: true });
        expect(short["transcript"]).toBe("[00:00] Mia: Hello there.\n[00:10] Leo: Hello there.");
        host.documents = { transcript: transcript(400, "x".repeat(300)), summary: undefined, notes: "", pasted_minutes: undefined };
        const long = await tools.run("get", { id: record.id, include_transcript: true });
        const text = String(long["transcript"]);
        expect(text.length).toBe(MeetingTools.TRANSCRIPT_CHARACTER_LIMIT + MeetingTools.CUT_NOTE.length);
        expect(text.endsWith("\n[the rest of the transcript is cut]")).toBe(true);
        await expect(tools.run("get", { id: "missing" })).rejects.toThrow("no meeting missing");
    });
});

describe("meetings added by hand, notes and indices through the tools", () => {
    test("get finds a meeting by its index, in any case, with its notes and pasted minutes", async () => {
        const host = new FakeHost();
        const record = past("Review", new Date("2026-11-30T00:53:00Z"));
        record.index = "MTG-0042";
        const manual = MeetingRecords.manual({
            id: "manual-20261201-090000",
            index: "MTG-0043",
            title: "Budget call",
            started_at: new Date("2026-12-01T01:00:00Z"),
            ended_at: new Date("2026-12-01T01:45:00Z"),
            list_attendees: ["Mia Chen", " Leo Park ", "Mia Chen", ""],
        });
        host.list_meetings = [manual, record];
        host.documents = { transcript: undefined, summary: undefined, notes: "- ask about Q1", pasted_minutes: "# Budget\n- approved" };
        const tools = new MeetingTools(host);
        const got = await tools.run("get", { id: "mtg-43" });
        expect(got).toMatchObject({
            id: "manual-20261201-090000",
            index: "MTG-0043",
            title: "Budget call",
            service: "Added by hand",
            added_by_hand: true,
            participants: ["Mia Chen", "Leo Park"],
            minutes: 45,
            notes: "- ask about Q1",
            meeting_minutes: [{ source: "pasted", text: "# Budget\n- approved" }],
            has_transcript: false,
        });
        expect((await tools.run("get", { id: "MTG-0042" }))["id"]).toBe(record.id);
        await expect(tools.run("get", { id: "MTG-0099" })).rejects.toThrow("no meeting MTG-0099");
        const listed = await tools.run("list", {});
        expect(listed["meetings"]).toMatchObject([{ index: "MTG-0043" }, { index: "MTG-0042" }]);
    });
});

describe("the views' messages", () => {
    test("a state crosses to the views and back unchanged", () => {
        const record = past("Review", new Date("2026-11-30T00:53:00Z"));
        record.index = "MTG-0007";
        record.notes_updated_at = new Date("2026-11-30T02:00:00Z");
        record.minutes_pasted_at = new Date("2026-11-30T03:00:00Z");
        const manual = MeetingRecords.manual({
            id: "manual-20261201-090000",
            index: "MTG-0008",
            title: "Budget call",
            started_at: new Date("2026-12-01T01:00:00Z"),
            ended_at: undefined,
            list_attendees: ["Mia Chen"],
        });
        const settings = Secretary.initial();
        settings.secretary_name = "Ada";
        const state: MeetingsState = {
            settings,
            picture_version: 7,
            list_meetings: [manual, record],
            live: undefined,
            list_scheduled: [],
            list_upcoming: [{ event_id: "e1", title: "Launch", starts_at: new Date("2026-12-06T07:00:00Z"), ends_at: new Date("2026-12-06T08:00:00Z"), link: meet_link(), calendar: "Work" }],
            sign_in: { service: "google", stage: "waiting", message: "", previous: undefined, is_previous_still_signed_in: false },
            list_signing_out: ["zoom"],
            map_account_problems: { google: "Google kept the secretary's browser signed in; try again" },
            is_reading_accounts: false,
            join_problem: undefined,
            list_models: [{ id: "whisper-base", title: "Whisper Base", is_default: true }],
            paused_reason: undefined,
            is_browser_installed: true,
        };
        const message = MeetingsSync.receive({ from_view_id: "worker", from_instance_id: "1", message: JSON.parse(JSON.stringify(MeetingsSync.encode({ type: "state", state }))) });
        expect(message?.type).toBe("state");
        if (message?.type !== "state") {
            return;
        }
        expect(MeetingsSync.encode_state(message.state)).toEqual(MeetingsSync.encode_state(state));
        expect(message.state.list_upcoming[0]?.link.key).toBe("meet-abc-defg-hij");
        expect(message.state.list_meetings[0]).toMatchObject({ origin: "manual", link: undefined, index: "MTG-0008" });
        expect(message.state.list_meetings[1]?.minutes_pasted_at?.toISOString()).toBe("2026-11-30T03:00:00.000Z");
    });

    test("messages that are not ours are ignored", () => {
        expect(MeetingsSync.receive({ from_view_id: "x", from_instance_id: "1", message: "hello" })).toBeUndefined();
        expect(MeetingsSync.receive({ from_view_id: "x", from_instance_id: "1", message: { type: "other" } })).toBeUndefined();
        expect(MeetingsSync.receive({ from_view_id: "x", from_instance_id: "1", message: { type: "command", command_id: 3 } })).toBeUndefined();
    });
});
