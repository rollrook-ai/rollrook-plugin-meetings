import type { JsonObject, JsonValue } from "@rollrook-ai/sdk";
import { JsonRead } from "./json-read.js";
import { MeetingAudioTrack, MeetingStatistics } from "./meeting-audio.js";
import type { EncodedFrame, SourceMoment } from "./meeting-audio.js";

/** A stretch of speech the voice activity detector found, in seconds from a track's first sample. */
export interface SpeechSpan {
    start_seconds: number;
    end_seconds: number;
}

/** A stretch of one track given to one speaker. */
export interface SpeechSegment {
    /**
     * Who spoke, as the recording tells them apart: `csrc:<source>` for a
     * contributing source, `track:<key>` for a whole track.
     */
    key: string;
    /** The track it is cut from. */
    track: string;
    start_ms: number;
    end_ms: number;
    name?: string | undefined;
}

/** A speaker as the transcript names them. */
export interface MeetingSpeaker {
    name: string;
    /** Whether the name came from the meeting page rather than a number. */
    is_named: boolean;
    /** Whether the name was worked out as the one participant left, not voted. */
    is_inferred: boolean;
    /** The names the page showed while they spoke, with how often. */
    map_votes: Record<string, number>;
}

/** Who the meeting page showed as speaking, on a 100 ms grid. */
export interface SpeakingGrid {
    /** Each point, in epoch milliseconds. */
    list_moments: number[];
    /** The names speaking at each point. */
    list_speaking: Set<string>[];
    /** How the page marked speakers: its selectors, a tile class that follows speech, or nothing. */
    source: string;
}

/** A participant the page showed a tile for. */
export interface TileParticipant {
    /** Whether the tile is the secretary's own. */
    is_self: boolean;
    /** Whether the page ever marked them speaking. */
    is_marked: boolean;
}

/** A run of one label over a stretch of time; `label` undefined for none. */
export interface LabelRun<Label> {
    label: Label | undefined;
    start_ms: number;
    end_ms: number;
}

/** When a caption block first appeared, with its speaker's name. */
export interface CaptionStart {
    wall_ms: number;
    name: string;
}

/** A class token added to or taken off a tile. */
export interface TokenChange {
    wall_ms: number;
    tile_id: string;
    is_present: boolean;
}

/**
 * The root-mean-square level of any window of a track's samples, read in
 * constant time from running sums.
 */
export class EnergyMeter {
    /** The window, 50 ms at 16 kHz. */
    static readonly WINDOW_SAMPLES = 800;

    private readonly list_sums: Float64Array;

    /**
     * @param list_samples - the track's samples
     */
    constructor(list_samples: Float32Array) {
        this.list_sums = new Float64Array(list_samples.length + 1);
        let sum = 0;
        for (let index = 0; index < list_samples.length; index += 1) {
            const sample = list_samples[index] ?? 0;
            sum += sample * sample;
            this.list_sums[index + 1] = sum;
        }
    }

    /**
     * @param index - the window's first sample
     * @returns its level, 0 where the window runs off the track
     */
    level(index: number): number {
        if (index < 0 || index + EnergyMeter.WINDOW_SAMPLES >= this.list_sums.length) {
            return 0;
        }
        const total = (this.list_sums[index + EnergyMeter.WINDOW_SAMPLES] ?? 0) - (this.list_sums[index] ?? 0);
        return Math.sqrt(total / EnergyMeter.WINDOW_SAMPLES);
    }
}

/**
 * The meeting page's participant tiles over time: their names, which is the
 * secretary's, and when each class token came and went on each.
 */
export class TileHistory {
    readonly map_names = new Map<string, string>();
    readonly set_self_tiles = new Set<string>();
    readonly map_token_changes = new Map<string, TokenChange[]>();

    /**
     * @param list_dom - the recorder's page records (`dom.jsonl`)
     */
    constructor(list_dom: readonly JsonObject[]) {
        const map_tile_tokens = new Map<string, Set<string>>();
        for (const record of list_dom) {
            if (JsonRead.string(record["type"]) !== "tiles") {
                continue;
            }
            const wall = JsonRead.number(record["wall"]) ?? 0;
            for (const tile of JsonRead.array(record["list_tiles"]) ?? []) {
                const tile_id = JsonRead.string(JsonRead.field(tile, "id"));
                if (tile_id === undefined) {
                    continue;
                }
                if (JsonRead.boolean(JsonRead.field(tile, "gone")) === true) {
                    for (const token of map_tile_tokens.get(tile_id) ?? []) {
                        this.note_change(token, wall, tile_id, false);
                    }
                    map_tile_tokens.delete(tile_id);
                    continue;
                }
                const name = JsonRead.string(JsonRead.field(tile, "name"));
                if (name !== undefined && name.length > 0) {
                    this.map_names.set(tile_id, name);
                }
                if (JsonRead.boolean(JsonRead.field(tile, "is_self")) === true) {
                    this.set_self_tiles.add(tile_id);
                }
                const set_previous = map_tile_tokens.get(tile_id) ?? new Set<string>();
                let set_now: Set<string>;
                let set_added: Set<string>;
                let set_removed: Set<string>;
                const list_tokens = JsonRead.array(JsonRead.field(tile, "tokens"));
                if (list_tokens !== undefined) {
                    set_now = TileHistory.strings(list_tokens);
                    set_added = new Set([...set_now].filter((token) => !set_previous.has(token)));
                    set_removed = new Set([...set_previous].filter((token) => !set_now.has(token)));
                } else {
                    set_added = TileHistory.strings(JsonRead.array(JsonRead.field(tile, "add")) ?? []);
                    set_removed = TileHistory.strings(JsonRead.array(JsonRead.field(tile, "remove")) ?? []);
                    set_now = new Set([...set_previous, ...set_added].filter((token) => !set_removed.has(token)));
                }
                for (const token of set_added) {
                    this.note_change(token, wall, tile_id, true);
                }
                for (const token of set_removed) {
                    this.note_change(token, wall, tile_id, false);
                }
                map_tile_tokens.set(tile_id, set_now);
            }
        }
    }

