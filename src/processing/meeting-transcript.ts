import type { JsonObject, JsonValue } from "@rollrook-ai/sdk";
import { JsonRead } from "./json-read.js";
import type { MeetingSpeaker } from "./meeting-attribution.js";
import { ProcessingError } from "./processing-error.js";

/** One line of a meeting's transcript: who said it, when, and what. */
export interface TranscriptLine {
    /** The speaker's key in the transcript's speakers. */
    speaker: string;
    name: string;
    /** Seconds from the transcript's origin. */
    start: number;
    end: number;
    start_epoch_ms: number;
    end_epoch_ms: number;
    text: string;
    language: string | undefined;
    language_reason: string | undefined;
    track: string;
}

/**
 * A speaker's turn in a meeting: what one speaker said in a row, from when
 * to when.
 */
export interface SpeakerTurn {
    name: string;
    start: number;
    end: number;
    list_texts: string[];
}

/** What a speech model read in one clip: the language, the text, and how sure it was. */
export interface WhisperReading {
    language: string | undefined;
    text: string;
    /** The mean log probability of its tokens. */
    log_probability: number;
    /** The mean probability of its tokens. */
    confidence: number;
}

/** The reading kept for a clip, with why. */
export interface LanguageChoiceResult {
    reading: WhisperReading;
    reason: string;
}

/**
 * Picks, per clip, between the model's own reading in the language it
 * detected and a reading as Chinese. A model told a language that is not
 * spoken writes that language anyway, translating Chinese speech into
 * English; so every clip is also read as Chinese, with a simplified-Chinese
 * prompt that keeps English words in English, and that reading wins when it
 * holds Chinese and scores better, or, when the detected reading is unsure,
 * scores nearly as well or is confident on its own. Nothing is translated.
 */
export class LanguageChoice {
    static readonly CHINESE = "zh";
    /** The prompt for a reading as Chinese: punctuation and simplified characters. */
    static readonly CHINESE_PROMPT = "以下是普通话的句子。";
    static readonly CHINESE_CONFIDENCE = 0.6;
    static readonly CHINESE_MARGIN = 0.1;
    static readonly AUTO_CONFIDENT = 0.75;
    /** The scores of a clip that could not be read. */
    static readonly UNREAD_LOG_PROBABILITY = -99;

    /**
     * The reading of a clip that could not be read.
     *
     * @param language - the language it was asked in, if any
     * @returns an empty reading that loses every choice
     */
    static unread(language: string | undefined): WhisperReading {
        return {
            language,
            text: "",
            log_probability: LanguageChoice.UNREAD_LOG_PROBABILITY,
            confidence: 0,
        };
    }

    /**
     * Choose between the detected reading and the Chinese one.
     *
     * @param auto - the reading in the language the model detected
     * @param chinese - the reading as Chinese
     * @returns the reading kept, with why
     */
    static choose(auto: WhisperReading, chinese: WhisperReading): LanguageChoiceResult {
        const has_han = /\p{Script=Han}/u.test(chinese.text);
        const detected = auto.language ?? "?";
        const scores = `(auto ${auto.log_probability.toFixed(2)}/${auto.confidence.toFixed(2)}, zh ${chinese.log_probability.toFixed(2)}/${chinese.confidence.toFixed(2)})`;
        const chosen_chinese: WhisperReading = {
            ...chinese,
            language: LanguageChoice.CHINESE,
        };
        if (auto.language === LanguageChoice.CHINESE) {
            return {
                reading: chosen_chinese,
                reason: `detected zh ${scores}`,
            };
        }
        if (
            has_han
            && (
                chinese.log_probability > auto.log_probability
                || (
                    auto.confidence < LanguageChoice.AUTO_CONFIDENT
                    && (
                        chinese.log_probability >= auto.log_probability - LanguageChoice.CHINESE_MARGIN
                        || chinese.confidence >= LanguageChoice.CHINESE_CONFIDENCE
                    )
                )
            )
        ) {
            return {
                reading: chosen_chinese,
                reason: `detected ${detected}, zh reading better ${scores}`,
            };
        }
        return {
            reading: auto,
            reason: `detected ${detected} ${scores}`,
        };
    }

    /**
     * Text without the model's bracketed noise tags, as `[BLANK_AUDIO]` or
     * `(music)`.
     *
     * @param text - the text read
     * @returns the text without them, trimmed
     */
    static without_noise_tags(text: string): string {
        return text.replace(/\[[A-Z_ ]+\]|\([^)]*music[^)]*\)/g, "").trim();
    }
}

