import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { CalendarEvent } from "@rollrook-ai/sdk";
import { MockHost } from "@rollrook-ai/sdk/mock";
import manifest from "../rollrook-plugin.json";
import { DemoData } from "../src/demo-data.js";
import { CalendarMeetings } from "../src/meeting/calendar-meetings.js";
import type { CalendarOccurrence } from "../src/meeting/calendar-meetings.js";
import { MeetingLink } from "../src/meeting/meeting-link.js";
import { MeetingMentions } from "../src/meeting/meeting-mentions.js";
import type { MeetingRecord } from "../src/meeting/meeting-record.js";
import { MeetingRecords } from "../src/meeting/meeting-record.js";
import { MeetingStore } from "../src/meeting/meeting-store.js";
import { MeetingTools } from "../src/meeting/meeting-tools.js";
import { MeetingsWorker } from "../src/meeting/meetings-worker.js";
import { MeetingFormat } from "../src/ui/meeting-format.js";

/** The user's day the fixtures mirror: Tuesday, December 8, 2026, at noon in Singapore. */
const NOW = new Date("2026-12-08T12:00:00+08:00");
const REVIEW_START = new Date("2026-12-08T08:30:00+08:00");
const SYNC_START = new Date("2026-12-08T10:30:00+08:00");
const WINDOW_START = new Date(NOW.getTime() - CalendarMeetings.BACKFILL_DAYS * CalendarMeetings.DAY_MS);

function link(text: string): MeetingLink {
    const found = MeetingLink.recognise(text);
    if (found === undefined) {
        throw new Error(`${text} is not a meeting link`);
    }
    return found;
}

function occurrences(now: Date = NOW): CalendarOccurrence[] {
    return CalendarMeetings.occurrences(DemoData.calendar_events(now));
}

function occurrence(event_id: string, starts_at: Date): CalendarOccurrence {
    const found = occurrences().find((candidate: CalendarOccurrence) => candidate.event_id === event_id && candidate.starts_at.getTime() === starts_at.getTime());
    if (found === undefined) {
        throw new Error(`no occurrence of ${event_id} at ${starts_at.toISOString()}`);
    }
    return found;
}

function kept_from(found: CalendarOccurrence, index: string): MeetingRecord {
    return MeetingRecords.from_calendar({
        index,
        event_id: found.event_id,
        title: found.title,
        link: found.link,
        starts_at: found.starts_at,
        ends_at: found.ends_at,
        list_attendees: found.list_attendees,
    });
}

function plan(list_records: MeetingRecord[], options: { list_occurrences?: CalendarOccurrence[]; set_dismissed?: Set<string>; may_remove?: boolean; now?: Date } = {}) {
    return CalendarMeetings.plan({
        list_records,
        list_occurrences: options.list_occurrences ?? occurrences(),
        set_dismissed: options.set_dismissed ?? new Set(),
        window_start: WINDOW_START,
        now: options.now ?? NOW,
        may_remove: options.may_remove ?? true,
    });
}

describe("meeting links on every service the calendar holds", () => {
    test("Teams and Webex links are recognised and listed, but the secretary joins only Meet and Zoom", () => {
        const teams = link(DemoData.TEAMS_EVENT_LINK);
        expect([teams.platform, teams.code, teams.platform_title, teams.is_joinable]).toEqual(["teams", "NzQ4ZGM2YTct", "Microsoft Teams", false]);
        expect(link("https://teams.live.com/meet/9381234567890?p=abc").code).toBe("9381234567890");
        expect(link("https://acme.webex.com/acme/j.php?MTID=m0f1e2d3c4b5a").key).toBe("webex-m0f1e2d3c4b5a");
        expect(link("https://acme.webex.com/meet/lena.ortiz").key).toBe("webex-acme/lena.ortiz");
        expect(MeetingLink.parse(DemoData.TEAMS_EVENT_LINK)).toBeUndefined();
        expect(MeetingLink.recognise("https://teams.microsoft.com/l/chat/0/0")).toBeUndefined();
        expect(link(DemoData.REVIEW_EVENT_LINK).is_joinable).toBe(true);
    });
});