    /**
     * Whether a token is on each tile at each grid point: one row per tile.
     *
     * @param list_grid - the grid's moments
     * @param list_changes - the token's changes
     * @param list_tile_ids - the tiles, in order; every tile the changes name, sorted, when left out
     * @returns a row per tile
     */
    static presence(
        list_grid: readonly number[],
        list_changes: readonly TokenChange[],
        list_tile_ids?: readonly string[],
    ): boolean[][] {
        const list_ids = list_tile_ids ?? [...new Set(list_changes.map((change) => change.tile_id))].sort(TileHistory.compare);
        return list_ids.map((tile_id) => {
            const list_row: boolean[] = new Array<boolean>(list_grid.length).fill(false);
            let is_on = false;
            let since = list_grid[0] ?? 0;
            const list_tile_changes = list_changes
                .filter((change) => change.tile_id === tile_id)
                .sort((a, b) => TileHistory.change_order(a, b));
            for (const change of list_tile_changes) {
                if (is_on) {
                    const low = MeetingStatistics.first_index_not_before(since, list_grid);
                    const high = MeetingStatistics.first_index_not_before(change.wall_ms, list_grid);
                    for (let index = low; index < Math.max(low, high); index += 1) {
                        list_row[index] = true;
                    }
                }
                is_on = change.is_present;
                since = change.wall_ms;
            }
            if (is_on) {
                for (let index = MeetingStatistics.first_index_not_before(since, list_grid); index < list_grid.length; index += 1) {
                    list_row[index] = true;
                }
            }
            return list_row;
        });
    }

    /**
     * Strings compared as Swift compares ASCII keys.
     *
     * @param a - one
     * @param b - the other
     * @returns negative, zero or positive
     */
    static compare(a: string, b: string): number {
        if (a === b) {
            return 0;
        }
        return a < b ? -1 : 1;
    }

    private static change_order(a: TokenChange, b: TokenChange): number {
        if (a.wall_ms === b.wall_ms) {
            if (!a.is_present && b.is_present) {
                return -1;
            }
            if (a.is_present && !b.is_present) {
                return 1;
            }
            return 0;
        }
        return a.wall_ms - b.wall_ms;
    }

    private static strings(list_values: readonly JsonValue[]): Set<string> {
        const set_strings = new Set<string>();
        for (const value of list_values) {
            if (typeof value === "string") {
                set_strings.add(value);
            }
        }
        return set_strings;
    }

    private note_change(token: string, wall_ms: number, tile_id: string, is_present: boolean): void {
        const list_changes = this.map_token_changes.get(token) ?? [];
        list_changes.push({
            wall_ms,
            tile_id,
            is_present,
        });
        this.map_token_changes.set(token, list_changes);
    }
}

/**
 * Works out who said what in a recorded meeting, ported from the
 * prototype's processing: cut each stream's speech where its contributing
 * source changes, fill in speech only the page's output caught, and name
 * each speaker by what the meeting page marked as speaking and its captions.
 */
