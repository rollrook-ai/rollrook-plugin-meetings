import { FailedError, Wire, files, storage } from "@rollrook-ai/sdk";
import type { FileEntry, JsonObject } from "@rollrook-ai/sdk";
import { MeetingSummary } from "../processing/meeting-summary.js";
import { ProcessingError } from "../processing/processing-error.js";
import { MeetingTranscript } from "../processing/meeting-transcript.js";
import { MeetingError } from "./meeting-error.js";
import { MeetingIndex } from "./meeting-index.js";
import { MeetingJson } from "./meeting-json.js";
import type { MeetingRecord } from "./meeting-record.js";
import { MeetingRecords } from "./meeting-record.js";
import type { ScheduledJoin } from "./scheduled-join.js";
import { ScheduledJoins } from "./scheduled-join.js";
import type { MeetingSettings } from "./secretary.js";
import { Secretary } from "./secretary.js";

/**
 * The plugin's data folder: each meeting in `recordings/<id>/` as the
 * native app kept it (`meeting.json`, its tracks and recorder files,
 * `transcript.json`, `transcript.md`, `summary.json`, `join.jsonl`,
 * `screenshots/`, and the user's own `notes.md` and pasted `minutes.md`),
 * the invitations in `scheduled.json`, the secretary's
 * picture in `secretary-picture.png` and its camera frame in `camera.png`.
 * The settings live in the plugin's storage under `settings`; a native
 * `legacy-settings.json` is read into them once and deleted. The next
 * meeting index is kept in storage under `MeetingIndex.COUNTER_KEY`, and
 * the calendar occurrences whose meeting the user deleted under
 * `DISMISSED_KEY`, each key with its start, so they are not kept again.
 */
export class MeetingStore {
    static readonly RECORDINGS_FOLDER = "recordings";
    static readonly PICTURE_PATH = "secretary-picture.png";
    static readonly CAMERA_PATH = "camera.png";
    static readonly LEGACY_SETTINGS_PATH = "legacy-settings.json";
    static readonly SETTINGS_KEY = "settings";
    static readonly DISMISSED_KEY = "dismissed_occurrences";
    static readonly NOTES_FILE = "notes.md";
    static readonly MINUTES_FILE = "minutes.md";
    /** The side of the kept picture, in pixels. */
    static readonly PICTURE_SIDE = 720;

    /**
     * @param meeting_id - a meeting's id
     * @returns its folder in the data folder
     */
    static folder(meeting_id: string): string {
        return `${MeetingStore.RECORDINGS_FOLDER}/${meeting_id}`;
    }

    /**
     * @param meeting_id - a meeting's id
     * @param name - a file in its folder
     * @returns the file's path in the data folder
     */
    static path(meeting_id: string, name: string): string {
        return `${MeetingStore.folder(meeting_id)}/${name}`;
    }

    /**
     * @param path - a file in the data folder
     * @returns its text, or undefined when it is not there
     */
    static async read_text(path: string): Promise<string | undefined> {
        try {
            return await files.read(path);
        } catch (err: unknown) {
            if (err instanceof FailedError) {
                return undefined;
            }
            throw err;
        }
    }

    /**
     * Read the settings, taking the native ones in the first time.
     *
     * @returns the settings
     */
    static async read_settings(): Promise<MeetingSettings> {
        const kept = await storage.get(MeetingStore.SETTINGS_KEY);
        const legacy = await MeetingStore.read_text(MeetingStore.LEGACY_SETTINGS_PATH);
        if (legacy === undefined) {
            return Secretary.decode(kept);
        }
        let settings = Secretary.decode(kept);
        try {
            settings = Secretary.decode(MeetingJson.object(legacy, MeetingStore.LEGACY_SETTINGS_PATH));
        } catch (err: unknown) {
            if (!(err instanceof MeetingError)) {
                throw err;
            }
            console.error(err.message);
        }
        await MeetingStore.write_settings(settings);
        await files.delete(MeetingStore.LEGACY_SETTINGS_PATH);
        return settings;
    }

    /**
     * @param settings - the settings to keep
     */
    static async write_settings(settings: MeetingSettings): Promise<void> {
        await storage.set(MeetingStore.SETTINGS_KEY, Secretary.encode(settings));
    }

    /**
     * @returns the ids of the meeting folders
     */
    static async list_ids(): Promise<string[]> {
        let list_entries: FileEntry[];
        try {
            list_entries = await files.list(MeetingStore.RECORDINGS_FOLDER);
        } catch (err: unknown) {
            if (err instanceof FailedError) {
                return [];
            }
            throw err;
        }
        return list_entries.filter((entry: FileEntry) => entry.is_directory).map((entry: FileEntry) => entry.name);
    }

    /**
     * @param meeting_id - a meeting's id
     * @returns its record, or undefined when its folder holds none it can read
     */
    static async read(meeting_id: string): Promise<MeetingRecord | undefined> {
        const text = await MeetingStore.read_text(MeetingStore.path(meeting_id, MeetingRecords.FILE_NAME));
        if (text === undefined) {
            return undefined;
        }
        try {
            return MeetingRecords.decode(MeetingJson.object(text, `${meeting_id}/meeting.json`));
        } catch (err: unknown) {
            if (err instanceof MeetingError) {
                console.error(err.message);
                return undefined;
            }
            throw err;
        }
    }

    /**
     * @param record - a meeting to keep, its folder made when missing
     */
    static async save(record: MeetingRecord): Promise<void> {
        await files.write(MeetingStore.path(record.id, MeetingRecords.FILE_NAME), MeetingJson.encode(MeetingRecords.encode(record)));
    }

