import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { MentionsApi, files, mentions } from "@rollrook-ai/sdk";
import { MockHost } from "@rollrook-ai/sdk/mock";
import manifest from "../rollrook-plugin.json";
import { MeetingIndex } from "../src/meeting/meeting-index.js";
import { MeetingLink } from "../src/meeting/meeting-link.js";
import { MeetingMentions } from "../src/meeting/meeting-mentions.js";
import type { MeetingRecord } from "../src/meeting/meeting-record.js";
import { MeetingRecords } from "../src/meeting/meeting-record.js";
import { MeetingStore } from "../src/meeting/meeting-store.js";

function attended(title: string, started_at: Date): MeetingRecord {
    const link = MeetingLink.parse("https://meet.google.com/abc-defg-hij");
    if (link === undefined) {
        throw new Error("no link");
    }
    const record = MeetingRecords.start({ link, title, event_id: undefined, requester: "user", secretary_name: "Ada", started_at });
    record.phase = "ended";
    record.joined_at = started_at;
    record.ended_at = new Date(started_at.getTime() + 30 * 60_000);
    return record;
}

describe("meeting indices", () => {
    test("meetings kept before indices get them oldest first, once", () => {
        const list_records = [
            attended("Newest", new Date("2026-11-30T00:00:00Z")),
            attended("Oldest", new Date("2026-11-01T00:00:00Z")),
            attended("Middle", new Date("2026-11-15T00:00:00Z")),
        ];
        const next = MeetingIndex.next(undefined, list_records);
        expect(next).toBe(1);
        const list_given = MeetingIndex.assign_missing(list_records, next);
        expect(list_given.map((record: MeetingRecord) => [record.title, record.index])).toEqual([
            ["Oldest", "MTG-0001"],
            ["Middle", "MTG-0002"],
            ["Newest", "MTG-0003"],
        ]);
        expect(MeetingIndex.assign_missing(list_records, MeetingIndex.next(4, list_records))).toEqual([]);
    });

    test("the next number never falls below one already given, nor below the kept one after a deletion", () => {
        const list_records = [attended("A", new Date("2026-11-01T00:00:00Z"))];
        list_records[0]!.index = "MTG-0041";
        expect(MeetingIndex.next(3, list_records)).toBe(42);
        expect(MeetingIndex.next(50, list_records)).toBe(50);
        expect(MeetingIndex.next(50, [])).toBe(50);
        expect(MeetingIndex.next("x", [])).toBe(1);
        expect(MeetingIndex.format(7)).toBe("MTG-0007");
        expect(MeetingIndex.format(12345)).toBe("MTG-12345");
        expect(MeetingIndex.number_of("mtg-0042")).toBe(42);
        expect(MeetingIndex.number_of("MTG42")).toBeUndefined();
        expect(MeetingIndex.find(list_records, "MTG-41")?.title).toBe("A");
        expect(MeetingIndex.find(list_records, list_records[0]!.id)?.title).toBe("A");
    });
});

describe("meetings added by hand", () => {
    test("a meeting added by hand has no link, recording or transcript, and lasts as long as it was given", () => {
        const set_taken = new Set(["manual-20261201-090000"]);
        const id = MeetingRecords.manual_id(new Date(2026, 11, 1, 9, 0, 0), set_taken);
        expect(id).toBe("manual-20261201-090000-2");
        const record = MeetingRecords.manual({
            id,
            index: "MTG-0005",
            title: "  Budget call ",
            started_at: new Date("2026-12-01T01:00:00Z"),
            ended_at: new Date("2026-12-01T01:50:00Z"),
            list_attendees: ["Mia Chen", "Mia Chen", " "],
        });
        expect(record).toMatchObject({ title: "Budget call", origin: "manual", link: undefined, phase: "ended", transcript_state: undefined, list_participants: ["Mia Chen"] });
        expect(MeetingRecords.duration(record, new Date())).toBe(50 * 60);
        expect(MeetingRecords.where(record)).toBe("Added by hand");
        const kept = MeetingRecords.decode(JSON.parse(JSON.stringify(MeetingRecords.encode(record))));
        expect(kept).toEqual(record);
    });

    test("a meeting kept before origins reads as one the secretary attended, without an index", () => {
        const record = attended("Old", new Date("2026-11-01T00:00:00Z"));
        const encoded = MeetingRecords.encode(record);
        expect(encoded["origin"]).toBeUndefined();
        expect(encoded["index"]).toBeUndefined();
        expect(MeetingRecords.decode(encoded)).toMatchObject({ origin: "secretary", index: undefined, notes_updated_at: undefined });
    });
});

