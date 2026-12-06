import type { JsonObject, JsonValue } from "@rollrook-ai/sdk";
import { JsonRead } from "./json-read.js";
import { MeetingAttribution } from "./meeting-attribution.js";
import type { MeetingSpeaker, SpeechSegment, SpeechSpan } from "./meeting-attribution.js";
import { MeetingAudioReader, MeetingAudioTrack, MeetingStatistics } from "./meeting-audio.js";
import { MeetingFiles } from "./meeting-files.js";
import type { MeetingEventFile } from "./meeting-files.js";
import { LanguageChoice, MeetingTranscript } from "./meeting-transcript.js";
import type { LanguageChoiceResult, TranscriptLine } from "./meeting-transcript.js";
import { SdkProcessingIo } from "./processing-io.js";
import type { ProcessingIo } from "./processing-io.js";
import { WaveFile } from "./wave-file.js";

/** The service a meeting was held on. */
export type MeetingPlatform = "meet" | "zoom";

/** Where processing stands, for a progress line. */
export interface ProcessingProgress {
    step: "reading" | "detecting" | "transcribing" | "writing";
    done: number;
    total: number;
}

/** What processing one meeting needs. */
export interface MeetingProcessorOptions {
    /** The meeting's folder, relative to the plugin's data folder (`recordings/<id>`). */
    folder: string;
    platform: MeetingPlatform;
    /** The secretary's name, whose own tile and captions are never a speaker. */
    secretary_name: string;
    /** The meeting's title, the Markdown copy's heading. */
    title: string;
    /** The speech model; the user's default when left out. */
    model_id?: string;
    /** The name of the model runs, so `models.cancel` stops them. */
    job_id?: string;
    on_progress?: (progress: ProcessingProgress) => void;
    /** How files and models are reached; the SDK's when left out. */
    io?: ProcessingIo;
}

/**
 * Turns a recorded meeting's folder into its transcript, as the prototype's
 * processing did: the tracks are read back, speech is found in each with the
 * voice activity model, cut and given to speakers by the contributing
 * sources each stream carried (or, for sound that mixes everyone with no
 * sources, by the page's speaking marks), named by those marks and the
 * captions, and each piece read by the speech model in the language it is
 * spoken in. Writes `transcript.json` and `transcript.md`.
 */
export class MeetingProcessor {
    /** The audio kept around each clip, so words are not cut. */
    static readonly PAD_MS = 200;
    /** The key of the mix of several output recordings. */
    static readonly MIX_KEY = "mix";
    /** The folder of clips handed to the speech model, removed once read. */
    static readonly CLIPS_FOLDER_NAME = "segments";
    /** The voice activity model's tuning: speech shorter than this is ignored. */
    static readonly MIN_SPEECH_MS = 200;
    /** Silences shorter than this do not split speech. */
    static readonly MIN_SILENCE_MS = 250;
    private static readonly JSON_INDENT = 2;
    private static readonly CLIP_NAME_DIGITS = 4;

    private readonly io: ProcessingIo;
    private readonly attribution: MeetingAttribution;
    private vad_count = 0;

    private constructor(private readonly options: MeetingProcessorOptions) {
        this.io = options.io ?? new SdkProcessingIo(options.model_id, options.job_id);
        this.attribution = new MeetingAttribution(options.secretary_name);
    }

    /**
     * Process a meeting and write its transcript.
     *
     * @param options - the meeting and how to reach its files
     * @returns the transcript
     * @throws whatever the models or files throw, as a missing model or a cancelled run
     */
    static async run(options: MeetingProcessorOptions): Promise<MeetingTranscript> {
        const processor = new MeetingProcessor(options);
        const transcript = await processor.transcribe();
        await processor.write(transcript);
        return transcript;
    }

    /**
     * A transcript as `transcript.json` is written: keys sorted, indented.
     *
     * @param value - the JSON
     * @returns the text
     */
    static json_text(value: JsonValue): string {
        return JSON.stringify(MeetingProcessor.sorted(value), null, MeetingProcessor.JSON_INDENT);
    }

    private path(name: string): string {
        return MeetingFiles.join(this.options.folder, name);
    }

    private progress(step: ProcessingProgress["step"], done: number, total: number): void {
        this.options.on_progress?.({
            step,
            done,
            total,
        });
    }

