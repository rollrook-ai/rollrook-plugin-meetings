import { Wire } from "@rollrook-ai/sdk";
import type { CalendarEvent, JsonObject } from "@rollrook-ai/sdk";
import { MeetingError } from "./meeting-error.js";
import { MeetingJson } from "./meeting-json.js";
import { MeetingLink } from "./meeting-link.js";

/** A calendar event the user invited the secretary to: it joins when the event starts. */
export interface ScheduledJoin {
    event_id: string;
    title: string;
    link: MeetingLink;
    starts_at: Date;
    ends_at: Date;
}

/** The invitations kept in `scheduled.json`, and when each is due. */
export class ScheduledJoins {
    static readonly FILE_NAME = "scheduled.json";

    /** How long after an event starts the secretary still sets off to it, in milliseconds. */
    static readonly LATE_JOIN_LIMIT_MS = 30 * 60 * 1000;

    /**
     * @param event - a calendar event
     * @param now - the moment
     * @returns an invitation to it, or undefined when it is all day, over, or links no meeting
     */
    static of_event(event: CalendarEvent, now: Date): ScheduledJoin | undefined {
        const ends_at = new Date(event.end);
        const link = MeetingLink.of_event(event);
        if (event.is_all_day || ends_at.getTime() <= now.getTime() || link === undefined) {
            return undefined;
        }
        return {
            event_id: event.id,
            title: event.title,
            link,
            starts_at: new Date(event.start),
            ends_at,
        };
    }

    /**
     * @param join - an invitation
     * @param date - the moment
     * @returns whether the secretary sets off now
     */
    static is_due(join: ScheduledJoin, date: Date): boolean {
        return date.getTime() >= join.starts_at.getTime() && date.getTime() < ScheduledJoins.last_moment(join);
    }

    /**
     * @param join - an invitation
     * @param date - the moment
     * @returns whether it is too late to join
     */
    static is_past(join: ScheduledJoin, date: Date): boolean {
        return date.getTime() >= ScheduledJoins.last_moment(join);
    }

    /**
     * @param first - an invitation
     * @param second - another
     * @returns whether both are to the same occurrence of the same event
     */
    static is_same(first: ScheduledJoin, second: ScheduledJoin): boolean {
        return first.event_id === second.event_id && first.starts_at.getTime() === second.starts_at.getTime();
    }

    /**
     * @param list_joins - invitations
     * @param date - the moment
     * @returns those not past, soonest first
     */
    static pending(list_joins: readonly ScheduledJoin[], date: Date): ScheduledJoin[] {
        return list_joins
            .filter((join: ScheduledJoin) => !ScheduledJoins.is_past(join, date))
            .sort((first: ScheduledJoin, second: ScheduledJoin) => first.starts_at.getTime() - second.starts_at.getTime());
    }

    /**
     * @param raw - a parsed `scheduled.json`
     * @returns the invitations it holds, those it cannot read left out
     */
    static decode_list(raw: unknown): ScheduledJoin[] {
        if (!Array.isArray(raw)) {
            return [];
        }
        const list_joins: ScheduledJoin[] = [];
        for (const item of raw) {
            try {
                list_joins.push(ScheduledJoins.decode(item));
            } catch (err: unknown) {
                if (!(err instanceof MeetingError)) {
                    throw err;
                }
            }
        }
        return list_joins;
    }

    /**
     * @param raw - one kept invitation
     * @returns the invitation
     * @throws MeetingError when it is not one
     */
    static decode(raw: unknown): ScheduledJoin {
        if (!Wire.is_record(raw)) {
            throw new MeetingError("an invitation is not an object");
        }
        const event_id = raw["event_id"];
        const starts_at = MeetingJson.read_date(raw["starts_at"]);
        const ends_at = MeetingJson.read_date(raw["ends_at"]);
        if (typeof event_id !== "string" || starts_at === undefined || ends_at === undefined) {
            throw new MeetingError("an invitation lacks its event or times");
        }
        return {
            event_id,
            title: MeetingJson.text(raw["title"]),
            link: MeetingLink.decode(raw["link"]),
            starts_at,
            ends_at,
        };
    }

    /**
     * @param join - an invitation
     * @returns it as kept
     */
    static encode(join: ScheduledJoin): JsonObject {
        return {
            event_id: join.event_id,
            title: join.title,
            link: join.link.encode(),
            starts_at: MeetingJson.date(join.starts_at),
            ends_at: MeetingJson.date(join.ends_at),
        };
    }

    private static last_moment(join: ScheduledJoin): number {
        return Math.min(join.ends_at.getTime(), join.starts_at.getTime() + ScheduledJoins.LATE_JOIN_LIMIT_MS);
    }
}
