import type { CalendarAttendee, CalendarEvent } from "@rollrook-ai/sdk";
import { MeetingJson } from "./meeting-json.js";
import { MeetingLink } from "./meeting-link.js";
import type { MeetingRecord } from "./meeting-record.js";
import { MeetingRecords } from "./meeting-record.js";

/** One occurrence of a calendar event held in an online meeting: a recurring event has one per time it recurs, all with the event's id. */
export interface CalendarOccurrence {
    event_id: string;
    title: string;
    link: MeetingLink;
    starts_at: Date;
    ends_at: Date;
    calendar: string;
    /** The guests' names, or their addresses when the calendar gives no name. */
    list_attendees: string[];
}

/** What keeping the calendar's meetings changes: occurrences to keep as new meetings, meetings changed in place, and meetings to let go. */
export interface CalendarPlan {
    /** Occurrences that started and no meeting kept is, oldest first. */
    list_new: CalendarOccurrence[];
    /** Meetings tied to the occurrence they are, or moved with their event. */
    list_updated: MeetingRecord[];
    /** Meetings kept from the calendar, never opened or written in, whose event is gone. */
    list_removed: MeetingRecord[];
}

/**
 * The calendar's online meetings as meetings: every event with a meeting
 * link on a service the plugin knows is kept once it starts, whether or
 * not the secretary went, each occurrence of a recurring event on its own,
 * known by the event's id and the occurrence's start. A meeting the
 * secretary attended or the user added by hand that is the same
 * occurrence (by its event, or by its link or title and time) stands for
 * it instead, so no occurrence is kept twice.
 */
export class CalendarMeetings {
    /** How far back the calendar is read for meetings not kept yet, in days. */
    static readonly BACKFILL_DAYS = 30;
    static readonly DAY_MS = 86_400_000;
    /** How long before an occurrence starts the secretary may set off to it and still be at it. */
    static readonly EARLY_MS = 15 * 60 * 1000;
    /** How far apart a meeting added by hand may start from another and still be the same, with the same title or link. */
    static readonly SAME_TIME_MS = 15 * 60 * 1000;
    /** How long after a meeting the secretary missed it may still be sent to it and keep the same entry. */
    static readonly RESUME_LATE_MS = 60 * 60 * 1000;
    /** The title prefixes Exchange and Outlook give a meeting the organiser cancelled. */
    static readonly LIST_CANCELLED_PREFIXES: readonly string[] = ["canceled:", "cancelled:"];

    /**
     * @param event_id - a calendar event's id
     * @param starts_at - when one of its occurrences starts
     * @returns the occurrence's key, `<event id>@<start in UTC>`
     */
    static key(event_id: string, starts_at: Date): string {
        return `${event_id}@${MeetingJson.date(starts_at)}`;
    }

    /**
     * @param record - a meeting
     * @returns the key of the calendar occurrence it is, or undefined when it is tied to none
     */
    static record_key(record: MeetingRecord): string | undefined {
        if (record.event_id === undefined || record.occurrence_start === undefined) {
            return undefined;
        }
        return CalendarMeetings.key(record.event_id, record.occurrence_start);
    }

    /**
     * @param title - an event's title
     * @returns whether the organiser cancelled it, as Exchange marks it
     */
    static is_cancelled(title: string): boolean {
        const folded = title.trim().toLowerCase();
        return CalendarMeetings.LIST_CANCELLED_PREFIXES.some((prefix: string) => folded.startsWith(prefix));
    }

    /**
     * The events held in an online meeting, each occurrence once: not all
     * day, not cancelled, linking a meeting on a service the plugin knows.
     *
     * @param list_events - the calendar's events
     * @returns their occurrences, by start
     */
    static occurrences(list_events: readonly CalendarEvent[]): CalendarOccurrence[] {
        const map_occurrences = new Map<string, CalendarOccurrence>();
        for (const event of list_events) {
            const link = MeetingLink.listed_of_event(event);
            const starts_at = MeetingJson.read_date(event.start);
            const ends_at = MeetingJson.read_date(event.end);
            if (
                event.is_all_day
                || link === undefined
                || starts_at === undefined
                || ends_at === undefined
                || event.id === ""
                || CalendarMeetings.is_cancelled(event.title)
            ) {
                continue;
            }
            const key = CalendarMeetings.key(event.id, starts_at);
            if (map_occurrences.has(key)) {
                continue;
            }
            const list_attendees: string[] = [];
            MeetingRecords.add_names(list_attendees, event.list_attendees.map((attendee: CalendarAttendee) => attendee.name.trim() === "" ? attendee.address : attendee.name));
            map_occurrences.set(key, {
                event_id: event.id,
                title: event.title.trim() === "" ? MeetingRecords.default_title(link) : event.title.trim(),
                link,
                starts_at,
                ends_at,
                calendar: event.calendar,
                list_attendees,
            });
        }
        return [...map_occurrences.values()].sort((first: CalendarOccurrence, second: CalendarOccurrence) => first.starts_at.getTime() - second.starts_at.getTime());
    }

