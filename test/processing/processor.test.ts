import type { JsonObject } from "@rollrook-ai/sdk";
import { describe, expect, it } from "vitest";
import { MeetingAttribution, TileHistory } from "../../src/processing/meeting-attribution.js";
import { MeetingAudioReader, MeetingAudioTrack, MeetingStatistics } from "../../src/processing/meeting-audio.js";
import { MeetingFiles } from "../../src/processing/meeting-files.js";
import { MeetingProcessor } from "../../src/processing/meeting-processor.js";
import { MeetingTranscript } from "../../src/processing/meeting-transcript.js";
import { FakeIo } from "./fake-io.js";
import { MeetingFixture } from "./meeting-fixture.js";

function samples(list_values: number[]): Uint8Array {
    const bytes = new Uint8Array(list_values.length * 2);
    const view = new DataView(bytes.buffer);
    list_values.forEach((value, index) => view.setInt16(index * 2, value, true));
    return bytes;
}

describe("MeetingAudioReader.tracks", () => {
    it("places each chunk by the frame it began at and dates the track", () => {
        const map_files = new Map([["tracks/a.s16", samples([100, 200, 300, 400, 500, 600])]]);
        const map_tracks = MeetingAudioReader.tracks(
            [
                { track: "a", file: "tracks/a.s16", offset: 0, bytes: 4, first_frame: 16_000, origin: 1000, performance_time: 0, context_time: 0 },
                { track: "a", file: "tracks/a.s16", offset: 4, bytes: 8, first_frame: 16_004, origin: 1000, performance_time: 0, context_time: 0, pc: "element" },
            ],
            map_files,
        );
        const track = map_tracks.get("a");
        expect(track?.kind).toBe("receiver");
        expect(Array.from(track?.list_samples ?? []).map((value) => Math.round(value * 32_768))).toEqual([100, 200, 0, 0, 300, 400, 500, 600]);
        expect(track?.start_epoch_ms).toBe(2000);
        expect(MeetingAudioReader.list_track_files([{ track: "a", file: "tracks/a.s16" }, { track: "a", file: "x" }])).toEqual(["tracks/a.s16"]);
    });

    it("attaches sources once per stamp and encoded frames without marker sources", () => {
        const track = new MeetingAudioTrack("enc-7", new Float32Array(16), 0, "encoded");
        const receiver = new MeetingAudioTrack("r1", new Float32Array(16), 0, "receiver");
        const map_tracks = new Map([["enc-7", track], ["r1", receiver]]);
        MeetingAudioReader.attach_sources(
            [
                { list_samples: [{ track: "r1", ssrc: [{ timestamp: 10, audioLevel: 0.2 }], csrc: [{ source: 4, timestamp: 10.5, audioLevel: 0.3 }, { source: 5, timestamp: 12 }] }] },
                { list_samples: [{ track: "r1", ssrc: [{ timestamp: 10, audioLevel: 0.2 }], csrc: [] }] },
            ],
            map_tracks,
        );
        expect(receiver.has_sources).toBe(true);
        expect(receiver.list_timeline.length).toBe(1);
        expect([...(receiver.list_timeline[0]?.map_levels ?? new Map())]).toEqual([[4, 0.3]]);
        const list_frames = MeetingAudioReader.attach_encoded(
            [{ list_frames: [[20, 7, [1, 9], 100, 0.4], [10, 8, [2, 9], 100, null], [30, 7, [1], 100, 0.2], [40, 8, [2], 0, 0.1]] }],
            map_tracks,
        );
        expect(list_frames.map((frame) => frame.wall_ms)).toEqual([10, 20, 30, 40]);
        expect(list_frames[0]?.level).toBe(0.5);
        expect(list_frames.every((frame) => !frame.list_sources.includes(9))).toBe(true);
        expect(track.list_timeline.length).toBe(2);
        expect(track.has_sources).toBe(true);
    });

    it("mixes tracks on the common clock, clipped", () => {
        const first = new MeetingAudioTrack("a", new Float32Array([0.8, 0.8]), 0, "output");
        const second = new MeetingAudioTrack("b", new Float32Array([0.5, 0.5]), 1000 / 16_000, "output");
        const mix = MeetingAudioTrack.mix([first, second], "mix");
        expect(Array.from(mix.list_samples)).toEqual([0.800000011920929, 1, 0.5, 0]);
        expect(mix.kind).toBe("output");
    });
});