export class MeetingAttribution {
    static readonly GRID_MS = 50;
    static readonly VOTE_GRID_MS = 100;
    static readonly MAX_DELAY_MS = 600;
    static readonly DELAY_STEP_MS = 10;
    static readonly MAX_PAGE_LAG_MS = 1_500;
    static readonly MIN_PIECE_MS = 400;
    static readonly MIN_SNAP_MS = 600;
    static readonly MIN_SEGMENT_MS = 300;
    static readonly AUDIBLE_PEAK = 0.01;
    static readonly ACTIVE_LEVEL = 0.005;
    static readonly STREAM_STALE_MS = 120;
    static readonly FILL_TOLERANCE_MS = 100;
    static readonly MIN_FILL_MS = 500;
    static readonly FILL_MIN_SHARE = 0.3;
    static readonly MERGE_GAP_MS = 700;
    static readonly MAX_SEGMENT_MS = 25_000;
    static readonly MIN_VOTES = 3;
    static readonly MIN_SHARE = 0.4;
    static readonly CAPTION_WEIGHT = 5;
    static readonly CAPTION_WINDOW_BEFORE_MS = 2_500;
    static readonly CAPTION_WINDOW_AFTER_MS = 200;
    static readonly MIN_TOKEN_TOGGLES = 2;
    static readonly MIN_TOKEN_CORRELATION = 0.3;
    static readonly MIN_DELAY_MOMENTS = 20;
    /** The number of a track key's characters a whole-track speaker key keeps. */
    static readonly TRACK_KEY_LENGTH = 8;
    /** Names a meeting page gives the viewer's own tile. */
    static readonly LIST_SELF_NAMES: readonly string[] = [
        "you",
        "你",
    ];

    /** What was learned along the way, for the transcript's report. */
    map_report: JsonObject = {};
    /** The participants the page showed tiles for, by name. */
    map_participants = new Map<string, TileParticipant>();
    /** Whether the page marked the secretary's own tile. */
    has_self_flag = false;

    /**
     * @param secretary_name - the secretary's name, whose tile and captions are its own
     */
    constructor(readonly secretary_name: string) {}

    /**
     * @param name - a name the page showed
     * @returns whether it is the secretary's own
     */
    is_self(name: string): boolean {
        const folded = name.trim().toLowerCase();
        return MeetingAttribution.LIST_SELF_NAMES.includes(folded) || folded === this.secretary_name.toLowerCase();
    }

    /**
     * Note something for the report.
     *
     * @param key - the report's key
     * @param value - what was learned
     */
    note(key: string, value: JsonValue): void {
        this.map_report[key] = value;
    }

    /**
     * A whole track's speaker key.
     *
     * @param track_key - the track's key
     * @returns `track:` and the key's first characters
     */
    static track_speaker_key(track_key: string): string {
        return "track:" + track_key.slice(0, MeetingAttribution.TRACK_KEY_LENGTH);
    }

    /**
     * Find how far a track's playout lags its packets by matching its
     * sources' level to its energy; sets the track's `delay_ms`.
     *
     * @param track - the track, changed in place
     */
    estimate_delay(track: MeetingAudioTrack): void {
        const first = track.list_timeline[0];
        const last = track.list_timeline[track.list_timeline.length - 1];
        if (track.list_timeline.length < MeetingAttribution.MIN_DELAY_MOMENTS || first === undefined || last === undefined) {
            return;
        }
        const list_stamps = track.list_timeline.map((moment) => moment.wall_ms);
        const list_grid: number[] = [];
        for (let moment = first.wall_ms; moment < last.wall_ms; moment += MeetingAttribution.GRID_MS) {
            list_grid.push(moment);
        }
        const list_levels = list_grid.map((grid_moment) => {
            const index = Math.max(0, MeetingStatistics.last_index_not_after(grid_moment, list_stamps));
            return track.list_timeline[index]?.level ?? 0;
        });
        const energy = new EnergyMeter(track.list_samples);
        let best_delay = 0;
        let best_score = -2;
        const list_energy = new Float64Array(list_grid.length);
        for (let delay = 0; delay <= MeetingAttribution.MAX_DELAY_MS; delay += MeetingAttribution.DELAY_STEP_MS) {
            for (let index = 0; index < list_grid.length; index += 1) {
                list_energy[index] = energy.level(track.index_at((list_grid[index] ?? 0) + delay));
            }
            const score = MeetingStatistics.correlation(list_energy, list_levels);
            if (score === undefined) {
                continue;
            }
            if (score > best_score) {
                best_score = score;
                best_delay = delay;
            }
        }
        track.delay_ms = best_delay;
        const map_delays: JsonObject = { ...(JsonRead.record(this.map_report["delay_ms"]) ?? {}) };
        map_delays[track.key] = {
            delay_ms: best_delay,
            correlation: MeetingStatistics.round(best_score * 1000) / 1000,
        };
        this.map_report["delay_ms"] = map_delays;
    }