describe("calendar occurrences", () => {
    test("each occurrence of the recurring Exchange Zoom review is its own, beside the Google Meet sync and the Teams call", () => {
        const list_found = occurrences();
        expect(list_found.map((found: CalendarOccurrence) => [found.title, found.link.platform, found.starts_at.toISOString()])).toEqual([
            ["Mars Kernel Opt Review", "zoom", "2026-12-06T00:30:00.000Z"],
            ["Mars Kernel Opt Review", "zoom", "2026-12-07T00:30:00.000Z"],
            ["Vendor check-in", "teams", "2026-12-07T08:00:00.000Z"],
            ["Mars Kernel Opt Review", "zoom", "2026-12-08T00:30:00.000Z"],
            ["Simulator Sync", "meet", "2026-12-08T02:30:00.000Z"],
        ]);
        const review = occurrence(DemoData.REVIEW_EVENT_ID, REVIEW_START);
        expect(review.list_attendees).toEqual(["Wei Zhang", "Lena Ortiz", "kernel-team@example.com"]);
        expect(new Set(list_found.map((found: CalendarOccurrence) => CalendarMeetings.key(found.event_id, found.starts_at))).size).toBe(list_found.length);
    });

    test("all-day events, events without a meeting link, cancelled ones and repeats are left out", () => {
        const base = DemoData.calendar_events(NOW)[0];
        if (base === undefined) {
            throw new Error("no fixture");
        }
        const list_events: CalendarEvent[] = [
            base,
            { ...base },
            { ...base, id: "all-day", is_all_day: true },
            { ...base, id: "no-link", notes: "In room 4", location: "Room 4" },
            { ...base, id: "cancelled", title: "Canceled: Mars Kernel Opt Review" },
        ];
        expect(CalendarMeetings.occurrences(list_events).map((found: CalendarOccurrence) => found.event_id)).toEqual([DemoData.REVIEW_EVENT_ID]);
    });
});

