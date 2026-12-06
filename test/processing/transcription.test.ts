import { describe, expect, it } from "vitest";
import { MeetingAttribution } from "../../src/processing/meeting-attribution.js";
import { MeetingAudioReader } from "../../src/processing/meeting-audio.js";
import { MeetingSummary } from "../../src/processing/meeting-summary.js";
import { LanguageChoice, MeetingTranscript } from "../../src/processing/meeting-transcript.js";
import type { TranscriptLine, WhisperReading } from "../../src/processing/meeting-transcript.js";
import { WaveFile } from "../../src/processing/wave-file.js";

function reading(text: string, language: string | undefined, log_probability: number, confidence: number): WhisperReading {
    return { language, text, log_probability, confidence };
}

function line(name: string, start: number, end: number, text: string, language = "en"): TranscriptLine {
    return {
        speaker: name,
        name,
        start,
        end,
        start_epoch_ms: start * 1000,
        end_epoch_ms: end * 1000,
        text,
        language,
        language_reason: undefined,
        track: "mix",
    };
}

function transcript(list_lines: TranscriptLine[]): MeetingTranscript {
    return new MeetingTranscript("indicator", undefined, 0, {}, list_lines, {});
}

describe("LanguageChoice", () => {
    it("keeps the Chinese reading when Chinese is detected", () => {
        const choice = LanguageChoice.choose(
            reading("你好", "zh", -0.5, 0.8),
            reading("你好。", "zh", -0.4, 0.85),
        );
        expect(choice.reading.text).toBe("你好。");
        expect(choice.reading.language).toBe("zh");
    });

    it("never translates confident English", () => {
        const choice = LanguageChoice.choose(
            reading("Let's ship it today.", "en", -0.2, 0.9),
            reading("我们今天发布吧。", "zh", -0.6, 0.5),
        );
        expect(choice.reading.text).toBe("Let's ship it today.");
        expect(choice.reading.language).toBe("en");
    });

    it("reads Chinese speech the model called English as Chinese", () => {
        const choice = LanguageChoice.choose(
            reading("We will discuss the budget.", "en", -0.9, 0.55),
            reading("我们讨论一下预算。", "zh", -0.95, 0.62),
        );
        expect(choice.reading.language).toBe("zh");
        expect(choice.reading.text).toBe("我们讨论一下预算。");
        expect(choice.reason.startsWith("detected en, zh reading better")).toBe(true);
    });

    it("lets a Chinese reading without Han characters lose", () => {
        const choice = LanguageChoice.choose(
            reading("OK.", "en", -1.2, 0.4),
            reading("OK.", "zh", -0.3, 0.9),
        );
        expect(choice.reading.language).toBe("en");
    });

    it("drops noise tags", () => {
        expect(LanguageChoice.without_noise_tags("[BLANK_AUDIO] hello (soft music) there")).toContain("hello");
        expect(LanguageChoice.without_noise_tags("[MUSIC] hi")).not.toContain("MUSIC");
        expect(LanguageChoice.without_noise_tags("[sic] stays")).toBe("[sic] stays");
    });

    it("gives an unread clip scores that lose", () => {
        const choice = LanguageChoice.choose(LanguageChoice.unread(undefined), reading("你好", "zh", -0.5, 0.7));
        expect(choice.reading.text).toBe("你好");
    });
});

describe("MeetingAudioReader.infrastructure_sources", () => {
    it("takes sources heard only beside others as infrastructure", () => {
        const set_infrastructure = MeetingAudioReader.infrastructure_sources([
            [1, 9],
            [2, 9],
            [1],
            [2],
            [3, 9],
            [3],
        ]);
        expect([...set_infrastructure]).toEqual([9]);
    });
});

describe("MeetingAttribution runs", () => {
    it("merges pieces of one speaker and drops slivers", () => {
        const list_merged = MeetingAttribution.merge([
            { key: "a", track: "mix", start_ms: 0, end_ms: 1000 },
            { key: "a", track: "mix", start_ms: 1400, end_ms: 2500 },
            { key: "b", track: "mix", start_ms: 3000, end_ms: 3100 },
            { key: "b", track: "mix", start_ms: 5000, end_ms: 6000 },
        ]);
        expect(list_merged.map((segment) => segment.key)).toEqual(["a", "b"]);
        expect(list_merged[0]?.end_ms).toBe(2500);
    });

    it("fills missing labels from their neighbours", () => {
        expect(MeetingAttribution.fill([undefined, "a", undefined, "b", undefined])).toEqual(["a", "a", "a", "b", "b"]);
        expect(MeetingAttribution.fill<string>([undefined, undefined])).toEqual([undefined, undefined]);
    });

    it("gives short runs to their neighbour", () => {
        const list_runs = MeetingAttribution.absorb_short_runs(
            [
                { label: "a", start_ms: 0, end_ms: 2000 },
                { label: "b", start_ms: 2000, end_ms: 2200 },
                { label: "a", start_ms: 2200, end_ms: 4000 },
            ],
            500,
        );
        expect(list_runs).toEqual([{ label: "a", start_ms: 0, end_ms: 4000 }]);
    });
});