describe("MeetingStatistics", () => {
    it("takes medians, correlations and searches", () => {
        expect(MeetingStatistics.median([3, 1, 2])).toBe(2);
        expect(MeetingStatistics.median([4, 1, 2, 3])).toBe(2.5);
        expect(MeetingStatistics.median([])).toBe(0);
        expect(MeetingStatistics.correlation([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
        expect(MeetingStatistics.correlation([1, 1, 1], [2, 4, 6])).toBeUndefined();
        expect(MeetingStatistics.last_index_not_after(5, [1, 5, 9])).toBe(1);
        expect(MeetingStatistics.last_index_not_after(0, [1, 5, 9])).toBe(-1);
        expect(MeetingStatistics.first_index_not_before(6, [1, 5, 9])).toBe(2);
        expect(MeetingStatistics.round(-2.5)).toBe(-3);
        expect(MeetingStatistics.loudest_source(new Map([[3, 0.2], [1, 0.2], [2, 0.1]]))).toBe(1);
        expect(MeetingStatistics.loudest_source(new Map())).toBeUndefined();
    });
});

describe("MeetingAttribution", () => {
    it("cuts a stream's speech where its loudest source changes", () => {
        const attribution = new MeetingAttribution("Ada");
        const track = new MeetingAudioTrack("enc-1", new Float32Array(16_000 * 4), 0, "encoded");
        track.has_sources = true;
        for (let wall = 0; wall < 4000; wall += 20) {
            track.list_timeline.push({ wall_ms: wall, map_levels: new Map([[wall < 2000 ? 1 : 2, 0.5]]), level: 0.5 });
        }
        const list_segments = attribution.segments_by_source(track, [{ start_seconds: 0.5, end_seconds: 3.5 }]);
        expect(list_segments.map((segment) => [segment.key, segment.start_ms, segment.end_ms])).toEqual([
            ["csrc:1", 500, 2000],
            ["csrc:2", 2000, 3500],
        ]);
        const plain = new MeetingAudioTrack("receiver-track-long", new Float32Array(16), 0, "receiver");
        expect(attribution.segments_by_source(plain, [{ start_seconds: 0, end_seconds: 1 }])[0]?.key).toBe("track:receiver");
    });

    it("names speakers by the page's marks, never the secretary, and infers the one left", () => {
        const attribution = new MeetingAttribution("Ada");
        const list_dom: JsonObject[] = [
            { type: "tiles", wall: 0, list_tiles: [{ id: "t1", name: "Ann" }, { id: "t2", name: "Bo" }, { id: "t3", name: "Ada", is_self: true }] },
            { type: "speaking", wall: 0, list_speaking: ["Ann", "Ada"] },
            { type: "speaking", wall: 2000, list_speaking: [] },
            { type: "speaking", wall: 2500, list_speaking: ["Bo"] },
            { type: "speaking", wall: 2600, list_speaking: [] },
        ];
        const track = new MeetingAudioTrack("enc-1", new Float32Array(16_000 * 4), 0, "encoded");
        const grid = attribution.speaking_grid(list_dom, [track], new Map());
        expect(grid.source).toBe("selectors");
        const map_speakers = attribution.name_speakers(
            [
                { key: "csrc:1", track: "enc-1", start_ms: 0, end_ms: 2000 },
                { key: "csrc:2", track: "enc-1", start_ms: 3000, end_ms: 4000 },
            ],
            grid,
            [],
        );
        expect(map_speakers.get("csrc:1")).toMatchObject({ name: "Ann", is_named: true, is_inferred: false });
        expect(map_speakers.get("csrc:2")).toMatchObject({ name: "Bo", is_named: true, is_inferred: true });
        expect(attribution.map_report["unmatched_participants"]).toEqual(["Bo"]);
    });

    it("weighs captions and reads each caption block once", () => {
        const list_starts = MeetingAttribution.caption_starts([
            { type: "captions", wall: 100, list_blocks: [["Ann", "hello there"], ["Bo"]] },
            { type: "captions", wall: 200, list_blocks: [["Ann", "hello there"]] },
        ]);
        expect(list_starts).toEqual([{ wall_ms: 100, name: "Ann" }]);
    });

    it("finds a tile class that follows speech when the page marks none", () => {
        const attribution = new MeetingAttribution("Ada");
        const list_dom: JsonObject[] = [
            { type: "tiles", wall: 0, list_tiles: [{ id: "t1", name: "Ann", tokens: ["tile"] }] },
            { type: "tiles", wall: 1000, list_tiles: [{ id: "t1", add: ["glow"] }] },
            { type: "tiles", wall: 2000, list_tiles: [{ id: "t1", remove: ["glow"] }] },
            { type: "tiles", wall: 3000, list_tiles: [{ id: "t1", add: ["glow"] }] },
            { type: "tiles", wall: 3500, list_tiles: [{ id: "t1", remove: ["glow"] }] },
        ];
        const track = new MeetingAudioTrack("mix", new Float32Array(16_000 * 4), 0, "output");
        const grid = attribution.speaking_grid(list_dom, [track], new Map([["mix", [{ start_seconds: 1, end_seconds: 2 }, { start_seconds: 3, end_seconds: 3.5 }]]]));
        expect(grid.source).toBe("tile token glow (r=1.00)");
        expect([...(grid.list_speaking[15] ?? [])]).toEqual(["Ann"]);
        expect(grid.list_speaking[25]?.size).toBe(0);
        const tiles = new TileHistory(list_dom);
        expect(tiles.map_token_changes.get("glow")?.length).toBe(4);
    });

    it("splits a mixed segment where the page names someone else", () => {
        const attribution = new MeetingAttribution("Ada");
        const grid = {
            list_moments: Array.from({ length: 40 }, (_unused, index) => index * 100),
            list_speaking: Array.from({ length: 40 }, (_unused, index) => new Set(index < 20 ? ["Ann"] : ["Bo"])),
            source: "selectors",
        };
        const list_out = attribution.snap_to_indicator([{ key: "track:mix", track: "mix", start_ms: 0, end_ms: 4000, name: "Ann" }], grid);
        expect(list_out.map((segment) => [segment.name, segment.start_ms, segment.end_ms])).toEqual([
            ["Ann", 0, 2000],
            ["Bo", 2000, 4000],
        ]);
        expect(attribution.map_report["snapped_to_indicator"]).toBe(1);
    });
});

describe("MeetingProcessor.run", () => {
    it("transcribes a two-voice meeting by contributing source, named by the page", async () => {
        const io = new FakeIo((path, request) => (request.language === "zh"
            ? { language: "zh", text: "你好", log_probability: -1, confidence: 0.3 }
            : { language: "en", text: `[BLANK_AUDIO] line ${path.split("/").pop() ?? ""}`, log_probability: -0.2, confidence: 0.9 }));
        const folder = "recordings/m1";
        MeetingFixture.write(io, folder, [
            { track: "enc-111", ssrc: 111, source: 1, name: "Ann", start_seconds: 1, end_seconds: 3, frequency: 440 },
            { track: "enc-222", ssrc: 222, source: 2, name: "Bo", start_seconds: 3.5, end_seconds: 5.5, frequency: 660 },
        ]);
        const list_steps: string[] = [];
        const transcript = await MeetingProcessor.run({
            folder,
            platform: "meet",
            secretary_name: "Secretary",
            title: "Sync",
            io,
            on_progress: (progress) => list_steps.push(progress.step),
        });
        expect(transcript.mode).toBe("csrc-encoded");
        expect(transcript.list_speaker_names).toEqual(["Ann", "Bo"]);
        expect(transcript.map_speakers["csrc:1"]?.name).toBe("Ann");
        expect(transcript.map_speakers["csrc:2"]?.name).toBe("Bo");
        expect(transcript.list_lines.length).toBe(2);
        expect(transcript.list_lines[0]?.text).toBe("line 0000.wav");
        expect(transcript.list_lines[0]?.language).toBe("en");
        expect(transcript.list_lines[0]?.start).toBeCloseTo(1, 1);
        expect(io.list_requests.map((request) => request.language)).toEqual(["auto", "zh"]);
        expect(io.list_requests[1]).toMatchObject({ prompt: "以下是普通话的句子。", script: "simplified" });
        const json = JSON.parse(io.text(`${folder}/${MeetingTranscript.FILE_NAME}`) ?? "{}") as Record<string, unknown>;
        expect(Object.keys(json)).toEqual(["mode", "origin_epoch_ms", "report", "segments", "speakers"]);
        expect(json["origin_epoch_ms"]).toBe(MeetingFixture.ORIGIN_MS);
        expect(io.text(`${folder}/${MeetingTranscript.MARKDOWN_FILE_NAME}`)).toContain("**[00:01] Ann:** line 0000.wav");
        expect([...io.map_files.keys()].some((path) => path.includes(`/${MeetingProcessor.CLIPS_FOLDER_NAME}/`))).toBe(false);
        expect(list_steps).toContain("transcribing");
        expect(MeetingFiles.track_file_name("enc-111")).toBe("tracks/enc-111.s16");
    });

    it("writes an empty transcript when nothing was recorded", async () => {
        const io = new FakeIo(() => ({ language: "en", text: "", log_probability: 0, confidence: 0 }));
        const transcript = await MeetingProcessor.run({ folder: "recordings/empty", platform: "zoom", secretary_name: "Ada", title: "Empty", io });
        expect(transcript.mode).toBe("none");
        expect(transcript.note).toBe("no audio was recorded");
        expect(io.text("recordings/empty/transcript.md")).toContain("No transcript: no audio was recorded");
    });

    it("falls back to the page's marks for mixed sound without sources", async () => {
        const io = new FakeIo((_path, request) => ({ language: request.language === "zh" ? "zh" : "en", text: request.language === "zh" ? "" : "hello", log_probability: -0.3, confidence: 0.9 }));
        const folder = "recordings/z1";
        MeetingFixture.write(io, folder, [
            { track: "out-1", ssrc: 1, source: 1, name: "Ann", start_seconds: 1, end_seconds: 3, frequency: 440 },
        ]);
        const index_path = `${folder}/pcm-index.jsonl`;
        io.put_text(index_path, (io.text(index_path) ?? "").replace("\"encoded\":true", "\"output_tap\":true"));
        io.put_text(`${folder}/encoded.jsonl`, "");
        const transcript = await MeetingProcessor.run({ folder, platform: "zoom", secretary_name: "Secretary", title: "Zoom", io });
        expect(transcript.mode).toBe("indicator");
        expect(transcript.list_lines.map((line) => line.name)).toEqual(["Ann"]);
    });
});