/**
 * A meeting's transcript, kept as `transcript.json` in its folder beside a
 * Markdown copy, in the same JSON shape RollRook's native meetings wrote.
 */
export class MeetingTranscript {
    static readonly FILE_NAME = "transcript.json";
    static readonly MARKDOWN_FILE_NAME = "transcript.md";
    /** The longest pause, in seconds, between two of a speaker's lines that still keeps them one turn. */
    static readonly TURN_JOIN_PAUSE = 20;
    /** The mode of a transcript with nothing in it. */
    static readonly MODE_NONE = "none";
    private static readonly SECONDS_PER_HOUR = 3600;
    private static readonly SECONDS_PER_MINUTE = 60;

    /**
     * @param mode - how speakers were told apart: by contributing source, per track, from the page's
     *   output, or by the page's speaking marks over mixed sound; `none` when there was nothing
     * @param note - why there is nothing, when there is not
     * @param origin_epoch_ms - the epoch milliseconds the lines' seconds count from
     * @param map_speakers - the speakers, by key
     * @param list_lines - the lines, in order
     * @param map_report - what processing learned, for reading a poor transcript afterwards
     */
    constructor(
        public mode: string,
        public note: string | undefined,
        public origin_epoch_ms: number,
        public map_speakers: Record<string, MeetingSpeaker>,
        public list_lines: TranscriptLine[],
        public map_report: JsonObject,
    ) {}

    /**
     * A transcript with nothing in it, and why.
     *
     * @param note - why
     * @param map_report - what processing learned
     * @returns the empty transcript
     */
    static empty(note: string, map_report: JsonObject): MeetingTranscript {
        return new MeetingTranscript(
            MeetingTranscript.MODE_NONE,
            note,
            0,
            {},
            [],
            map_report,
        );
    }

    /** The names of those who spoke, in the order they first spoke. */
    get list_speaker_names(): string[] {
        const list_names: string[] = [];
        for (const line of this.list_lines) {
            if (!list_names.includes(line.name)) {
                list_names.push(line.name);
            }
        }
        return list_names;
    }

    /** How long each speaker spoke, in seconds, by name. */
    get map_speaking_seconds(): Map<string, number> {
        const map_seconds = new Map<string, number>();
        for (const line of this.list_lines) {
            map_seconds.set(line.name, (map_seconds.get(line.name) ?? 0) + line.end - line.start);
        }
        return map_seconds;
    }

    /** The speakers' turns: the lines each said in a row, joined while the pause between them is short. */
    get list_turns(): SpeakerTurn[] {
        const list_turns: SpeakerTurn[] = [];
        for (const line of this.list_lines) {
            const last = list_turns[list_turns.length - 1];
            if (
                last !== undefined
                && last.name === line.name
                && line.start - last.end < MeetingTranscript.TURN_JOIN_PAUSE
            ) {
                last.end = Math.max(last.end, line.end);
                last.list_texts.push(line.text);
            } else {
                list_turns.push({
                    name: line.name,
                    start: line.start,
                    end: line.end,
                    list_texts: [line.text],
                });
            }
        }
        return list_turns;
    }

    /**
     * The transcript as Markdown: a heading, then one paragraph per line
     * with its time and speaker.
     *
     * @param title - the meeting's title
     * @returns the Markdown
     */
    markdown(title: string): string {
        const list_parts = [`# ${title}`, ""];
        if (this.note !== undefined) {
            list_parts.push(`No transcript: ${this.note}`);
            list_parts.push("");
        }
        for (const line of this.list_lines) {
            list_parts.push(`**[${MeetingTranscript.clock(line.start)}] ${line.name}:** ${line.text}`);
            list_parts.push("");
        }
        return list_parts.join("\n");
    }

    /**
     * The transcript as plain lines, `[04:12] Name: text`, as the assistant
     * and the minutes' prompt read it.
     *
     * @returns one line per transcript line
     */
    plain_lines(): string[] {
        return this.list_lines.map((line) => `[${MeetingTranscript.clock(line.start)}] ${line.name}: ${line.text}`);
    }

    /**
     * @param seconds - seconds from the start
     * @returns "04:12" or "1:04:12"
     */
    static clock(seconds: number): string {
        const whole = Math.max(0, Math.trunc(seconds));
        const minutes = Math.trunc((whole % MeetingTranscript.SECONDS_PER_HOUR) / MeetingTranscript.SECONDS_PER_MINUTE);
        const rest = `${String(minutes).padStart(2, "0")}:${String(whole % MeetingTranscript.SECONDS_PER_MINUTE).padStart(2, "0")}`;
        return whole >= MeetingTranscript.SECONDS_PER_HOUR ? `${Math.trunc(whole / MeetingTranscript.SECONDS_PER_HOUR)}:${rest}` : rest;
    }

