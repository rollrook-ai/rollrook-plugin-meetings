import type { JsonObject } from "@rollrook-ai/sdk";
import { JsonRead } from "./json-read.js";

/**
 * Where a recorded track's sound came from: Opus frames taken before the
 * page decoded them (`encoded`, one stream per sender), a remote WebRTC
 * track as the page received it (`receiver`), or what the page played,
 * tapped at its output, everyone mixed (`output`).
 */
export type MeetingTrackKind = "encoded" | "receiver" | "output";

/**
 * The speakers a stream carried at one moment: each contributing source
 * with its level from 0 to 1, and the stream's own level.
 */
export interface SourceMoment {
    /** When, in epoch milliseconds. */
    wall_ms: number;
    /** Each contributing source (CSRC) heard then, with its level. */
    map_levels: Map<number, number>;
    /** The stream's level from 0 to 1. */
    level: number;
}

/** One encoded frame the recorder saw: when, on which stream, the sources it carried and its level. */
export interface EncodedFrame {
    wall_ms: number;
    ssrc: number;
    list_sources: number[];
    level: number;
}

/**
 * The few statistics the meeting's processing needs.
 */
export class MeetingStatistics {
    /**
     * @param list_values - the values
     * @returns their median, 0 for none
     */
    static median(list_values: readonly number[]): number {
        const list_sorted = [...list_values].sort((a, b) => a - b);
        if (list_sorted.length === 0) {
            return 0;
        }
        const middle = Math.trunc(list_sorted.length / 2);
        const at_middle = list_sorted[middle] ?? 0;
        if (list_sorted.length % 2 === 1) {
            return at_middle;
        }
        return ((list_sorted[middle - 1] ?? 0) + at_middle) / 2;
    }

    /**
     * Pearson's correlation of two series of the same length.
     *
     * @param list_first - one series
     * @param list_second - the other
     * @returns the correlation, undefined when either is flat or too short
     */
    static correlation(list_first: ArrayLike<number>, list_second: ArrayLike<number>): number | undefined {
        const count = Math.min(list_first.length, list_second.length);
        if (count <= 1) {
            return undefined;
        }
        let sum_first = 0;
        let sum_second = 0;
        for (let index = 0; index < count; index += 1) {
            sum_first += list_first[index] ?? 0;
            sum_second += list_second[index] ?? 0;
        }
        const mean_first = sum_first / count;
        const mean_second = sum_second / count;
        let covariance = 0;
        let variance_first = 0;
        let variance_second = 0;
        for (let index = 0; index < count; index += 1) {
            const first = (list_first[index] ?? 0) - mean_first;
            const second = (list_second[index] ?? 0) - mean_second;
            covariance += first * second;
            variance_first += first * first;
            variance_second += second * second;
        }
        if (variance_first <= 0 || variance_second <= 0) {
            return undefined;
        }
        return covariance / Math.sqrt(variance_first * variance_second);
    }