    private async records(file: MeetingEventFile): Promise<JsonObject[]> {
        const text = await this.io.files.read_text(this.path(MeetingFiles.file_name(file)));
        return text === undefined ? [] : JsonRead.lines(text);
    }

    private async read_tracks(): Promise<Map<string, MeetingAudioTrack>> {
        const list_index = await this.records("pcm-index");
        const list_files = MeetingAudioReader.list_track_files(list_index);
        const map_files = new Map<string, Uint8Array>();
        for (const [position, file] of list_files.entries()) {
            this.progress("reading", position, list_files.length);
            const bytes = await this.io.files.read_bytes(this.path(file));
            if (bytes !== undefined) {
                map_files.set(file, bytes);
            }
        }
        return MeetingAudioReader.tracks(list_index, map_files);
    }

    private async transcribe(): Promise<MeetingTranscript> {
        const attribution = this.attribution;
        const map_tracks = await this.read_tracks();
        if (map_tracks.size === 0) {
            return MeetingTranscript.empty("no audio was recorded", attribution.map_report);
        }
        MeetingAudioReader.attach_sources(await this.records("sources"), map_tracks);
        const list_frames = MeetingAudioReader.attach_encoded(await this.records("encoded"), map_tracks);
        const map_track_report: JsonObject = {};
        for (const [key, track] of map_tracks) {
            map_track_report[key] = {
                kind: track.kind,
                seconds: MeetingStatistics.round((track.list_samples.length / MeetingAudioTrack.SAMPLE_RATE) * 10) / 10,
                has_csrc: track.has_sources,
                peak: MeetingStatistics.round(track.peak * 1000) / 1000,
            };
        }
        attribution.note("tracks", map_track_report);
        const list_audible = [...map_tracks.values()]
            .filter((track) => track.peak > MeetingAttribution.AUDIBLE_PEAK)
            .sort((a, b) => MeetingProcessor.compare(a.key, b.key));
        const list_encoded = list_audible.filter((track) => track.kind === "encoded");
        const list_receivers = list_audible.filter((track) => track.kind === "receiver");
        const list_outputs = list_audible.filter((track) => track.kind === "output");
        const list_streams = list_encoded.length === 0 ? list_receivers : list_encoded;
        if (list_streams.length === 0 && list_outputs.length === 0) {
            return MeetingTranscript.empty("every recorded track is silent", attribution.map_report);
        }
        try {
            return await this.attribute_and_read({
                map_tracks,
                list_frames,
                list_streams,
                list_encoded,
                list_outputs,
            });
        } finally {
            await this.io.files.delete(this.path(MeetingProcessor.CLIPS_FOLDER_NAME));
        }
    }