describe("keeping the calendar's meetings", () => {
    test("both of today's meetings are kept once they start, as not attended, with the review's earlier days backfilled", () => {
        const before = plan([], { now: new Date("2026-12-08T10:00:00+08:00") });
        expect(before.list_new.map((found: CalendarOccurrence) => found.title)).not.toContain("Simulator Sync");
        const after = plan([]);
        expect(after.list_new.map((found: CalendarOccurrence) => `${found.title} ${found.starts_at.getUTCDate()}`)).toEqual([
            "Mars Kernel Opt Review 6",
            "Mars Kernel Opt Review 7",
            "Vendor check-in 7",
            "Mars Kernel Opt Review 8",
            "Simulator Sync 8",
        ]);
        const record = kept_from(occurrence(DemoData.SYNC_EVENT_ID, SYNC_START), "MTG-0002");
        expect(record).toMatchObject({ origin: "calendar", phase: "ended", title: "Simulator Sync", event_id: DemoData.SYNC_EVENT_ID });
        expect(MeetingRecords.state(record)).toBe("not_attended");
        expect(MeetingFormat.status(record)).toBe("not_attended");
        expect(MeetingRecords.duration(record, NOW)).toBe(3600);
        expect(record.id).toBe("event-meet-qzv-mpjk-tre-20261208-103000");
        expect(MeetingRecords.decode(JSON.parse(JSON.stringify(MeetingRecords.encode(record))))).toEqual(record);
    });

    test("an occurrence kept already is not kept again, and one the user deleted stays deleted", () => {
        const list_kept = plan([]).list_new.map((found: CalendarOccurrence, number: number) => kept_from(found, `MTG-000${number + 1}`));
        const again = plan(list_kept);
        expect(again).toEqual({ list_new: [], list_updated: [], list_removed: [] });
        const sync = occurrence(DemoData.SYNC_EVENT_ID, SYNC_START);
        const dismissed = plan(list_kept.filter((record: MeetingRecord) => record.event_id !== DemoData.SYNC_EVENT_ID), {
            set_dismissed: new Set([CalendarMeetings.key(sync.event_id, sync.starts_at)]),
        });
        expect(dismissed.list_new).toEqual([]);
    });

    test("a meeting added by hand with the same link, or the same title at about the same time, stands for the occurrence", () => {
        const by_link = MeetingRecords.manual({
            id: "manual-20261208-103000",
            index: "MTG-0001",
            title: "Sim sync notes",
            link: link(DemoData.SYNC_EVENT_LINK),
            started_at: SYNC_START,
            ended_at: undefined,
            list_attendees: [],
        });
        const by_title = MeetingRecords.manual({
            id: "manual-20261208-083500",
            index: "MTG-0002",
            title: "  mars kernel opt   review ",
            started_at: new Date(REVIEW_START.getTime() + 5 * 60_000),
            ended_at: undefined,
            list_attendees: [],
        });
        const result = plan([by_link, by_title]);
        expect(result.list_new.map((found: CalendarOccurrence) => found.starts_at.getUTCDate())).toEqual([6, 7, 7]);
        expect(result.list_updated).toEqual([by_title, by_link]);
        expect(by_link).toMatchObject({ origin: "manual", event_id: DemoData.SYNC_EVENT_ID, occurrence_start: SYNC_START, title: "Sim sync notes" });
        expect(CalendarMeetings.same_by_hand([kept_from(occurrence(DemoData.SYNC_EVENT_ID, SYNC_START), "MTG-0003")], {
            title: "Something else",
            started_at: new Date(SYNC_START.getTime() + 10 * 60_000),
            link: link("meet.google.com/qzv-mpjk-tre"),
        })?.title).toBe("Simulator Sync");
        expect(CalendarMeetings.same_by_hand([kept_from(occurrence(DemoData.SYNC_EVENT_ID, SYNC_START), "MTG-0003")], {
            title: "Simulator Sync",
            started_at: new Date(SYNC_START.getTime() + 2 * 3_600_000),
            link: undefined,
        })).toBeUndefined();
    });

    test("a meeting the secretary attended by its link, or by the invitation, stands for its occurrence", () => {
        const review_link = link(DemoData.REVIEW_EVENT_LINK);
        const by_link = MeetingRecords.start({ link: review_link, title: "Zoom 84512345678", event_id: undefined, requester: "user", secretary_name: "Ada", started_at: new Date(REVIEW_START.getTime() + 2 * 60_000) });
        by_link.phase = "ended";
        by_link.joined_at = by_link.started_at;
        const sync = occurrence(DemoData.SYNC_EVENT_ID, SYNC_START);
        const invited = MeetingRecords.start({ link: sync.link, title: sync.title, event_id: sync.event_id, occurrence_start: sync.starts_at, requester: "calendar", secretary_name: "Ada", started_at: SYNC_START });
        invited.phase = "failed";
        const result = plan([by_link, invited]);
        expect(result.list_new.every((found: CalendarOccurrence) => found.starts_at < REVIEW_START || found.event_id === DemoData.TEAMS_EVENT_ID)).toBe(true);
        expect(by_link.event_id).toBe(DemoData.REVIEW_EVENT_ID);
        expect(MeetingRecords.state(by_link)).toBe("recorded");
        expect(MeetingRecords.state(invited)).toBe("failed");
    });

    test("an event moved within its day is followed, one deleted goes unless the user wrote in it, and nothing goes on an empty read", () => {
        const review = kept_from(occurrence(DemoData.REVIEW_EVENT_ID, REVIEW_START), "MTG-0001");
        const sync = kept_from(occurrence(DemoData.SYNC_EVENT_ID, SYNC_START), "MTG-0002");
        const list_moved = occurrences().map((found: CalendarOccurrence) => found.event_id === DemoData.SYNC_EVENT_ID
            ? { ...found, starts_at: new Date(SYNC_START.getTime() + 30 * 60_000), ends_at: new Date(SYNC_START.getTime() + 90 * 60_000) }
            : found);
        const list_without_review = list_moved.filter((found: CalendarOccurrence) => !(found.event_id === DemoData.REVIEW_EVENT_ID && found.starts_at.getTime() === REVIEW_START.getTime()));
        const result = plan([review, sync], { list_occurrences: list_without_review });
        expect(result.list_updated).toEqual([sync]);
        expect(sync).toMatchObject({ index: "MTG-0002", started_at: new Date(SYNC_START.getTime() + 30 * 60_000), occurrence_start: new Date(SYNC_START.getTime() + 30 * 60_000) });
        expect(result.list_removed).toEqual([review]);
        expect(result.list_new.some((found: CalendarOccurrence) => found.event_id === DemoData.REVIEW_EVENT_ID && found.starts_at.getUTCDate() === 8)).toBe(false);
        review.notes_updated_at = NOW;
        expect(plan([review], { list_occurrences: list_without_review }).list_removed).toEqual([]);
        review.notes_updated_at = undefined;
        expect(plan([review], { list_occurrences: [], may_remove: false }).list_removed).toEqual([]);
    });
});