describe("notes, pasted minutes and mentions in the data folder", () => {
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

    test("notes and pasted minutes are kept beside the meeting, and emptied away", async () => {
        const record = attended("Review", new Date("2026-11-30T00:00:00Z"));
        await MeetingStore.save(record);
        expect(await MeetingStore.read_notes(record.id)).toBe("");
        await MeetingStore.write_notes(record.id, "- ask Leo about the bridge");
        await MeetingStore.write_pasted_minutes(record.id, "# Minutes\n\n- shipped");
        expect(await MeetingStore.read_notes(record.id)).toBe("- ask Leo about the bridge");
        expect(await MeetingStore.read_pasted_minutes(record.id)).toBe("# Minutes\n\n- shipped");
        await MeetingStore.write_notes(record.id, "  ");
        await MeetingStore.write_pasted_minutes(record.id, "");
        expect((await files.stat(MeetingStore.path(record.id, MeetingStore.NOTES_FILE))).exists).toBe(false);
        expect(await MeetingStore.read_pasted_minutes(record.id)).toBeUndefined();
        await MeetingStore.write_notes(record.id, "");
    });

    test("the index counter is kept in storage", async () => {
        expect(await MeetingStore.read_index_counter()).toBeUndefined();
        await MeetingStore.write_index_counter(12);
        expect(await MeetingStore.read_index_counter()).toBe(12);
    });

    test("meetings are offered to mentions newest first, those with an index, with their date and attendees", async () => {
        const older = attended("Design review", new Date("2026-11-30T00:53:00Z"));
        older.index = "MTG-0001";
        older.list_participants = ["Mia Chen", "Leo Park", "Sam Wu"];
        older.notes_updated_at = new Date("2026-12-02T00:00:00Z");
        const newer = MeetingRecords.manual({
            id: "manual-20261201-090000",
            index: "MTG-0002",
            title: "Budget call",
            started_at: new Date("2026-12-01T01:00:00Z"),
            ended_at: undefined,
            list_attendees: ["Mia Chen"],
        });
        const unindexed = attended("Unindexed", new Date("2026-12-03T00:00:00Z"));
        const list_items = MeetingMentions.items([older, unindexed, newer]);
        expect(list_items).toEqual([
            { id: newer.id, title: "Budget call", subtitle: "Tue, Dec 1, 2026 · 9:00 AM · 1 attendee", index: "MTG-0002", kind: "Meeting", updated_at: "2026-12-01T01:00:00Z" },
            { id: older.id, title: "Design review", subtitle: "Mon, Nov 30, 2026 · 8:53 AM · 3 attendees", index: "MTG-0001", kind: "Meeting", updated_at: "2026-12-02T00:00:00Z" },
        ]);
        await mentions.publish(list_items);
        expect(host?.mention_items().map((item) => item["index"])).toEqual(["MTG-0002", "MTG-0001"]);
        const list_many = Array.from({ length: MentionsApi.ITEM_LIMIT + 20 }, (_, number: number) => {
            const record = attended(`Meeting ${number}`, new Date(Date.UTC(2026, 0, 1) + number * 3_600_000));
            record.index = MeetingIndex.format(number + 1);
            return record;
        });
        const list_capped = MeetingMentions.items(list_many);
        expect(list_capped.length).toBe(MentionsApi.ITEM_LIMIT);
        expect(list_capped[0]?.index).toBe(MeetingIndex.format(MentionsApi.ITEM_LIMIT + 20));
    });
});