    private async attribute_and_read(tracks: {
        map_tracks: Map<string, MeetingAudioTrack>;
        list_frames: ReturnType<typeof MeetingAudioReader.attach_encoded>;
        list_streams: MeetingAudioTrack[];
        list_encoded: MeetingAudioTrack[];
        list_outputs: MeetingAudioTrack[];
    }): Promise<MeetingTranscript> {
        const attribution = this.attribution;
        const { map_tracks, list_frames, list_streams, list_encoded, list_outputs } = tracks;
        const map_spans = new Map<string, SpeechSpan[]>();
        let list_segments: SpeechSegment[] = [];
        let list_speaking_tracks: MeetingAudioTrack[];
        let mode: string;
        const has_sources = list_streams.some((track) => track.has_sources);
        if (list_streams.length > 0 && (has_sources || this.options.platform === "meet")) {
            mode = (has_sources ? "csrc" : "per-track") + (list_encoded.length === 0 ? "" : "-encoded");
            for (const [position, stream] of list_streams.entries()) {
                this.progress("detecting", position, list_streams.length);
                attribution.estimate_delay(stream);
                const list_spans = await this.spans(stream.list_samples);
                map_spans.set(stream.key, list_spans);
                list_segments.push(...attribution.segments_by_source(stream, list_spans));
                map_tracks.set(stream.key, stream);
            }
            list_speaking_tracks = list_streams;
            const first_output = list_outputs[0];
            if (list_encoded.length > 0 && first_output !== undefined) {
                const mix = list_outputs.length === 1 ? first_output.copy() : MeetingAudioTrack.mix(list_outputs, MeetingProcessor.MIX_KEY);
                mix.list_timeline = MeetingAttribution.mix_timeline(list_frames);
                mix.has_sources = mix.list_timeline.some((moment) => moment.map_levels.size > 0);
                if (mix.has_sources) {
                    attribution.estimate_delay(mix);
                    const list_spans = await this.spans(mix.list_samples);
                    const list_candidates = attribution.segments_by_source(mix, list_spans);
                    const list_extra = attribution.fill_from_output(
                        list_segments,
                        mix,
                        list_candidates,
                        list_streams.map((stream) => stream.delay_ms),
                    );
                    list_segments.push(...list_extra);
                    map_tracks.set(mix.key, mix);
                    if (list_extra.length > 0) {
                        mode += "+output";
                    }
                } else {
                    attribution.note("output_fill", {
                        seconds: 0,
                        note: "no CSRC timeline",
                    });
                }
            }
        } else {
            const list_sources = list_streams.length === 0 ? list_outputs : list_streams;
            const only = list_sources[0];
            const mix = list_sources.length === 1 && only !== undefined ? only.copy() : MeetingAudioTrack.mix(list_sources, MeetingProcessor.MIX_KEY);
            const list_timeline = MeetingAttribution.mix_timeline(list_frames);
            let list_spans: SpeechSpan[];
            this.progress("detecting", 0, 1);
            if (list_timeline.some((moment) => moment.map_levels.size > 0)) {
                mode = "mix-csrc";
                mix.list_timeline = list_timeline;
                mix.has_sources = true;
                attribution.estimate_delay(mix);
                list_spans = await this.spans(mix.list_samples);
                list_segments = attribution.segments_by_source(mix, list_spans);
            } else {
                mode = "indicator";
                list_spans = await this.spans(mix.list_samples);
                list_segments = list_spans.map((span) => ({
                    key: MeetingAttribution.track_speaker_key(mix.key),
                    track: mix.key,
                    start_ms: mix.start_epoch_ms + span.start_seconds * 1000,
                    end_ms: mix.start_epoch_ms + span.end_seconds * 1000,
                }));
            }
            map_spans.set(mix.key, list_spans);
            map_tracks.set(mix.key, mix);
            list_speaking_tracks = [mix];
        }
        attribution.note("mode", mode);
        if (list_segments.length === 0) {
            return MeetingTranscript.empty("no speech found in the recorded audio", attribution.map_report);
        }
        const list_dom = await this.records("dom");
        const grid = attribution.speaking_grid(list_dom, list_speaking_tracks, map_spans);
        const map_speakers = attribution.name_speakers(list_segments, grid, MeetingAttribution.caption_starts(list_dom));
        list_segments = MeetingAttribution.merge(list_segments);
        for (const segment of list_segments) {
            segment.name = map_speakers.get(segment.key)?.name;
        }
        if (mode === "indicator") {
            list_segments = attribution.snap_to_indicator(list_segments, grid);
        }
        const map_choices = await this.read(list_segments, map_tracks);
        const origin = Math.min(...[...map_tracks.values()].map((track) => track.start_epoch_ms));
        const list_lines: TranscriptLine[] = [];
        list_segments.forEach((segment, index) => {
            const choice = map_choices.get(index);
            if (choice === undefined || choice.reading.text.length === 0) {
                return;
            }
            list_lines.push({
                speaker: segment.key,
                name: segment.name ?? map_speakers.get(segment.key)?.name ?? "Speaker",
                start: MeetingStatistics.round((segment.start_ms - origin) / 10) / 100,
                end: MeetingStatistics.round((segment.end_ms - origin) / 10) / 100,
                start_epoch_ms: MeetingStatistics.round(segment.start_ms),
                end_epoch_ms: MeetingStatistics.round(segment.end_ms),
                text: choice.reading.text,
                language: choice.reading.language,
                language_reason: choice.reason,
                track: segment.track,
            });
        });
        const map_speaker_record: Record<string, MeetingSpeaker> = Object.fromEntries(map_speakers);
        return new MeetingTranscript(
            mode,
            undefined,
            origin,
            map_speaker_record,
            list_lines,
            attribution.map_report,
        );
    }