    /**
     * @param meeting_id - a meeting's id
     */
    static async delete(meeting_id: string): Promise<void> {
        await files.delete(MeetingStore.folder(meeting_id));
    }

    /**
     * @returns the kept invitations
     */
    static async read_scheduled(): Promise<ScheduledJoin[]> {
        const text = await MeetingStore.read_text(ScheduledJoins.FILE_NAME);
        if (text === undefined) {
            return [];
        }
        try {
            return ScheduledJoins.decode_list(JSON.parse(text));
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                return [];
            }
            throw err;
        }
    }

    /**
     * @param list_joins - the invitations to keep
     */
    static async write_scheduled(list_joins: readonly ScheduledJoin[]): Promise<void> {
        await files.write(ScheduledJoins.FILE_NAME, MeetingJson.encode(list_joins.map((join: ScheduledJoin) => ScheduledJoins.encode(join))));
    }

    /**
     * @param meeting_id - a meeting's id
     * @returns its transcript, when written
     */
    static async read_transcript(meeting_id: string): Promise<MeetingTranscript | undefined> {
        const text = await MeetingStore.read_text(MeetingStore.path(meeting_id, MeetingTranscript.FILE_NAME));
        return text === undefined ? undefined : MeetingStore.parse(text, (raw: unknown) => MeetingTranscript.from_json(raw));
    }

    /**
     * @param meeting_id - a meeting's id
     * @returns its minutes, when written
     */
    static async read_summary(meeting_id: string): Promise<MeetingSummary | undefined> {
        const text = await MeetingStore.read_text(MeetingStore.path(meeting_id, MeetingSummary.FILE_NAME));
        return text === undefined ? undefined : MeetingStore.parse(text, (raw: unknown) => MeetingSummary.from_json(raw));
    }

    /**
     * @param meeting_id - a meeting's id
     * @param summary - its minutes to keep
     */
    static async write_summary(meeting_id: string, summary: MeetingSummary): Promise<void> {
        await files.write(MeetingStore.path(meeting_id, MeetingSummary.FILE_NAME), MeetingJson.encode(summary.to_json()));
    }

    /**
     * @param meeting_id - a meeting's id
     * @returns the user's notes on it, empty when it has none
     */
    static async read_notes(meeting_id: string): Promise<string> {
        return await MeetingStore.read_text(MeetingStore.path(meeting_id, MeetingStore.NOTES_FILE)) ?? "";
    }

    /**
     * @param meeting_id - a meeting's id
     * @param text - the user's notes on it, Markdown; empty deletes them
     */
    static async write_notes(meeting_id: string, text: string): Promise<void> {
        await MeetingStore.write_or_delete(MeetingStore.path(meeting_id, MeetingStore.NOTES_FILE), text);
    }

    /**
     * @param meeting_id - a meeting's id
     * @returns the minutes the user pasted, or undefined when none were
     */
    static async read_pasted_minutes(meeting_id: string): Promise<string | undefined> {
        return MeetingStore.read_text(MeetingStore.path(meeting_id, MeetingStore.MINUTES_FILE));
    }

    /**
     * @param meeting_id - a meeting's id
     * @param text - the minutes the user pasted, Markdown or plain text; empty deletes them
     */
    static async write_pasted_minutes(meeting_id: string, text: string): Promise<void> {
        await MeetingStore.write_or_delete(MeetingStore.path(meeting_id, MeetingStore.MINUTES_FILE), text);
    }

    /**
     * @returns the next meeting index kept, or undefined before the first
     */
    static async read_index_counter(): Promise<unknown> {
        return storage.get(MeetingIndex.COUNTER_KEY);
    }

    /**
     * @param next - the next meeting index's number
     */
    static async write_index_counter(next: number): Promise<void> {
        await storage.set(MeetingIndex.COUNTER_KEY, next);
    }

    /**
     * @returns the calendar occurrences whose meeting the user deleted: each occurrence's key with its start
     */
    static async read_dismissed(): Promise<Map<string, Date>> {
        const raw = await storage.get(MeetingStore.DISMISSED_KEY);
        const map_dismissed = new Map<string, Date>();
        if (Wire.is_record(raw)) {
            for (const [key, value] of Object.entries(raw)) {
                const starts_at = MeetingJson.read_date(value);
                if (starts_at !== undefined) {
                    map_dismissed.set(key, starts_at);
                }
            }
        }
        return map_dismissed;
    }

    /**
     * @param map_dismissed - the calendar occurrences whose meeting the user deleted, each key with its start
     */
    static async write_dismissed(map_dismissed: ReadonlyMap<string, Date>): Promise<void> {
        const map_kept: JsonObject = {};
        for (const [key, starts_at] of map_dismissed) {
            map_kept[key] = MeetingJson.date(starts_at);
        }
        await storage.set(MeetingStore.DISMISSED_KEY, map_kept);
    }

    private static async write_or_delete(path: string, text: string): Promise<void> {
        if (text.trim() !== "") {
            await files.write(path, text);
            return;
        }
        if ((await files.stat(path)).exists) {
            await files.delete(path);
        }
    }

    /**
     * @returns whether the secretary has a picture
     */
    static async has_picture(): Promise<boolean> {
        return (await files.stat(MeetingStore.PICTURE_PATH)).exists;
    }

    private static parse<Value>(text: string, read: (raw: unknown) => Value): Value | undefined {
        try {
            return read(JSON.parse(text));
        } catch (err: unknown) {
            if (err instanceof SyntaxError || err instanceof ProcessingError) {
                console.error(`cannot read a meeting document: ${err.message}`);
                return undefined;
            }
            throw err;
        }
    }
}