    /**
     * Cut a track's speech where its loudest contributing source changes.
     *
     * @param track - the track
     * @param list_spans - where the voice activity detector found speech in it
     * @returns the segments, keyed by source, or by the track where it carried none
     */
    segments_by_source(track: MeetingAudioTrack, list_spans: readonly SpeechSpan[]): SpeechSegment[] {
        const list_stamps = track.list_timeline.map((moment) => moment.wall_ms);
        const track_key = MeetingAttribution.track_speaker_key(track.key);
        const list_segments: SpeechSegment[] = [];
        for (const span of list_spans) {
            const start_ms = track.start_epoch_ms + span.start_seconds * 1000;
            const end_ms = track.start_epoch_ms + span.end_seconds * 1000;
            if (!track.has_sources) {
                list_segments.push({
                    key: track_key,
                    track: track.key,
                    start_ms,
                    end_ms,
                });
                continue;
            }
            const list_labels: (number | undefined)[] = [];
            for (let moment = start_ms; moment < end_ms; moment += MeetingAttribution.GRID_MS) {
                const index = MeetingStatistics.last_index_not_after(moment - track.delay_ms, list_stamps);
                const timeline_moment = index >= 0 ? track.list_timeline[index] : undefined;
                list_labels.push(timeline_moment === undefined ? undefined : MeetingStatistics.loudest_source(timeline_moment.map_levels));
            }
            const list_runs: LabelRun<number>[] = [];
            MeetingAttribution.fill(list_labels).forEach((label, position) => {
                const run_moment = start_ms + position * MeetingAttribution.GRID_MS;
                const run_end = Math.min(run_moment + MeetingAttribution.GRID_MS, end_ms);
                const last = list_runs[list_runs.length - 1];
                if (last !== undefined && last.label === label) {
                    last.end_ms = run_end;
                } else {
                    list_runs.push({
                        label,
                        start_ms: run_moment,
                        end_ms: run_end,
                    });
                }
            });
            for (const run of MeetingAttribution.absorb_short_runs(list_runs, MeetingAttribution.MIN_PIECE_MS)) {
                list_segments.push({
                    key: run.label === undefined ? track_key : `csrc:${run.label}`,
                    track: track.key,
                    start_ms: run.start_ms,
                    end_ms: run.end_ms,
                });
            }
        }
        return list_segments;
    }

    /**
     * Who was heard across every stream at each frame, for a recording that
     * mixes them.
     *
     * @param list_frames - every encoded frame, by time
     * @returns the mix's timeline
     */
    static mix_timeline(list_frames: readonly EncodedFrame[]): SourceMoment[] {
        const map_last = new Map<number, EncodedFrame>();
        const list_timeline: SourceMoment[] = [];
        for (const frame of list_frames) {
            map_last.set(frame.ssrc, frame);
            const map_current = new Map<number, number>();
            for (const last of map_last.values()) {
                if (frame.wall_ms - last.wall_ms <= MeetingAttribution.STREAM_STALE_MS && last.level >= MeetingAttribution.ACTIVE_LEVEL) {
                    for (const source of last.list_sources) {
                        map_current.set(source, Math.max(map_current.get(source) ?? 0, last.level));
                    }
                }
            }
            let level = 0;
            for (const value of map_current.values()) {
                level = Math.max(level, value);
            }
            list_timeline.push({
                wall_ms: frame.wall_ms,
                map_levels: map_current,
                level,
            });
        }
        return list_timeline;
    }

    /**
     * Speech the page played but the decoded streams lack, taken from the
     * output: an output segment largely missing from the decoded streams
     * replaces the decoded pieces it overlaps, so the utterance is
     * transcribed once and whole; stretches with no source are left out.
     *
     * @param list_segments - the decoded streams' segments; the replaced ones are taken out in place
     * @param mix - the output, with the timeline of every stream and its delay estimated
     * @param list_candidates - the output's segments by source
     * @param list_encoded_delays - the decoded streams' delays
     * @returns the segments added from the output
     */
    fill_from_output(
        list_segments: SpeechSegment[],
        mix: MeetingAudioTrack,
        list_candidates: readonly SpeechSegment[],
        list_encoded_delays: readonly number[],
    ): SpeechSegment[] {
        const shift_ms = mix.delay_ms - MeetingStatistics.median(list_encoded_delays);
        const list_extra: SpeechSegment[] = [];
        const set_replaced = new Set<number>();
        const voiced_encoded = list_segments.reduce((total, segment) => total + (segment.end_ms - segment.start_ms) / 1000, 0);
        let voiced_output = 0;
        for (const candidate of list_candidates) {
            voiced_output += (candidate.end_ms - candidate.start_ms) / 1000;
            if (!candidate.key.startsWith("csrc:")) {
                continue;
            }
            const start = candidate.start_ms - shift_ms;
            const end = candidate.end_ms - shift_ms;
            const list_overlapping: number[] = [];
            list_segments.forEach((segment, index) => {
                if (
                    segment.key === candidate.key
                    && segment.end_ms + MeetingAttribution.FILL_TOLERANCE_MS > start
                    && segment.start_ms - MeetingAttribution.FILL_TOLERANCE_MS < end
                ) {
                    list_overlapping.push(index);
                }
            });
            let covered = 0;
            for (const index of list_overlapping) {
                const segment = list_segments[index];
                if (segment !== undefined) {
                    covered += Math.min(end, segment.end_ms + MeetingAttribution.FILL_TOLERANCE_MS)
                        - Math.max(start, segment.start_ms - MeetingAttribution.FILL_TOLERANCE_MS);
                }
            }
            if (end - start - covered >= Math.max(MeetingAttribution.MIN_FILL_MS, MeetingAttribution.FILL_MIN_SHARE * (end - start))) {
                list_extra.push(candidate);
                for (const index of list_overlapping) {
                    set_replaced.add(index);
                }
            }
        }
        const list_kept = list_segments.filter((_segment, index) => !set_replaced.has(index));
        list_segments.splice(0, list_segments.length, ...list_kept);
        const extra_seconds = list_extra.reduce((total, segment) => total + (segment.end_ms - segment.start_ms) / 1000, 0);
        this.map_report["output_fill"] = {
            replaced_encoded_segments: set_replaced.size,
            seconds: MeetingStatistics.round(extra_seconds * 10) / 10,
            segments: list_extra.length,
            voiced_output_s: MeetingStatistics.round(voiced_output * 10) / 10,
            voiced_encoded_s: MeetingStatistics.round(voiced_encoded * 10) / 10,
            shift_ms: MeetingStatistics.round(shift_ms),
        };
        return list_extra;
    }

