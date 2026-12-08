import type { MeetingRecord } from "./meeting-record.js";

/**
 * Meetings' short ids, `MTG-0001`, `MTG-0002`…: given in order, one per
 * meeting for good, never given again once a meeting is deleted. The next
 * number is kept in the plugin's storage under `COUNTER_KEY`; it never
 * falls below one past the highest index a kept meeting holds.
 */
export class MeetingIndex {
    static readonly PREFIX = "MTG-";
    static readonly DIGITS = 4;
    static readonly COUNTER_KEY = "index_counter";
    static readonly FIRST = 1;
    private static readonly PATTERN = /^MTG-(\d+)$/i;

    /**
     * @param number - an index's number
     * @returns the index, `MTG-0042`
     */
    static format(number: number): string {
        return `${MeetingIndex.PREFIX}${String(number).padStart(MeetingIndex.DIGITS, "0")}`;
    }

    /**
     * @param text - what may be an index, in any case
     * @returns its number, or undefined when it is not an index
     */
    static number_of(text: string): number | undefined {
        const digits = MeetingIndex.PATTERN.exec(text.trim())?.[1];
        return digits === undefined ? undefined : Number.parseInt(digits, 10);
    }

    /**
     * The next number to give, from the one kept and the indices meetings hold.
     *
     * @param kept - the number kept in storage, or undefined before the first
     * @param list_records - the meetings kept
     * @returns at least one past the highest index any of them holds
     */
    static next(kept: unknown, list_records: readonly MeetingRecord[]): number {
        let next = typeof kept === "number" && Number.isInteger(kept) && kept >= MeetingIndex.FIRST ? kept : MeetingIndex.FIRST;
        for (const record of list_records) {
            const number = record.index === undefined ? undefined : MeetingIndex.number_of(record.index);
            if (number !== undefined && number >= next) {
                next = number + 1;
            }
        }
        return next;
    }

    /**
     * Give each meeting without an index the next ones, oldest first, so
     * meetings kept before indices read in the order they were held.
     *
     * @param list_records - the meetings, changed in place
     * @param next - the next number to give
     * @returns the meetings given an index, oldest first
     */
    static assign_missing(list_records: readonly MeetingRecord[], next: number): MeetingRecord[] {
        const list_missing = list_records
            .filter((record: MeetingRecord) => record.index === undefined)
            .sort((first: MeetingRecord, second: MeetingRecord) => first.started_at.getTime() - second.started_at.getTime() || first.id.localeCompare(second.id));
        list_missing.forEach((record: MeetingRecord, offset: number) => {
            record.index = MeetingIndex.format(next + offset);
        });
        return list_missing;
    }

    /**
     * Find a meeting by its id or its index, the index in any case.
     *
     * @param list_records - the meetings
     * @param text - an id or an index
     * @returns the meeting, or undefined when none has it
     */
    static find(list_records: readonly MeetingRecord[], text: string): MeetingRecord | undefined {
        const trimmed = text.trim();
        const by_id = list_records.find((record: MeetingRecord) => record.id === trimmed);
        if (by_id !== undefined) {
            return by_id;
        }
        const number = MeetingIndex.number_of(trimmed);
        if (number === undefined) {
            return undefined;
        }
        return list_records.find((record: MeetingRecord) => record.index !== undefined && MeetingIndex.number_of(record.index) === number);
    }
}