    /** Where speech is in a track, through a WAV in the clips folder. */
    private async spans(list_samples: Float32Array): Promise<SpeechSpan[]> {
        this.vad_count += 1;
        const audio = this.path(`${MeetingProcessor.CLIPS_FOLDER_NAME}/vad-${this.vad_count}.wav`);
        await this.io.files.write_bytes(audio, MeetingProcessor.wave(list_samples));
        try {
            return await this.io.models.detect_speech(audio, MeetingProcessor.MIN_SPEECH_MS, MeetingProcessor.MIN_SILENCE_MS);
        } finally {
            await this.io.files.delete(audio);
        }
    }

    /**
     * Read every segment twice, in the language the model detects and as
     * Chinese, and keep the better reading of each.
     */
    private async read(
        list_segments: readonly SpeechSegment[],
        map_tracks: ReadonlyMap<string, MeetingAudioTrack>,
    ): Promise<Map<number, LanguageChoiceResult>> {
        const map_clips = new Map<number, string>();
        for (const [index, segment] of list_segments.entries()) {
            const track = map_tracks.get(segment.track);
            if (track === undefined) {
                continue;
            }
            const low = Math.max(0, track.index_at(segment.start_ms - MeetingProcessor.PAD_MS));
            const high = Math.min(track.list_samples.length, track.index_at(segment.end_ms + MeetingProcessor.PAD_MS));
            if (high <= low) {
                continue;
            }
            const clip = this.path(`${MeetingProcessor.CLIPS_FOLDER_NAME}/${String(index).padStart(MeetingProcessor.CLIP_NAME_DIGITS, "0")}.wav`);
            await this.io.files.write_bytes(clip, MeetingProcessor.wave(track.list_samples.subarray(low, high)));
            map_clips.set(index, clip);
        }
        const list_clips = [...map_clips.keys()]
            .sort((a, b) => a - b)
            .map((index) => map_clips.get(index) ?? "");
        this.progress("transcribing", 0, 2);
        const map_auto = await this.io.models.transcribe({
            list_paths: list_clips,
            language: "auto",
        });
        this.progress("transcribing", 1, 2);
        const map_chinese = await this.io.models.transcribe({
            list_paths: list_clips,
            language: LanguageChoice.CHINESE,
            prompt: LanguageChoice.CHINESE_PROMPT,
            script: "simplified",
        });
        this.progress("transcribing", 2, 2);
        const map_choices = new Map<number, LanguageChoiceResult>();
        const map_counts: JsonObject = {};
        for (const [index, clip] of map_clips) {
            const auto = map_auto.get(clip);
            const chinese = map_chinese.get(clip);
            const choice = LanguageChoice.choose(
                auto === undefined ? LanguageChoice.unread(undefined) : { ...auto, text: LanguageChoice.without_noise_tags(auto.text) },
                chinese === undefined
                    ? LanguageChoice.unread(LanguageChoice.CHINESE)
                    : { ...chinese, text: LanguageChoice.without_noise_tags(chinese.text) },
            );
            map_choices.set(index, choice);
            const reason = choice.reason.split(" (")[0] ?? choice.reason;
            map_counts[reason] = (JsonRead.number(map_counts[reason]) ?? 0) + 1;
        }
        this.attribution.note("language_choice", map_counts);
        return map_choices;
    }

    private async write(transcript: MeetingTranscript): Promise<void> {
        this.progress("writing", 0, 1);
        await this.io.files.write_text(this.path(MeetingTranscript.FILE_NAME), MeetingProcessor.json_text(transcript.to_json()));
        await this.io.files.write_text(this.path(MeetingTranscript.MARKDOWN_FILE_NAME), transcript.markdown(this.options.title));
        this.progress("writing", 1, 1);
    }

    private static wave(list_samples: Float32Array): Uint8Array {
        return WaveFile.bytes(list_samples);
    }

    private static compare(a: string, b: string): number {
        if (a === b) {
            return 0;
        }
        return a < b ? -1 : 1;
    }

    private static sorted(value: JsonValue): JsonValue {
        if (Array.isArray(value)) {
            return value.map((item) => MeetingProcessor.sorted(item));
        }
        const record = JsonRead.record(value);
        if (record === undefined) {
            return value;
        }
        const map_sorted: JsonObject = {};
        for (const key of Object.keys(record).sort(MeetingProcessor.compare)) {
            const item = record[key];
            if (item !== undefined) {
                map_sorted[key] = MeetingProcessor.sorted(item);
            }
        }
        return map_sorted;
    }
}