    /**
     * Whether a meeting kept is a calendar occurrence: tied to it by its
     * event; else, untied, the secretary set off to its link around then,
     * or the user added a meeting by hand with its link or title at about
     * its start.
     *
     * @param record - a meeting kept
     * @param occurrence - an occurrence
     * @returns whether the meeting is that occurrence
     */
    static covers(record: MeetingRecord, occurrence: CalendarOccurrence): boolean {
        const record_start = record.started_at.getTime();
        const is_around = record_start >= occurrence.starts_at.getTime() - CalendarMeetings.EARLY_MS && record_start < occurrence.ends_at.getTime();
        if (record.event_id !== undefined) {
            if (record.event_id !== occurrence.event_id) {
                return false;
            }
            return record.occurrence_start === undefined ? is_around : record.occurrence_start.getTime() === occurrence.starts_at.getTime();
        }
        if (record.link !== undefined && record.link.key === occurrence.link.key && is_around) {
            return true;
        }
        return record.origin === "manual"
            && CalendarMeetings.same_title(record.title, occurrence.title)
            && Math.abs(record_start - occurrence.starts_at.getTime()) <= CalendarMeetings.SAME_TIME_MS;
    }

    /**
     * Square the meetings kept with the calendar: tie each occurrence that
     * started to the meeting that is it, keep a new one for each that no
     * meeting is, follow an event moved within its day, and let go of a
     * meeting kept from the calendar whose event is gone, unless the user
     * wrote in it.
     *
     * @param options - the meetings kept, the occurrences read, those the user deleted, where the read began, the moment, and whether a missing event means it is gone
     * @returns what to change
     */
    static plan(options: {
        list_records: readonly MeetingRecord[];
        list_occurrences: readonly CalendarOccurrence[];
        set_dismissed: ReadonlySet<string>;
        window_start: Date;
        now: Date;
        may_remove: boolean;
    }): CalendarPlan {
        const now = options.now.getTime();
        const list_started = options.list_occurrences.filter((occurrence: CalendarOccurrence) =>
            occurrence.starts_at.getTime() <= now && occurrence.starts_at.getTime() >= options.window_start.getTime());
        const set_claimed = new Set<MeetingRecord>();
        const list_unmatched: CalendarOccurrence[] = [];
        const list_updated: MeetingRecord[] = [];
        for (const occurrence of list_started) {
            const record = options.list_records.find((candidate: MeetingRecord) => !set_claimed.has(candidate) && CalendarMeetings.covers(candidate, occurrence));
            if (record === undefined) {
                list_unmatched.push(occurrence);
                continue;
            }
            set_claimed.add(record);
            if (CalendarMeetings.tie(record, occurrence)) {
                list_updated.push(record);
            }
        }
        const list_removed: MeetingRecord[] = [];
        const list_missing = options.list_records.filter((record: MeetingRecord) =>
            record.origin === "calendar"
            && !set_claimed.has(record)
            && record.started_at.getTime() >= options.window_start.getTime()
            && record.started_at.getTime() <= now);
        for (const record of list_missing) {
            const moved = CalendarMeetings.moved_to(record, list_unmatched, options.list_occurrences);
            if (moved !== undefined) {
                list_unmatched.splice(list_unmatched.indexOf(moved), 1);
                CalendarMeetings.tie(record, moved);
                list_updated.push(record);
            } else if (options.may_remove && record.notes_updated_at === undefined && record.minutes_pasted_at === undefined) {
                list_removed.push(record);
            }
        }
        return {
            list_new: list_unmatched.filter((occurrence: CalendarOccurrence) => !options.set_dismissed.has(CalendarMeetings.key(occurrence.event_id, occurrence.starts_at))),
            list_updated,
            list_removed,
        };
    }

