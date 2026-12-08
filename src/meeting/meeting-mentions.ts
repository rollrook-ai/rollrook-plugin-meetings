import { MentionsApi } from "@rollrook-ai/sdk";
import type { MentionItem } from "@rollrook-ai/sdk";
import { MeetingJson } from "./meeting-json.js";
import type { MeetingRecord } from "./meeting-record.js";
import { MeetingRecords } from "./meeting-record.js";

/**
 * The meetings offered to `@` in RollRook's assistant: the most recent
 * that have an index, each read through the `get` tool by its id.
 */
export class MeetingMentions {
    static readonly KIND = "Meeting";
    static readonly LOCALE = "en-US";
    private static readonly DAY = new Intl.DateTimeFormat(MeetingMentions.LOCALE, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
    private static readonly TIME = new Intl.DateTimeFormat(MeetingMentions.LOCALE, { hour: "numeric", minute: "2-digit" });

    /**
     * @param list_records - the meetings kept, the live one among them
     * @returns the items to publish, newest first, at most `MentionsApi.ITEM_LIMIT`
     */
    static items(list_records: readonly MeetingRecord[]): MentionItem[] {
        const set_seen = new Set<string>();
        return [...list_records]
            .filter((record: MeetingRecord) => record.index !== undefined && record.title.trim() !== "")
            .sort((first: MeetingRecord, second: MeetingRecord) => second.started_at.getTime() - first.started_at.getTime())
            .filter((record: MeetingRecord) => {
                const is_new = !set_seen.has(record.id);
                set_seen.add(record.id);
                return is_new;
            })
            .slice(0, MentionsApi.ITEM_LIMIT)
            .map((record: MeetingRecord) => ({
                id: record.id,
                title: [...record.title].slice(0, MentionsApi.TEXT_MAX_LENGTH).join(""),
                subtitle: MeetingMentions.subtitle(record),
                index: record.index,
                kind: MeetingMentions.KIND,
                updated_at: MeetingJson.date(MeetingRecords.updated_at(record)),
            }));
    }

    /**
     * @param record - a meeting
     * @returns its date and time, and how many attended: "Mon, Nov 30, 2026 · 8:53 AM · 3 attendees"
     */
    static subtitle(record: MeetingRecord): string {
        const list_parts = [MeetingMentions.DAY.format(record.started_at), MeetingMentions.TIME.format(record.started_at)];
        const count = record.list_participants.length;
        if (count > 0) {
            list_parts.push(count === 1 ? "1 attendee" : `${count} attendees`);
        }
        return list_parts.join(" · ");
    }
}