    /**
     * @param key - the value looked for
     * @param list_ascending - values in ascending order
     * @returns the index of the last value not after the key, -1 when every value is after it
     */
    static last_index_not_after(key: number, list_ascending: readonly number[]): number {
        let low = 0;
        let high = list_ascending.length;
        while (low < high) {
            const middle = Math.trunc((low + high) / 2);
            if ((list_ascending[middle] ?? 0) <= key) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        return low - 1;
    }

    /**
     * @param key - the value looked for
     * @param list_ascending - values in ascending order
     * @returns the index of the first value not before the key
     */
    static first_index_not_before(key: number, list_ascending: readonly number[]): number {
        let low = 0;
        let high = list_ascending.length;
        while (low < high) {
            const middle = Math.trunc((low + high) / 2);
            if ((list_ascending[middle] ?? 0) < key) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        return low;
    }

    /**
     * Round half away from zero, as Swift's `rounded()` does.
     *
     * @param value - the value
     * @returns the nearest whole number, halves away from zero
     */
    static round(value: number): number {
        return Math.sign(value) * Math.round(Math.abs(value));
    }

    /**
     * The loudest source of a moment: the highest level, the lowest source
     * on a tie.
     *
     * @param map_levels - each source's level
     * @returns the source, undefined when none is heard
     */
    static loudest_source(map_levels: ReadonlyMap<number, number>): number | undefined {
        let best_source: number | undefined;
        let best_level = 0;
        for (const [source, level] of map_levels) {
            if (
                best_source === undefined
                || level > best_level
                || (level === best_level && source < best_source)
            ) {
                best_source = source;
                best_level = level;
            }
        }
        return best_source;
    }
}

/**
 * One recorded audio stream, its samples placed on the meeting's clock.
 */
export class MeetingAudioTrack {
    /** 16 kHz mono. */
    static readonly SAMPLE_RATE = 16_000;
    /** The prefix of a decoded stream's key, followed by its SSRC. */
    static readonly ENCODED_KEY_PREFIX = "enc-";

    /** Who it carried over time, by when its packets arrived. */
    list_timeline: SourceMoment[] = [];
    /** Whether it ever carried a contributing source. */
    has_sources = false;
    /** How far its playout lags its packets' arrival, in milliseconds. */
    delay_ms = 0;

    /**
     * @param key - the track's key
     * @param list_samples - samples from -1 to 1
     * @param start_epoch_ms - when its first sample played, in epoch milliseconds
     * @param kind - where its sound came from
     */
    constructor(
        public key: string,
        public list_samples: Float32Array,
        public start_epoch_ms: number,
        public kind: MeetingTrackKind,
    ) {}

    /**
     * A copy with its own timeline and delay, sharing the samples.
     *
     * @returns the copy
     */
    copy(): MeetingAudioTrack {
        const track = new MeetingAudioTrack(
            this.key,
            this.list_samples,
            this.start_epoch_ms,
            this.kind,
        );
        track.list_timeline = [...this.list_timeline];
        track.has_sources = this.has_sources;
        track.delay_ms = this.delay_ms;
        return track;
    }

    /** When it ends, in epoch milliseconds. */
    get end_epoch_ms(): number {
        return this.start_epoch_ms + (this.list_samples.length * 1000) / MeetingAudioTrack.SAMPLE_RATE;
    }

    /** Its loudest sample, 0 to 1. */
    get peak(): number {
        let peak = 0;
        for (const sample of this.list_samples) {
            peak = Math.max(peak, Math.abs(sample));
        }
        return peak;
    }

    /**
     * @param epoch_ms - a moment
     * @returns the sample index of the moment
     */
    index_at(epoch_ms: number): number {
        return Math.floor(((epoch_ms - this.start_epoch_ms) * MeetingAudioTrack.SAMPLE_RATE) / 1000);
    }

    /**
     * Sum tracks on the common clock into one, clipped to full scale.
     *
     * @param list_tracks - the tracks
     * @param key - the mix's key
     * @returns the mix, an output track
     */
    static mix(list_tracks: readonly MeetingAudioTrack[], key: string): MeetingAudioTrack {
        const list_starts = list_tracks.map((track) => track.start_epoch_ms);
        const start = list_starts.length > 0 ? Math.min(...list_starts) : 0;
        const list_ends = list_tracks.map((track) => track.end_epoch_ms);
        const end = list_ends.length > 0 ? Math.max(...list_ends) : start;
        const list_samples = new Float32Array(Math.trunc(((end - start) * MeetingAudioTrack.SAMPLE_RATE) / 1000) + 1);
        for (const track of list_tracks) {
            const offset = Math.trunc(((track.start_epoch_ms - start) * MeetingAudioTrack.SAMPLE_RATE) / 1000);
            for (let index = 0; index < track.list_samples.length; index += 1) {
                const position = offset + index;
                if (position < list_samples.length && position >= 0) {
                    list_samples[position] = (list_samples[position] ?? 0) + (track.list_samples[index] ?? 0);
                }
            }
        }
        for (let index = 0; index < list_samples.length; index += 1) {
            list_samples[index] = Math.min(1, Math.max(-1, list_samples[index] ?? 0));
        }
        return new MeetingAudioTrack(
            key,
            list_samples,
            start,
            "output",
        );
    }
}

/**
 * Reads back what the recorder kept of a meeting: the tracks, assembled from
 * their chunks and placed by audio frame, the contributing sources each
 * stream carried, and every encoded frame. Works on records and bytes the
 * caller has read from the meeting's folder.
 */
export class MeetingAudioReader {
    /**
     * Sources the meeting's server adds beside every speaker (Meet's own
     * marker), which are no one: heard only beside at least two others,
     * never alone.
     *
     * @param list_source_sets - the sources of each frame
     * @returns the marker sources
     */
    static infrastructure_sources(list_source_sets: readonly (readonly number[])[]): Set<number> {
        const map_partners = new Map<number, Set<number>>();
        const set_alone = new Set<number>();
        for (const list_sources of list_source_sets) {
            const only = list_sources[0];
            if (list_sources.length === 1 && only !== undefined) {
                set_alone.add(only);
            }
            for (const source of list_sources) {
                const set_partners = map_partners.get(source) ?? new Set<number>();
                for (const partner of list_sources) {
                    if (partner !== source) {
                        set_partners.add(partner);
                    }
                }
                map_partners.set(source, set_partners);
            }
        }
        const set_infrastructure = new Set<number>();
        for (const [source, set_partners] of map_partners) {
            if (!set_alone.has(source) && set_partners.size >= 2) {
                set_infrastructure.add(source);
            }
        }
        return set_infrastructure;
    }

    /**
     * The track files the index names: each track's first chunk's file,
     * which holds all of its samples.
     *
     * @param list_index - the records of `pcm-index.jsonl`
     * @returns the files, relative to the meeting's folder
     */
    static list_track_files(list_index: readonly JsonObject[]): string[] {
        const set_files = new Set<string>();
        const set_tracks = new Set<string>();
        for (const record of list_index) {
            const track = JsonRead.string(record["track"]);
            if (track === undefined || set_tracks.has(track)) {
                continue;
            }
            set_tracks.add(track);
            const file = JsonRead.string(record["file"]);
            if (file !== undefined) {
                set_files.add(file);
            }
        }
        return [...set_files];
    }

    /**
     * Assemble each track's samples from its chunks.
     *
     * @param list_index - the records of `pcm-index.jsonl`
     * @param map_files - the bytes of each track file, by its path in the meeting's folder
     * @returns the tracks by key
     */
    static tracks(
        list_index: readonly JsonObject[],
        map_files: ReadonlyMap<string, Uint8Array>,
    ): Map<string, MeetingAudioTrack> {
        const map_chunks = new Map<string, JsonObject[]>();
        for (const record of list_index) {
            const track = JsonRead.string(record["track"]);
            if (track === undefined) {
                continue;
            }
            const list_track_chunks = map_chunks.get(track) ?? [];
            list_track_chunks.push(record);
            map_chunks.set(track, list_track_chunks);
        }
        const map_tracks = new Map<string, MeetingAudioTrack>();
        for (const [key, list_chunks] of map_chunks) {
            const first = list_chunks[0];
            const file_name = first === undefined ? undefined : JsonRead.string(first["file"]);
            const data = file_name === undefined ? undefined : map_files.get(file_name);
            if (first === undefined || data === undefined) {
                continue;
            }
            const list_raw = MeetingAudioReader.samples(data);
            const base_frame = Math.trunc(JsonRead.number(first["first_frame"]) ?? 0);
            const last = list_chunks[list_chunks.length - 1];
            const last_count = Math.max(1, Math.trunc(Math.trunc(JsonRead.number(last?.["bytes"]) ?? 0) / 2));
            let max_position = 0;
            for (const chunk of list_chunks) {
                max_position = Math.max(max_position, Math.trunc(JsonRead.number(chunk["first_frame"]) ?? 0) - base_frame);
            }
            const total = max_position + last_count;
            const list_samples = new Float32Array(Math.max(0, total));
            const list_offsets: number[] = [];
            for (const chunk of list_chunks) {
                const frame = Math.trunc(JsonRead.number(chunk["first_frame"]) ?? 0);
                const position = frame - base_frame;
                const count = Math.trunc(Math.trunc(JsonRead.number(chunk["bytes"]) ?? 0) / 2);
                const start = Math.trunc(Math.trunc(JsonRead.number(chunk["offset"]) ?? 0) / 2);
                if (position >= 0) {
                    for (let index = 0; index < count; index += 1) {
                        if (position + index < list_samples.length && start + index < list_raw.length) {
                            list_samples[position + index] = list_raw[start + index] ?? 0;
                        }
                    }
                }
                const origin = JsonRead.number(chunk["origin"]) ?? 0;
                const performance_time = JsonRead.number(chunk["performance_time"]) ?? 0;
                const context_time = JsonRead.number(chunk["context_time"]) ?? 0;
                const epoch_ms = origin + performance_time + (frame / MeetingAudioTrack.SAMPLE_RATE - context_time) * 1000;
                list_offsets.push(epoch_ms - (position * 1000) / MeetingAudioTrack.SAMPLE_RATE);
            }
            map_tracks.set(
                key,
                new MeetingAudioTrack(
                    key,
                    list_samples,
                    MeetingStatistics.median(list_offsets),
                    MeetingAudioReader.kind(first),
                ),
            );
        }
        return map_tracks;
    }

    /**
     * Attach each received track's contributing sources from the recorder's
     * polls of them.
     *
     * @param list_sources_records - the records of `sources.jsonl`
     * @param map_tracks - the tracks, changed in place
     */
    static attach_sources(
        list_sources_records: readonly JsonObject[],
        map_tracks: Map<string, MeetingAudioTrack>,
    ): void {
        const map_last_stamp = new Map<string, number>();
        for (const record of list_sources_records) {
            for (const sample of JsonRead.array(record["list_samples"]) ?? []) {
                const key = JsonRead.string(JsonRead.field(sample, "track"));
                const track = key === undefined ? undefined : map_tracks.get(key);
                const ssrc = JsonRead.array(JsonRead.field(sample, "ssrc"))?.[0];
                const stamp = JsonRead.number(JsonRead.field(ssrc, "timestamp"));
                if (key === undefined || track === undefined || stamp === undefined) {
                    continue;
                }
                if (map_last_stamp.get(key) === stamp) {
                    continue;
                }
                map_last_stamp.set(key, stamp);
                const list_sources = JsonRead.array(JsonRead.field(sample, "csrc")) ?? [];
                const map_levels = new Map<number, number>();
                for (const source of list_sources) {
                    const id = JsonRead.number(JsonRead.field(source, "source"));
                    const source_stamp = JsonRead.number(JsonRead.field(source, "timestamp"));
                    if (
                        id === undefined
                        || source_stamp === undefined
                        || Math.abs(source_stamp - stamp) >= 1
                    ) {
                        continue;
                    }
                    map_levels.set(Math.trunc(id), JsonRead.number(JsonRead.field(source, "audioLevel")) ?? 0);
                }
                if (list_sources.length > 0) {
                    track.has_sources = true;
                }
                track.list_timeline.push({
                    wall_ms: stamp,
                    map_levels,
                    level: JsonRead.number(JsonRead.field(ssrc, "audioLevel")) ?? 0,
                });
            }
        }
    }

    /**
     * Read every encoded frame, leave out the server's own marker sources,
     * and attach each decoded stream's sources to its track.
     *
     * @param list_encoded_records - the records of `encoded.jsonl`
     * @param map_tracks - the tracks, changed in place
     * @returns every frame, by time
     */
    static attach_encoded(
        list_encoded_records: readonly JsonObject[],
        map_tracks: Map<string, MeetingAudioTrack>,
    ): EncodedFrame[] {
        const list_frames: EncodedFrame[] = [];
        for (const record of list_encoded_records) {
            for (const frame of JsonRead.array(record["list_frames"]) ?? []) {
                const list_fields = JsonRead.array(frame);
                if (list_fields === undefined || list_fields.length < 5) {
                    continue;
                }
                const wall = JsonRead.number(list_fields[0]);
                const ssrc = JsonRead.number(list_fields[1]);
                if (wall === undefined || ssrc === undefined) {
                    continue;
                }
                const list_sources: number[] = [];
                for (const source of JsonRead.array(list_fields[2]) ?? []) {
                    const id = JsonRead.number(source);
                    if (id !== undefined) {
                        list_sources.push(Math.trunc(id));
                    }
                }
                const size = JsonRead.number(list_fields[3]) ?? 0;
                list_frames.push({
                    wall_ms: wall,
                    ssrc: Math.trunc(ssrc),
                    list_sources,
                    level: JsonRead.number(list_fields[4]) ?? Math.min(1, size / 200),
                });
            }
        }
        list_frames.sort((a, b) => a.wall_ms - b.wall_ms);
        const set_infrastructure = MeetingAudioReader.infrastructure_sources(list_frames.map((frame) => frame.list_sources));
        if (set_infrastructure.size > 0) {
            for (const frame of list_frames) {
                frame.list_sources = frame.list_sources.filter((source) => !set_infrastructure.has(source));
            }
        }
        for (const frame of list_frames) {
            const track = map_tracks.get(MeetingAudioTrack.ENCODED_KEY_PREFIX + String(frame.ssrc));
            if (track === undefined) {
                continue;
            }
            const map_levels = new Map<number, number>();
            for (const source of frame.list_sources) {
                map_levels.set(source, frame.level);
            }
            track.list_timeline.push({
                wall_ms: frame.wall_ms,
                map_levels,
                level: frame.level,
            });
            if (frame.list_sources.length > 0) {
                track.has_sources = true;
            }
        }
        return list_frames;
    }

    /**
     * Raw 16-bit little-endian samples as values from -1 to 1.
     *
     * @param data - the bytes
     * @returns the samples
     */
    static samples(data: Uint8Array): Float32Array {
        const count = Math.trunc(data.length / 2);
        const view = new DataView(data.buffer, data.byteOffset, count * 2);
        const list_samples = new Float32Array(count);
        for (let index = 0; index < count; index += 1) {
            list_samples[index] = view.getInt16(index * 2, true) / 32_768;
        }
        return list_samples;
    }

    private static kind(chunk: JsonObject): MeetingTrackKind {
        if (JsonRead.boolean(chunk["encoded"]) === true) {
            return "encoded";
        }
        if (JsonRead.boolean(chunk["output_tap"]) === true || JsonRead.string(chunk["pc"]) === "element") {
            return "output";
        }
        return "receiver";
    }
}