    /**
     * The meeting kept that the secretary, set off now, is at: one it has
     * not recorded (from the calendar, added by hand, or failed to get
     * into) that is the same occurrence, or has the same link and is on
     * about now.
     *
     * @param list_records - the meetings kept, the live one left out
     * @param options - the link, the calendar occurrence when it is for one, and the moment
     * @returns the meeting to go on with, or undefined to keep a new one
     */
    static resumable(list_records: readonly MeetingRecord[], options: {
        link: MeetingLink;
        event_id: string | undefined;
        occurrence_start: Date | undefined;
        now: Date;
    }): MeetingRecord | undefined {
        const list_open = list_records.filter((record: MeetingRecord) =>
            !MeetingRecords.is_live(record.phase)
            && record.joined_at === undefined
            && record.transcript_state === undefined);
        if (options.event_id !== undefined && options.occurrence_start !== undefined) {
            const occurrence_key = CalendarMeetings.key(options.event_id, options.occurrence_start);
            const tied = list_open.find((record: MeetingRecord) => CalendarMeetings.record_key(record) === occurrence_key);
            if (tied !== undefined) {
                return tied;
            }
        }
        const now = options.now.getTime();
        return list_open
            .filter((record: MeetingRecord) => {
                if (record.link?.key !== options.link.key) {
                    return false;
                }
                const start = (record.occurrence_start ?? record.started_at).getTime();
                const end = Math.max(record.ended_at?.getTime() ?? start, start + CalendarMeetings.RESUME_LATE_MS);
                return now >= start - CalendarMeetings.EARLY_MS && now < end;
            })
            .sort((first: MeetingRecord, second: MeetingRecord) => second.started_at.getTime() - first.started_at.getTime())[0];
    }

    /**
     * The meeting kept that a meeting the user adds by hand is: one with
     * the same link, or the same title, starting at about the same time.
     *
     * @param list_records - the meetings kept
     * @param options - the title, start and link the user gave
     * @returns the meeting to add to, or undefined to keep a new one
     */
    static same_by_hand(list_records: readonly MeetingRecord[], options: {
        title: string;
        started_at: Date;
        link: MeetingLink | undefined;
    }): MeetingRecord | undefined {
        const start = options.started_at.getTime();
        return list_records.find((record: MeetingRecord) => {
            const record_start = (record.occurrence_start ?? record.started_at).getTime();
            if (Math.abs(record_start - start) > CalendarMeetings.SAME_TIME_MS) {
                return false;
            }
            const is_same_link = options.link !== undefined && record.link?.key === options.link.key;
            return is_same_link || CalendarMeetings.same_title(record.title, options.title);
        });
    }

    /**
     * @param first - a title
     * @param second - another
     * @returns whether they are the same but for case and spacing
     */
    static same_title(first: string, second: string): boolean {
        const fold = (title: string): string => title.trim().replace(/\s+/g, " ").toLowerCase();
        return fold(first) !== "" && fold(first) === fold(second);
    }

    /**
     * Tie a meeting to the occurrence it is; one kept from the calendar follows the event's title, times, link and guests.
     *
     * @returns whether the meeting changed
     */
    private static tie(record: MeetingRecord, occurrence: CalendarOccurrence): boolean {
        const before = JSON.stringify(MeetingRecords.encode(record));
        record.event_id = occurrence.event_id;
        record.occurrence_start = occurrence.starts_at;
        if (record.origin === "calendar") {
            record.title = occurrence.title;
            record.link = occurrence.link;
            record.started_at = occurrence.starts_at;
            record.ended_at = occurrence.ends_at;
            record.list_participants = [...occurrence.list_attendees];
        }
        return JSON.stringify(MeetingRecords.encode(record)) !== before;
    }

    /** The occurrence a meeting's event moved to: one of the same event not kept yet, the same day, or the event's only one. */
    private static moved_to(
        record: MeetingRecord,
        list_unmatched: readonly CalendarOccurrence[],
        list_occurrences: readonly CalendarOccurrence[],
    ): CalendarOccurrence | undefined {
        const start = record.occurrence_start ?? record.started_at;
        const is_single = list_occurrences.filter((occurrence: CalendarOccurrence) => occurrence.event_id === record.event_id).length === 1;
        return list_unmatched
            .filter((occurrence: CalendarOccurrence) =>
                occurrence.event_id === record.event_id
                && (is_single || CalendarMeetings.same_day(occurrence.starts_at, start)))
            .sort((first: CalendarOccurrence, second: CalendarOccurrence) =>
                Math.abs(first.starts_at.getTime() - start.getTime()) - Math.abs(second.starts_at.getTime() - start.getTime()))[0];
    }

    private static same_day(first: Date, second: Date): boolean {
        return first.getFullYear() === second.getFullYear() && first.getMonth() === second.getMonth() && first.getDate() === second.getDate();
    }
}