    /**
     * Who the meeting page showed as speaking: the selectors' marks when it
     * gave any, otherwise the tile class that best follows the speech the
     * detector found.
     *
     * @param list_dom - the recorder's page records (`dom.jsonl`)
     * @param list_tracks - the tracks speech was cut from
     * @param map_spans - where each of them holds speech
     * @returns the grid
     */
    speaking_grid(
        list_dom: readonly JsonObject[],
        list_tracks: readonly MeetingAudioTrack[],
        map_spans: ReadonlyMap<string, readonly SpeechSpan[]>,
    ): SpeakingGrid {
        if (list_tracks.length === 0) {
            return {
                list_moments: [],
                list_speaking: [],
                source: "none",
            };
        }
        const start = Math.min(...list_tracks.map((track) => track.start_epoch_ms));
        const end = Math.max(...list_tracks.map((track) => track.end_epoch_ms));
        const list_grid: number[] = [];
        for (let step = 0; start + step * MeetingAttribution.VOTE_GRID_MS < end; step += 1) {
            list_grid.push(start + step * MeetingAttribution.VOTE_GRID_MS);
        }
        const tiles = new TileHistory(list_dom);
        this.has_self_flag = tiles.set_self_tiles.size > 0;
        const list_marks: { wall_ms: number; set_names: Set<string> }[] = [];
        for (const record of list_dom) {
            if (JsonRead.string(record["type"]) !== "speaking") {
                continue;
            }
            const set_names = new Set<string>();
            for (const name of [...(JsonRead.array(record["list_speaking"]) ?? []), ...(JsonRead.array(record["list_active"]) ?? [])]) {
                if (typeof name === "string") {
                    set_names.add(name);
                }
            }
            list_marks.push({
                wall_ms: JsonRead.number(record["wall"]) ?? 0,
                set_names,
            });
        }
        if (list_marks.some((mark) => mark.set_names.size > 0)) {
            const list_speaking = MeetingAttribution.step_sets(list_grid, list_marks);
            const set_marked = new Set<string>();
            for (const set_names of list_speaking) {
                for (const name of set_names) {
                    set_marked.add(name);
                }
            }
            this.note_participants(tiles, set_marked);
            this.map_report["speaking_source"] = "selectors";
            return {
                list_moments: list_grid,
                list_speaking,
                source: "selectors",
            };
        }
        const list_speech = new Float64Array(list_grid.length);
        for (const track of list_tracks) {
            for (const span of map_spans.get(track.key) ?? []) {
                const low = MeetingStatistics.first_index_not_before(track.start_epoch_ms + span.start_seconds * 1000, list_grid);
                const high = MeetingStatistics.first_index_not_before(track.start_epoch_ms + span.end_seconds * 1000, list_grid);
                for (let index = low; index < Math.max(low, high); index += 1) {
                    list_speech[index] = 1;
                }
            }
        }
        let best_token: string | undefined;
        let best_score = MeetingAttribution.MIN_TOKEN_CORRELATION;
        const list_tokens = [...tiles.map_token_changes.keys()].sort(TileHistory.compare);
        for (const token of list_tokens) {
            const list_changes = tiles.map_token_changes.get(token) ?? [];
            if (list_changes.filter((change) => change.is_present).length < MeetingAttribution.MIN_TOKEN_TOGGLES) {
                continue;
            }
            const list_presence = TileHistory.presence(list_grid, list_changes);
            const list_any_tile = new Float64Array(list_grid.length);
            for (let column = 0; column < list_grid.length; column += 1) {
                list_any_tile[column] = list_presence.some((list_row) => list_row[column] === true) ? 1 : 0;
            }
            const score = MeetingStatistics.correlation(list_any_tile, list_speech);
            if (score !== undefined && score > best_score) {
                best_score = score;
                best_token = token;
            }
        }
        const list_best_changes = best_token === undefined ? undefined : tiles.map_token_changes.get(best_token);
        if (best_token === undefined || list_best_changes === undefined) {
            this.note_participants(tiles, new Set());
            this.map_report["speaking_source"] = "none";
            return {
                list_moments: list_grid,
                list_speaking: list_grid.map(() => new Set<string>()),
                source: "none",
            };
        }
        const list_tile_ids = [...new Set(list_best_changes.map((change) => change.tile_id))].sort(TileHistory.compare);
        const list_presence = TileHistory.presence(list_grid, list_best_changes, list_tile_ids);
        const list_speaking = list_grid.map((_moment, column) => {
            const set_names = new Set<string>();
            list_tile_ids.forEach((tile_id, offset) => {
                if (list_presence[offset]?.[column] === true) {
                    set_names.add(tiles.map_names.get(tile_id) ?? tile_id);
                }
            });
            return set_names;
        });
        const set_marked = new Set<string>();
        list_tile_ids.forEach((tile_id, offset) => {
            if (list_presence[offset]?.includes(true) === true) {
                set_marked.add(tiles.map_names.get(tile_id) ?? tile_id);
            }
        });
        this.note_participants(tiles, set_marked);
        const source = `tile token ${best_token} (r=${best_score.toFixed(2)})`;
        this.map_report["speaking_source"] = source;
        return {
            list_moments: list_grid,
            list_speaking,
            source,
        };
    }

