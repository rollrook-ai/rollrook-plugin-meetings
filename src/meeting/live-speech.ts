import { Wire } from "@rollrook-ai/sdk";
import type { JsonObject } from "@rollrook-ai/sdk";
import { MeetingFiles } from "../processing/meeting-files.js";

/** What the recorder has heard so far in a live meeting. */
export interface MeetingRecording {
    /** Seconds of audio kept per track. */
    map_track_seconds: Record<string, number>;
    /** Tracks loud within the last moment. */
    list_speaking_tracks: string[];
    /** Those the page marks as speaking. */
    list_speaking_names: string[];
    /** Everyone seen, the secretary left out. */
    list_participants: string[];
    /** Each track's level for the listening mark, 0 to 1, falling off after it went quiet. */
    map_track_levels: Record<string, number>;
}

/**
 * Who is speaking in a live meeting, from the recorder's forwarded calls:
 * each audio chunk's level (its RMS, as the host measures it, 0 to 1) and
 * the page's tiles, speaking marks and roster.
 */
export class LiveSpeech {
    /** The RMS, in 16-bit sample units, above which a chunk is speech. */
    static readonly SPEECH_LEVEL = 500;
    /** How long a track stays speaking after its last loud chunk, in milliseconds. */
    static readonly HOLD_MS = 800;
    /** The RMS that fills the listening mark. */
    static readonly FULL_LEVEL = 6_000;
    /** How fast a shown level falls, per second. */
    static readonly LEVEL_FALL_PER_SECOND = 2.5;
    /** Full scale of a 16-bit sample. */
    static readonly SAMPLE_FULL_SCALE = 32_768;

    private readonly map_last_loud = new Map<string, number>();
    private readonly map_levels = new Map<string, number>();
    private readonly map_level_times = new Map<string, number>();
    private readonly map_track_bytes = new Map<string, number>();
    private readonly set_self_names = new Set<string>();
    private readonly map_tile_names = new Map<string, string>();
    private list_participants: string[] = [];
    private list_marked_names: string[] = [];

    /**
     * Take one forwarded call of the recorder.
     *
     * @param payload - the call, as the host forwarded it
     * @param now - when it came, in milliseconds
     */
    take(payload: unknown, now: number): void {
        if (!Wire.is_record(payload)) {
            return;
        }
        switch (payload["type"]) {
            case "pcm":
                this.take_chunk(payload, now);
                break;
            case "tiles":
                this.take_tiles(payload["list_tiles"]);
                break;
            case "speaking":
                this.take_speaking(payload);
                break;
            case "roster":
                this.take_roster(payload["list_roster"]);
                break;
            default:
                break;
        }
    }

    /**
     * @param track - a track
     * @param rms - a chunk's RMS in 16-bit sample units
     * @param now - when, in milliseconds
     */
    take_level(track: string, rms: number, now: number): void {
        if (rms >= LiveSpeech.SPEECH_LEVEL) {
            this.map_last_loud.set(track, now);
        }
        const shown = Math.min(1, Math.sqrt(rms / LiveSpeech.FULL_LEVEL));
        this.map_levels.set(track, Math.max(shown, this.level(track, now)));
        this.map_level_times.set(track, now);
    }

    /**
     * @param track - a track
     * @param now - the moment, in milliseconds
     * @returns its shown level, 0 to 1
     */
    level(track: string, now: number): number {
        const level = this.map_levels.get(track);
        const since = this.map_level_times.get(track);
        if (level === undefined || since === undefined) {
            return 0;
        }
        return Math.max(0, level - Math.max(0, (now - since) / 1000) * LiveSpeech.LEVEL_FALL_PER_SECOND);
    }

    /**
     * @param now - the moment, in milliseconds
     * @returns the tracks loud within the hold, sorted
     */
    list_speaking_tracks(now: number): string[] {
        return [...this.map_last_loud]
            .filter(([, loud_at]: [string, number]) => now - loud_at <= LiveSpeech.HOLD_MS)
            .map(([track]: [string, number]) => track)
            .sort();
    }

    /**
     * @param now - the moment, in milliseconds
     * @returns what has been heard so far
     */
    recording(now: number): MeetingRecording {
        const bytes_per_second = MeetingFiles.SAMPLE_RATE * 2;
        const map_track_seconds: Record<string, number> = {};
        for (const [track, bytes] of this.map_track_bytes) {
            map_track_seconds[track] = bytes / bytes_per_second;
        }
        const map_track_levels: Record<string, number> = {};
        for (const track of this.map_levels.keys()) {
            const level = this.level(track, now);
            if (level > 0) {
                map_track_levels[track] = level;
            }
        }
        return {
            map_track_seconds,
            list_speaking_tracks: this.list_speaking_tracks(now),
            list_speaking_names: [...this.list_marked_names],
            list_participants: [...this.list_participants],
            map_track_levels,
        };
    }

    /**
     * @param samples - 16-bit little-endian samples
     * @returns their RMS in sample units
     */
    static rms(samples: Uint8Array): number {
        const count = Math.floor(samples.length / 2);
        if (count === 0) {
            return 0;
        }
        const view = new DataView(samples.buffer, samples.byteOffset, count * 2);
        let sum = 0;
        for (let index = 0; index < count; index += 1) {
            const sample = view.getInt16(index * 2, true);
            sum += sample * sample;
        }
        return Math.sqrt(sum / count);
    }

    private take_chunk(payload: JsonObject | Record<string, unknown>, now: number): void {
        const track = payload["track"];
        if (typeof track !== "string") {
            return;
        }
        const bytes = payload["bytes"];
        const offset = payload["offset"];
        if (typeof bytes === "number") {
            this.map_track_bytes.set(track, (typeof offset === "number" ? offset : this.map_track_bytes.get(track) ?? 0) + bytes);
        }
        const level = payload["level"];
        if (typeof level === "number") {
            this.take_level(track, level * LiveSpeech.SAMPLE_FULL_SCALE, now);
        }
    }

    private take_tiles(raw: unknown): void {
        if (!Array.isArray(raw)) {
            return;
        }
        for (const tile of raw) {
            if (!Wire.is_record(tile) || typeof tile["id"] !== "string") {
                continue;
            }
            const id = tile["id"];
            if (tile["gone"] === true) {
                this.map_tile_names.delete(id);
                continue;
            }
            const name = tile["name"];
            if (typeof name !== "string" || name === "") {
                continue;
            }
            this.map_tile_names.set(id, name);
            if (tile["is_self"] === true) {
                this.set_self_names.add(name);
                this.list_participants = this.list_participants.filter((known: string) => known !== name);
            } else if (!this.set_self_names.has(name) && !this.list_participants.includes(name)) {
                this.list_participants.push(name);
            }
        }
    }

    private take_speaking(payload: Record<string, unknown>): void {
        const list_marked = [payload["list_speaking"], payload["list_active"]].flatMap((raw: unknown) => Array.isArray(raw) ? raw : []);
        const list_names: string[] = [];
        for (const name of list_marked) {
            if (typeof name === "string" && !this.set_self_names.has(name) && !list_names.includes(name)) {
                list_names.push(name);
            }
        }
        this.list_marked_names = list_names;
    }

    private take_roster(raw: unknown): void {
        if (!Array.isArray(raw)) {
            return;
        }
        for (const name of raw) {
            if (typeof name === "string" && !this.set_self_names.has(name) && !this.list_participants.includes(name)) {
                this.list_participants.push(name);
            }
        }
    }
}