describe("the secretary sent to a meeting kept already", () => {
    test("it goes on as the meeting from the calendar, by its occurrence or by its link at about that time", () => {
        const review = kept_from(occurrence(DemoData.REVIEW_EVENT_ID, REVIEW_START), "MTG-0004");
        const earlier = kept_from(occurrence(DemoData.REVIEW_EVENT_ID, new Date(REVIEW_START.getTime() - CalendarMeetings.DAY_MS)), "MTG-0002");
        const review_link = link(DemoData.REVIEW_EVENT_LINK);
        expect(CalendarMeetings.resumable([earlier, review], { link: review_link, event_id: DemoData.REVIEW_EVENT_ID, occurrence_start: REVIEW_START, now: NOW })).toBe(review);
        expect(CalendarMeetings.resumable([earlier, review], { link: review_link, event_id: undefined, occurrence_start: undefined, now: new Date(REVIEW_START.getTime() + 10 * 60_000) })).toBe(review);
        expect(CalendarMeetings.resumable([earlier, review], { link: review_link, event_id: undefined, occurrence_start: undefined, now: new Date(REVIEW_START.getTime() + 3 * 3_600_000) })).toBeUndefined();
        const resumed = MeetingRecords.resume(review, { link: review_link, requester: "user", secretary_name: "Ada", join_mode: "guest", started_at: new Date(REVIEW_START.getTime() + 60_000) });
        expect(resumed).toMatchObject({ id: review.id, index: "MTG-0004", origin: "secretary", title: "Mars Kernel Opt Review", phase: "joining", event_id: DemoData.REVIEW_EVENT_ID, occurrence_start: REVIEW_START });
        resumed.phase = "ended";
        resumed.joined_at = resumed.started_at;
        resumed.transcript_state = "waiting";
        expect(CalendarMeetings.resumable([resumed], { link: review_link, event_id: DemoData.REVIEW_EVENT_ID, occurrence_start: REVIEW_START, now: NOW })).toBeUndefined();
        expect(CalendarMeetings.covers(resumed, occurrence(DemoData.REVIEW_EVENT_ID, REVIEW_START))).toBe(true);
    });
});