    /**
     * When each caption block first appeared, with its speaker's name.
     *
     * @param list_dom - the recorder's page records
     * @returns the starts, in the order seen
     */
    static caption_starts(list_dom: readonly JsonObject[]): CaptionStart[] {
        const set_seen = new Set<string>();
        const list_starts: CaptionStart[] = [];
        for (const record of list_dom) {
            if (JsonRead.string(record["type"]) !== "captions") {
                continue;
            }
            for (const block of JsonRead.array(record["list_blocks"]) ?? []) {
                const list_parts = JsonRead.array(block);
                const name = JsonRead.string(list_parts?.[0]);
                if (list_parts === undefined || list_parts.length < 2 || name === undefined) {
                    continue;
                }
                const text = JsonRead.string(list_parts[1]) ?? "";
                const key = name + "\u{1F}" + [...text].slice(0, 20).join("");
                if (!set_seen.has(key)) {
                    set_seen.add(key);
                    list_starts.push({
                        wall_ms: JsonRead.number(record["wall"]) ?? 0,
                        name,
                    });
                }
            }
        }
        return list_starts;
    }

    /**
     * Name each speaker by the page's marks at the lag that agrees best, and
     * its captions.
     *
     * @param list_segments - the segments, keyed by speaker
     * @param grid - who the page showed speaking
     * @param list_captions - when each caption block began
     * @returns the speakers, by key
     */
    name_speakers(
        list_segments: readonly SpeechSegment[],
        grid: SpeakingGrid,
        list_captions: readonly CaptionStart[],
    ): Map<string, MeetingSpeaker> {
        let best_lag = 0;
        let map_best_votes = new Map<string, Map<string, number>>();
        let best_score = -1;
        for (let lag = 0; lag <= MeetingAttribution.MAX_PAGE_LAG_MS; lag += MeetingAttribution.VOTE_GRID_MS) {
            const map_votes = new Map<string, Map<string, number>>();
            for (const segment of list_segments) {
                const low = MeetingStatistics.first_index_not_before(segment.start_ms + lag, grid.list_moments);
                const high = Math.min(
                    MeetingStatistics.first_index_not_before(segment.end_ms + lag, grid.list_moments),
                    grid.list_moments.length,
                );
                for (let column = low; column < Math.max(low, high); column += 1) {
                    const list_names = [...(grid.list_speaking[column] ?? [])].filter((name) => !this.is_self(name));
                    const only = list_names[0];
                    if (list_names.length === 1 && only !== undefined) {
                        MeetingAttribution.add_vote(map_votes, segment.key, only, 1);
                    }
                }
            }
            let score = 0;
            for (const map_names of map_votes.values()) {
                score += Math.max(0, ...map_names.values());
            }
            if (score > best_score) {
                best_score = score;
                best_lag = lag;
                map_best_votes = map_votes;
            }
        }
        this.map_report["dom_lag_ms"] = best_lag;
        this.map_report["caption_blocks"] = list_captions.length;
        for (const caption of list_captions) {
            if (this.is_self(caption.name)) {
                continue;
            }
            for (const segment of list_segments) {
                if (
                    segment.start_ms <= caption.wall_ms - MeetingAttribution.CAPTION_WINDOW_AFTER_MS
                    && segment.end_ms >= caption.wall_ms - MeetingAttribution.CAPTION_WINDOW_BEFORE_MS
                ) {
                    MeetingAttribution.add_vote(map_best_votes, segment.key, caption.name, MeetingAttribution.CAPTION_WEIGHT);
                }
            }
        }
        const map_speakers = new Map<string, MeetingSpeaker>();
        const list_keys = [...new Set(list_segments.map((segment) => segment.key))].sort(TileHistory.compare);
        list_keys.forEach((key, index) => {
            const map_votes = map_best_votes.get(key) ?? new Map<string, number>();
            let total = 0;
            for (const value of map_votes.values()) {
                total += value;
            }
            let name: string | undefined;
            let top_name: string | undefined;
            let top_value = 0;
            for (const [candidate, value] of map_votes) {
                if (
                    top_name === undefined
                    || value > top_value
                    || (value === top_value && candidate < top_name)
                ) {
                    top_name = candidate;
                    top_value = value;
                }
            }
            if (top_name !== undefined && top_value >= MeetingAttribution.MIN_VOTES && top_value / total >= MeetingAttribution.MIN_SHARE) {
                name = top_name;
            }
            const list_top = [...map_votes.entries()]
                .sort((a, b) => (a[1] === b[1] ? TileHistory.compare(a[0], b[0]) : b[1] - a[1]))
                .slice(0, 5);
            map_speakers.set(key, {
                name: name ?? `Speaker ${index + 1}`,
                is_named: name !== undefined,
                is_inferred: false,
                map_votes: Object.fromEntries(list_top),
            });
        });
        this.infer_last_name(map_speakers);
        return map_speakers;
    }