    /**
     * The transcript as `transcript.json` holds it: `mode`, `note`,
     * `origin_epoch_ms`, `speakers`, `segments`, `report`; absent values are
     * left out.
     *
     * @returns the JSON
     */
    to_json(): JsonObject {
        const map_speakers: JsonObject = {};
        for (const [key, speaker] of Object.entries(this.map_speakers)) {
            map_speakers[key] = {
                name: speaker.name,
                is_named: speaker.is_named,
                is_inferred: speaker.is_inferred,
                votes: { ...speaker.map_votes },
            };
        }
        const map_json: JsonObject = {
            mode: this.mode,
            origin_epoch_ms: this.origin_epoch_ms,
            speakers: map_speakers,
            segments: this.list_lines.map((line) => MeetingTranscript.line_json(line)),
            report: this.map_report,
        };
        if (this.note !== undefined) {
            map_json["note"] = this.note;
        }
        return map_json;
    }

    /**
     * Read a transcript from its JSON.
     *
     * @param value - the parsed `transcript.json`
     * @returns the transcript
     * @throws ProcessingError when it is not a transcript
     */
    static from_json(value: unknown): MeetingTranscript {
        const record = JsonRead.record(value);
        const mode = JsonRead.string(record?.["mode"]);
        const list_segments = JsonRead.array(record?.["segments"]);
        if (record === undefined || mode === undefined || list_segments === undefined) {
            throw new ProcessingError("transcript.json is not a transcript");
        }
        const map_speakers: Record<string, MeetingSpeaker> = {};
        for (const [key, speaker] of Object.entries(JsonRead.record(record["speakers"]) ?? {})) {
            const map_votes: Record<string, number> = {};
            for (const [name, count] of Object.entries(JsonRead.record(JsonRead.field(speaker, "votes")) ?? {})) {
                const votes = JsonRead.number(count);
                if (votes !== undefined) {
                    map_votes[name] = votes;
                }
            }
            map_speakers[key] = {
                name: JsonRead.string(JsonRead.field(speaker, "name")) ?? key,
                is_named: JsonRead.boolean(JsonRead.field(speaker, "is_named")) ?? false,
                is_inferred: JsonRead.boolean(JsonRead.field(speaker, "is_inferred")) ?? false,
                map_votes,
            };
        }
        const list_lines: TranscriptLine[] = [];
        for (const segment of list_segments) {
            const line = MeetingTranscript.line_from_json(segment);
            if (line !== undefined) {
                list_lines.push(line);
            }
        }
        return new MeetingTranscript(
            mode,
            JsonRead.string(record["note"]),
            JsonRead.number(record["origin_epoch_ms"]) ?? 0,
            map_speakers,
            list_lines,
            JsonRead.record(record["report"]) ?? {},
        );
    }

    private static line_json(line: TranscriptLine): JsonObject {
        const map_json: JsonObject = {
            speaker: line.speaker,
            name: line.name,
            start: line.start,
            end: line.end,
            start_epoch_ms: line.start_epoch_ms,
            end_epoch_ms: line.end_epoch_ms,
            text: line.text,
            track: line.track,
        };
        if (line.language !== undefined) {
            map_json["language"] = line.language;
        }
        if (line.language_reason !== undefined) {
            map_json["language_reason"] = line.language_reason;
        }
        return map_json;
    }

    private static line_from_json(value: JsonValue): TranscriptLine | undefined {
        const speaker = JsonRead.string(JsonRead.field(value, "speaker"));
        const name = JsonRead.string(JsonRead.field(value, "name"));
        const start = JsonRead.number(JsonRead.field(value, "start"));
        const end = JsonRead.number(JsonRead.field(value, "end"));
        const text = JsonRead.string(JsonRead.field(value, "text"));
        if (
            speaker === undefined
            || name === undefined
            || start === undefined
            || end === undefined
            || text === undefined
        ) {
            return undefined;
        }
        return {
            speaker,
            name,
            start,
            end,
            start_epoch_ms: JsonRead.number(JsonRead.field(value, "start_epoch_ms")) ?? start * 1000,
            end_epoch_ms: JsonRead.number(JsonRead.field(value, "end_epoch_ms")) ?? end * 1000,
            text,
            language: JsonRead.string(JsonRead.field(value, "language")),
            language_reason: JsonRead.string(JsonRead.field(value, "language_reason")),
            track: JsonRead.string(JsonRead.field(value, "track")) ?? "",
        };
    }
}