describe("MeetingTranscript", () => {
    it("joins lines of one speaker in a row into one turn", () => {
        const meeting = transcript([
            line("Ann", 0, 4, "Hello."),
            line("Ann", 5, 8, "Shall we start?"),
            line("Bo", 9, 12, "Yes."),
            line("Ann", 13, 15, "Good."),
            line("Ann", 60, 62, "One more thing."),
        ]);
        const list_turns = meeting.list_turns;
        expect(list_turns.map((turn) => turn.name)).toEqual(["Ann", "Bo", "Ann", "Ann"]);
        expect(list_turns[0]?.list_texts).toEqual(["Hello.", "Shall we start?"]);
        expect(list_turns[0]?.end).toBe(8);
        expect(meeting.map_speaking_seconds.get("Ann")).toBe(11);
        expect(meeting.list_speaker_names).toEqual(["Ann", "Bo"]);
    });

    it("tells time as minutes or hours", () => {
        expect(MeetingTranscript.clock(252.9)).toBe("04:12");
        expect(MeetingTranscript.clock(3852)).toBe("1:04:12");
        expect(MeetingTranscript.clock(-3)).toBe("00:00");
    });

    it("writes Markdown with times and names, and a note when empty", () => {
        expect(transcript([line("Ann", 61, 62, "Hi")]).markdown("Sync")).toBe("# Sync\n\n**[01:01] Ann:** Hi\n");
        expect(MeetingTranscript.empty("no audio was recorded", {}).markdown("Sync")).toContain("No transcript: no audio was recorded");
    });

    it("keeps the native JSON keys and reads them back", () => {
        const meeting = new MeetingTranscript(
            "csrc-encoded",
            undefined,
            1000,
            { "csrc:1": { name: "Ann", is_named: true, is_inferred: false, map_votes: { Ann: 12 } } },
            [line("Ann", 0, 1, "Hi")],
            { mode: "csrc-encoded" },
        );
        const json = meeting.to_json();
        expect(Object.keys(json).sort()).toEqual(["mode", "origin_epoch_ms", "report", "segments", "speakers"]);
        expect(json["speakers"]).toEqual({ "csrc:1": { name: "Ann", is_named: true, is_inferred: false, votes: { Ann: 12 } } });
        const list_segments = json["segments"];
        expect(Array.isArray(list_segments) ? Object.keys(list_segments[0] as object).sort() : []).toEqual([
            "end",
            "end_epoch_ms",
            "language",
            "name",
            "speaker",
            "start",
            "start_epoch_ms",
            "text",
            "track",
        ]);
        expect(MeetingTranscript.from_json(JSON.parse(JSON.stringify(json)))).toEqual(meeting);
        expect(MeetingTranscript.empty("nothing", {}).to_json()["note"]).toBe("nothing");
    });
});

describe("MeetingSummary", () => {
    it("reads minutes from a fenced answer", () => {
        const answer = [
            "Here are the minutes:",
            "```json",
            "{\"overview\": \"The team chose a launch date.\",",
            " \"questions\": [{\"question\": \"When to launch?\", \"discussion\": \"Ann wanted May.\", \"conclusion\": \"May 3\"}, {\"discussion\": \"no question\"}],",
            " \"happened\": [\"Ann opened\", \"Bo agreed\"],",
            " \"conclusions\": [\"Launch on May 3\"],",
            " \"actions\": [{\"owner\": \"Bo\", \"item\": \"Book the room\", \"due\": null}]}",
            "```",
        ].join("\n");
        const summary = MeetingSummary.parse(answer, "1970-01-01T00:00:00Z");
        expect(summary?.overview).toBe("The team chose a launch date.");
        expect(summary?.list_topics.map((topic) => topic.question)).toEqual(["When to launch?"]);
        expect(summary?.list_events.length).toBe(2);
        expect(summary?.list_actions).toEqual([{ owner: "Bo", item: "Book the room", due: undefined }]);
        expect(summary?.has_structure).toBe(true);
        expect(MeetingSummary.parse("I cannot help with that.", "now")).toBeUndefined();
        expect(MeetingSummary.parse("{\"overview\": \"\"}", "now")).toBeUndefined();
    });

    it("asks in the meeting's language and fits the limit", () => {
        const list_lines = Array.from({ length: 4000 }, (_unused, index) => line("Ann", index, index + 1, "话".repeat(60), "zh"));
        const prompt = MeetingSummary.prompt("Weekly", "Monday", transcript(list_lines));
        expect(prompt).toContain("Simplified Chinese");
        expect([...prompt].length).toBeLessThan(MeetingSummary.PROMPT_TRANSCRIPT_LIMIT + 4000);
        const english = MeetingSummary.prompt("Weekly", "Monday", transcript([line("Ann", 0, 1, "Hi")]));
        expect(english).toContain("Write in English");
        expect(english).toContain("[00:00] Ann: Hi");
    });

    it("keeps summary.json's keys and reads them back", () => {
        const summary = MeetingSummary.parse("{\"overview\": \"Short.\", \"actions\": [{\"owner\": \"Bo\", \"item\": \"Write\", \"due\": \"Friday\"}]}", "2026-12-06T10:00:00Z");
        const json = summary?.to_json() ?? {};
        expect(Object.keys(json).sort()).toEqual(["actions", "conclusions", "happened", "overview", "questions", "written_at"]);
        expect(MeetingSummary.from_json(json)).toEqual(summary);
        expect(MeetingSummary.timestamp(new Date(Date.UTC(2026, 11, 6, 10, 0, 0, 500)))).toBe("2026-12-06T10:00:00Z");
    });
});

describe("WaveFile", () => {
    it("holds 16-bit mono at 16 kHz", () => {
        const bytes = WaveFile.bytes(new Float32Array([0, 1, -1, 0.5]));
        const view = new DataView(bytes.buffer);
        expect(bytes.length).toBe(44 + 8);
        expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("RIFF");
        expect(new TextDecoder().decode(bytes.slice(8, 12))).toBe("WAVE");
        expect(view.getUint32(24, true)).toBe(16_000);
        expect(view.getInt16(46, true)).toBe(32_767);
        expect(view.getInt16(48, true)).toBeLessThanOrEqual(-32_767);
    });
});