    /**
     * With exactly one unnamed speaker by source and exactly one remote
     * participant left unmatched, they are the same person; the name is
     * marked inferred. Without the page marking its own tile, only
     * participants it ever marked speaking count.
     *
     * @param map_speakers - the speakers, changed in place
     */
    infer_last_name(map_speakers: Map<string, MeetingSpeaker>): void {
        const list_unnamed = [...map_speakers.entries()]
            .filter(([key, speaker]) => !speaker.is_named && key.startsWith("csrc:"))
            .map(([key]) => key);
        const set_taken = new Set([...map_speakers.values()].filter((speaker) => speaker.is_named).map((speaker) => speaker.name));
        const list_left = [...this.map_participants.entries()]
            .filter(([name, participant]) => !participant.is_self && !set_taken.has(name) && (this.has_self_flag || participant.is_marked))
            .map(([name]) => name)
            .sort(TileHistory.compare);
        this.map_report["unmatched_participants"] = list_left;
        const key = list_unnamed[0];
        const name = list_left[0];
        const speaker = key === undefined ? undefined : map_speakers.get(key);
        if (list_unnamed.length === 1 && list_left.length === 1 && speaker !== undefined && name !== undefined) {
            speaker.name = name;
            speaker.is_named = true;
            speaker.is_inferred = true;
        }
    }

    /**
     * Join consecutive pieces of one speaker on one track, and drop slivers.
     *
     * @param list_segments - the segments
     * @returns the merged segments, by start
     */
    static merge(list_segments: readonly SpeechSegment[]): SpeechSegment[] {
        const list_sorted = [...list_segments].sort((a, b) => {
            if (a.track === b.track) {
                return a.start_ms - b.start_ms;
            }
            return TileHistory.compare(a.track, b.track);
        });
        const list_merged: SpeechSegment[] = [];
        for (const segment of list_sorted) {
            const last = list_merged[list_merged.length - 1];
            if (
                last !== undefined
                && last.track === segment.track
                && last.key === segment.key
                && segment.start_ms - last.end_ms < MeetingAttribution.MERGE_GAP_MS
                && segment.end_ms - last.start_ms < MeetingAttribution.MAX_SEGMENT_MS
            ) {
                last.end_ms = segment.end_ms;
            } else {
                list_merged.push({ ...segment });
            }
        }
        return list_merged
            .filter((segment) => segment.end_ms - segment.start_ms >= MeetingAttribution.MIN_SEGMENT_MS)
            .sort((a, b) => a.start_ms - b.start_ms);
    }

