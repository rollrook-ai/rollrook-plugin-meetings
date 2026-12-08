import { MeetingTranscript } from "../processing/meeting-transcript.js";
import type { MeetingRecord } from "../meeting/meeting-record.js";
import { MeetingRecords } from "../meeting/meeting-record.js";

/** What a past meeting's status label shows: recorded, minutes pasted, the secretary did not get in, or nobody went. */
export type MeetingStatus = "recorded" | "minutes" | "failed" | "not_attended";

/** How the views write meetings' times, lengths and states. */
export class MeetingFormat {
    static readonly MAP_STATUS_TITLES: Readonly<Record<MeetingStatus, string>> = {
        recorded: "Recorded",
        minutes: "Minutes",
        failed: "Did not join",
        not_attended: "Not attended",
    };

    static readonly LOCALE = "en-US";
    static readonly SEPARATOR = " · ";
    static readonly DAY_MS = 86_400_000;
    static readonly MINUTE_SECONDS = 60;
    static readonly HOUR_MINUTES = 60;
    private static readonly SHORT_DAY = new Intl.DateTimeFormat(MeetingFormat.LOCALE, { month: "short", day: "numeric" });
    private static readonly WEEKDAY_DAY = new Intl.DateTimeFormat(MeetingFormat.LOCALE, { weekday: "short", month: "short", day: "numeric" });
    private static readonly LONG_DAY = new Intl.DateTimeFormat(MeetingFormat.LOCALE, { weekday: "long", month: "long", day: "numeric" });
    private static readonly TIME = new Intl.DateTimeFormat(MeetingFormat.LOCALE, { hour: "numeric", minute: "2-digit" });

    /**
     * @param seconds - a length of time
     * @returns it in minutes, or hours and minutes, as "31 min" or "1 h 5 min"
     */
    static minutes(seconds: number): string {
        const minutes = Math.max(1, Math.round(seconds / MeetingFormat.MINUTE_SECONDS));
        if (minutes < MeetingFormat.HOUR_MINUTES) {
            return `${minutes} min`;
        }
        const hours = Math.floor(minutes / MeetingFormat.HOUR_MINUTES);
        const rest = minutes % MeetingFormat.HOUR_MINUTES;
        return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
    }

    /**
     * @param date - a moment
     * @returns it as "Nov 30 at 8:53 AM"
     */
    static short(date: Date): string {
        return `${MeetingFormat.SHORT_DAY.format(date)} at ${MeetingFormat.TIME.format(date)}`;
    }

    /**
     * @param date - a moment
     * @returns it as "Monday, November 30 at 8:53 AM"
     */
    static long(date: Date): string {
        return `${MeetingFormat.LONG_DAY.format(date)} at ${MeetingFormat.TIME.format(date)}`;
    }

    /**
     * @param date - a moment ahead
     * @param now - the moment now
     * @returns it as "Today at 3:00 PM", "Tomorrow at 9:30 AM" or "Wed, Dec 9 at 10:00 AM"
     */
    static ahead(date: Date, now: Date): string {
        const days = Math.round((MeetingFormat.midnight(date) - MeetingFormat.midnight(now)) / MeetingFormat.DAY_MS);
        const time = MeetingFormat.TIME.format(date);
        if (days <= 0) {
            return `Today at ${time}`;
        }
        if (days === 1) {
            return `Tomorrow at ${time}`;
        }
        return `${MeetingFormat.WEEKDAY_DAY.format(date)} at ${time}`;
    }

    /**
     * @param seconds - seconds since a start
     * @returns them as a clock, "04:12" or "1:04:12"
     */
    static clock(seconds: number): string {
        return MeetingTranscript.clock(seconds);
    }

    /**
     * @param record - a past meeting
     * @param now - the moment now
     * @returns its row's second line: when it was and how long, or how it went
     */
    static row_detail(record: MeetingRecord, now: Date): string {
        if (MeetingRecords.is_live(record.phase)) {
            return MeetingRecords.MAP_PHASE_TITLES[record.phase];
        }
        const list_parts = [MeetingFormat.short(record.started_at)];
        const duration = MeetingRecords.duration(record, now);
        if (duration !== undefined) {
            list_parts.push(MeetingFormat.minutes(duration));
        }
        return list_parts.join(MeetingFormat.SEPARATOR);
    }

    /**
     * How a past meeting went, as its status label says it: the secretary
     * recorded it, the user pasted its minutes, the secretary did not get
     * in, or nobody went.
     *
     * @param record - a past meeting
     * @returns its status
     */
    static status(record: MeetingRecord): MeetingStatus {
        const state = MeetingRecords.state(record);
        if (state === "recorded" || state === "attending") {
            return "recorded";
        }
        if (record.minutes_pasted_at !== undefined) {
            return "minutes";
        }
        return state === "failed" ? "failed" : "not_attended";
    }

    /**
     * @param record - a meeting
     * @param now - the moment now
     * @returns its detail's metadata line: service, day and length
     */
    static metadata(record: MeetingRecord, now: Date): string {
        const list_parts = [MeetingRecords.where(record), MeetingFormat.long(record.started_at)];
        const duration = MeetingRecords.duration(record, now);
        if (duration !== undefined) {
            list_parts.push(MeetingFormat.minutes(duration));
        }
        return list_parts.join(MeetingFormat.SEPARATOR);
    }

    private static midnight(date: Date): number {
        return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    }
}