describe("the background view keeps the calendar's meetings", () => {
    let host: MockHost | undefined;

    beforeEach(() => {
        localStorage.clear();
        host = MockHost.install({
            manifest: { ...manifest, views: manifest.views.filter((view) => view.slot !== "background") },
            show_toolbar: false,
        });
    });

    afterEach(() => {
        host?.uninstall();
    });

    test("meetings nobody attended are kept with an index, listed by the tools, offered to mentions, and never twice", async () => {
        const worker = new MeetingsWorker({ read_events: async () => DemoData.calendar_events(NOW) });
        await worker.sync_calendar(NOW);
        const list_titles = (): string[] => worker.list_meetings.map((record: MeetingRecord) => `${record.index} ${record.title} ${MeetingRecords.state(record)}`);
        expect(list_titles()).toEqual([
            "MTG-0005 Simulator Sync not_attended",
            "MTG-0004 Mars Kernel Opt Review not_attended",
            "MTG-0003 Vendor check-in not_attended",
            "MTG-0002 Mars Kernel Opt Review not_attended",
            "MTG-0001 Mars Kernel Opt Review not_attended",
        ]);
        await worker.sync_calendar(new Date(NOW.getTime() + 60_000));
        expect(list_titles().length).toBe(5);
        expect((await MeetingStore.list_ids()).length).toBe(5);

        const tools = new MeetingTools(worker);
        const listed = await tools.run("list", {});
        const list_listed = listed["meetings"];
        expect(Array.isArray(list_listed) && list_listed[0]).toMatchObject({ index: "MTG-0005", title: "Simulator Sync", state: "not_attended", from_calendar: true, service: "Google Meet" });
        const got = await tools.run("get", { id: "MTG-0004" });
        expect(got).toMatchObject({ title: "Mars Kernel Opt Review", state: "not_attended", event_start: "2026-12-08T00:30:00Z", has_transcript: false, meeting_minutes: [] });
        expect(MeetingMentions.items(worker.list_meetings).map((item) => item.index)).toEqual(["MTG-0005", "MTG-0004", "MTG-0003", "MTG-0002", "MTG-0001"]);

        const by_hand = await worker.add_by_hand({
            type: "create_meeting",
            meeting_id: "manual-20261208-103000",
            title: "Sim sync",
            started_at: SYNC_START.toISOString(),
            link: DemoData.SYNC_EVENT_LINK,
            list_attendees: ["Ravi Menon", "Kai Tan"],
            minutes: "# Simulator Sync\n\n- ship the new scheduler",
        });
        expect(by_hand.index).toBe("MTG-0005");
        expect(list_titles().length).toBe(5);
        expect(by_hand.list_participants).toEqual(["Ravi Menon", "Ana Silva", "Kai Tan"]);
        expect(MeetingFormat.status(by_hand)).toBe("minutes");
        expect(await MeetingStore.read_pasted_minutes(by_hand.id)).toContain("ship the new scheduler");

        const teams = worker.list_meetings.find((record: MeetingRecord) => record.title === "Vendor check-in");
        if (teams === undefined) {
            throw new Error("no Teams meeting");
        }
        await worker.add_by_hand({ type: "create_meeting", meeting_id: "manual-20261207-160000", title: "Vendor check-in", started_at: "2026-12-07T08:00:00Z", list_attendees: [] });
        expect(list_titles().length).toBe(5);
    });

    test("a later join by the secretary goes on as the same meeting, and a deleted one is not kept again", async () => {
        const worker = new MeetingsWorker({ read_events: async () => DemoData.calendar_events(NOW) });
        await worker.sync_calendar(NOW);
        const review = worker.list_meetings.find((record: MeetingRecord) => record.event_id === DemoData.REVIEW_EVENT_ID && record.started_at.getTime() === REVIEW_START.getTime());
        if (review === undefined) {
            throw new Error("no review today");
        }
        const joined = await worker.join(link(DemoData.REVIEW_EVENT_LINK), { title: undefined, requester: "user", event_id: DemoData.REVIEW_EVENT_ID, occurrence_start: REVIEW_START });
        expect(joined).toMatchObject({ id: review.id, index: review.index, origin: "secretary", title: "Mars Kernel Opt Review" });
        expect(worker.live?.id).toBe(review.id);
        expect(worker.list_meetings.some((record: MeetingRecord) => record.id === review.id)).toBe(false);
        await worker.sync_calendar(new Date(NOW.getTime() + 60_000));
        expect(worker.list_meetings.filter((record: MeetingRecord) => record.event_id === DemoData.REVIEW_EVENT_ID).length).toBe(2);
        expect(worker.list_meetings.length).toBe(4);
        worker.leave();

        const sync = worker.list_meetings.find((record: MeetingRecord) => record.event_id === DemoData.SYNC_EVENT_ID);
        if (sync === undefined) {
            throw new Error("no sync");
        }
        await worker.run_command({ type: "delete", meeting_id: sync.id });
        expect(await MeetingStore.read_dismissed()).toEqual(new Map([[CalendarMeetings.key(DemoData.SYNC_EVENT_ID, SYNC_START), SYNC_START]]));
        await worker.sync_calendar(new Date(NOW.getTime() + 120_000));
        expect(worker.list_meetings.some((record: MeetingRecord) => record.event_id === DemoData.SYNC_EVENT_ID)).toBe(false);
    });
});