    /**
     * Split or rename segments of a mixed recording where the page names
     * someone else long enough: the detector's spans run speakers' turns
     * together.
     *
     * @param list_segments - the segments, named
     * @param grid - who the page showed speaking
     * @returns the segments, split where the page's marks change
     */
    snap_to_indicator(list_segments: readonly SpeechSegment[], grid: SpeakingGrid): SpeechSegment[] {
        const lag = JsonRead.number(this.map_report["dom_lag_ms"]) ?? 0;
        const list_out: SpeechSegment[] = [];
        let changed = 0;
        for (const segment of list_segments) {
            const low = MeetingStatistics.first_index_not_before(segment.start_ms + lag, grid.list_moments);
            const high = Math.min(
                MeetingStatistics.first_index_not_before(segment.end_ms + lag, grid.list_moments),
                grid.list_moments.length,
            );
            const list_labels: (string | undefined)[] = [];
            for (let column = low; column < Math.max(low, high); column += 1) {
                const list_names = [...(grid.list_speaking[column] ?? [])].filter((name) => !this.is_self(name));
                list_labels.push(list_names.length === 1 ? list_names[0] : undefined);
            }
            if (!list_labels.some((label) => label !== undefined)) {
                list_out.push(segment);
                continue;
            }
            let list_runs: LabelRun<string>[] = [];
            MeetingAttribution.fill(list_labels).forEach((label, position) => {
                const moment = (grid.list_moments[low + position] ?? 0) - lag;
                const last = list_runs[list_runs.length - 1];
                if (last !== undefined && last.label === label) {
                    last.end_ms = moment + MeetingAttribution.VOTE_GRID_MS;
                } else {
                    list_runs.push({
                        label,
                        start_ms: moment,
                        end_ms: moment + MeetingAttribution.VOTE_GRID_MS,
                    });
                }
            });
            list_runs = MeetingAttribution.absorb_short_runs(list_runs, MeetingAttribution.MIN_SNAP_MS);
            const first_run = list_runs[0];
            const last_run = list_runs[list_runs.length - 1];
            if (first_run !== undefined) {
                first_run.start_ms = segment.start_ms;
            }
            if (last_run !== undefined) {
                last_run.end_ms = segment.end_ms;
            }
            for (const run of list_runs) {
                if (run.label !== segment.name) {
                    changed += 1;
                }
                list_out.push({
                    key: segment.key,
                    track: segment.track,
                    start_ms: run.start_ms,
                    end_ms: run.end_ms,
                    name: run.label,
                });
            }
        }
        this.map_report["snapped_to_indicator"] = changed;
        return list_out;
    }

    /**
     * Fill each missing label with the one before it, and those at the start
     * with the first one after.
     *
     * @param list_labels - the labels, undefined where missing
     * @returns the filled labels
     */
    static fill<Label>(list_labels: readonly (Label | undefined)[]): (Label | undefined)[] {
        const list_filled = [...list_labels];
        let last: Label | undefined;
        for (let index = 0; index < list_filled.length; index += 1) {
            if (list_filled[index] === undefined) {
                list_filled[index] = last;
            } else {
                last = list_filled[index];
            }
        }
        last = undefined;
        for (let index = list_filled.length - 1; index >= 0; index -= 1) {
            if (list_filled[index] === undefined) {
                list_filled[index] = last;
            } else {
                last = list_filled[index];
            }
        }
        return list_filled;
    }

    /**
     * Give each run shorter than a minimum to its neighbour, then join
     * neighbours with the same label.
     *
     * @param list_runs - the runs, in order
     * @param minimum_ms - the shortest run kept on its own
     * @returns the runs
     */
    static absorb_short_runs<Label>(list_runs: readonly LabelRun<Label>[], minimum_ms: number): LabelRun<Label>[] {
        const list_working = list_runs.map((run) => ({ ...run }));
        let is_changed = true;
        while (is_changed && list_working.length > 1) {
            is_changed = false;
            const position = list_working.findIndex((run) => run.end_ms - run.start_ms < minimum_ms);
            if (position < 0) {
                break;
            }
            const neighbour = list_working[position > 0 ? position - 1 : position + 1];
            const short = list_working[position];
            if (neighbour === undefined || short === undefined) {
                break;
            }
            neighbour.start_ms = Math.min(neighbour.start_ms, short.start_ms);
            neighbour.end_ms = Math.max(neighbour.end_ms, short.end_ms);
            list_working.splice(position, 1);
            is_changed = true;
        }
        const list_merged: LabelRun<Label>[] = [];
        for (const run of list_working) {
            const last = list_merged[list_merged.length - 1];
            if (last !== undefined && last.label === run.label) {
                last.end_ms = run.end_ms;
            } else {
                list_merged.push(run);
            }
        }
        return list_merged;
    }

    private note_participants(tiles: TileHistory, set_marked: ReadonlySet<string>): void {
        this.map_participants = new Map();
        for (const [tile_id, name] of tiles.map_names) {
            const is_self_tile = tiles.set_self_tiles.has(tile_id) || this.is_self(name);
            const previous = this.map_participants.get(name);
            this.map_participants.set(name, {
                is_self: is_self_tile || (previous?.is_self ?? false),
                is_marked: set_marked.has(name),
            });
        }
    }

    private static add_vote(
        map_votes: Map<string, Map<string, number>>,
        key: string,
        name: string,
        weight: number,
    ): void {
        const map_names = map_votes.get(key) ?? new Map<string, number>();
        map_names.set(name, (map_names.get(name) ?? 0) + weight);
        map_votes.set(key, map_names);
    }

    private static step_sets(
        list_grid: readonly number[],
        list_events: readonly { wall_ms: number; set_names: Set<string> }[],
    ): Set<string>[] {
        const list_sorted = [...list_events].sort((a, b) => a.wall_ms - b.wall_ms);
        const list_walls = list_sorted.map((event) => event.wall_ms);
        return list_grid.map((moment) => {
            const index = MeetingStatistics.last_index_not_after(moment, list_walls);
            return index >= 0 ? (list_sorted[index]?.set_names ?? new Set<string>()) : new Set<string>();
        });
    }
}

