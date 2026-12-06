import { describe, expect, test } from "vitest";
import { MeetingFiles } from "../src/processing/meeting-files.js";
import selectors_json from "../src/assets/selectors.json";
import { CameraFrame } from "../src/meeting/camera-frame.js";
import type { FrameRect } from "../src/meeting/camera-frame.js";
import { LiveSpeech } from "../src/meeting/live-speech.js";
import { MeetingRunner } from "../src/meeting/meeting-runner.js";
import { CallWatch, MeetingCall } from "../src/meeting/meeting-selectors.js";
import type { MeetingSelectors } from "../src/meeting/meeting-selectors.js";

function selectors(platform: "meet" | "zoom"): MeetingSelectors {
    const found = MeetingCall.read(selectors_json).get(platform);
    if (found === undefined) {
        throw new Error(`no selectors for ${platform}`);
    }
    return found;
}

function contains(outer: FrameRect, inner: FrameRect): boolean {
    return inner.x >= outer.x
        && inner.y >= outer.y
        && inner.x + inner.width <= outer.x + outer.width
        && inner.y + inner.height <= outer.y + outer.height;
}

function intersects(first: FrameRect, second: FrameRect): boolean {
    return first.x < second.x + second.width
        && second.x < first.x + first.width
        && first.y < second.y + second.height
        && second.y < first.y + first.height;
}

describe("the call", () => {
    test("the bundled selectors read for both services", () => {
        const meet = selectors("meet");
        expect(meet.in_call_evidence?.min_count).toBe(2);
        expect(meet.dom).toHaveProperty("tile");
        const zoom = selectors("zoom");
        expect(zoom.list_browser_link?.length).toBeGreaterThan(0);
        expect(zoom.list_audio_join?.length).toBeGreaterThan(0);
        expect(zoom.in_call_evidence).toBeUndefined();
    });

    test("in the call only with Leave and someone else", () => {
        const meet = selectors("meet");
        expect(MeetingCall.judge({ text: "", has_call_control: true, tile_count: 3, selectors: meet })).toBe("in_call");
        expect(MeetingCall.judge({ text: "", has_call_control: true, tile_count: 1, selectors: meet })).toBe("lobby");
        expect(MeetingCall.judge({ text: "", has_call_control: false, tile_count: 3, selectors: meet })).toBe("other");
        expect(MeetingCall.judge({ text: "Asking to be let in…", has_call_control: true, tile_count: 3, selectors: meet })).toBe("lobby");
        const zoom = selectors("zoom");
        expect(MeetingCall.judge({ text: "", has_call_control: true, tile_count: 0, selectors: zoom })).toBe("in_call");
        expect(MeetingCall.judge({ text: "Please wait, the meeting host will let you in soon.", has_call_control: false, tile_count: 0, selectors: zoom })).toBe("lobby");
    });

    test("an empty pattern never matches and patterns ignore case", () => {
        expect(MeetingCall.matches("", "anything")).toBe(false);
        expect(MeetingCall.matches("rejoin", "Rejoin")).toBe(true);
    });

    test("a call ends only after eight looks out of it in a row", () => {
        const watch = new CallWatch();
        const list_ended: boolean[] = [];
        for (let look = 0; look < 7; look += 1) {
            list_ended.push(watch.observe("other"));
        }
        list_ended.push(watch.observe("in_call"));
        for (let look = 0; look < 7; look += 1) {
            list_ended.push(watch.observe("lobby"));
        }
        expect(list_ended).not.toContain(true);
        expect(watch.observe("other")).toBe(true);
    });
});

describe("the recorder", () => {
    test("its calls are kept in the native app's files", () => {
        const binding = MeetingRunner.binding("recordings/m1");
        expect(binding.record?.folder).toBe("recordings/m1");
        expect(binding.record?.map_files["pcm"]).toBe("pcm-index.jsonl");
        expect(binding.record?.map_files["sources"]).toBe("sources.jsonl");
        expect(binding.record?.map_files["speaking"]).toBe(MeetingFiles.file_name(MeetingFiles.file_for_type("speaking")));
        expect(binding.record?.other_file).toBe("events.jsonl");
        expect(binding.record?.chunks).toMatchObject({ list_types: ["pcm"], field: "pcm", key_field: "track", folder: "tracks", extension: "s16", format: "s16le" });
        expect(binding.list_forward).toEqual(["pcm", "tiles", "speaking", "roster"]);
        expect(MeetingFiles.track_file_name("a1/b:c-d_e")).toBe("tracks/a1_b_c-d_e.s16");
    });

    test("the hook gets its settings ahead of the recorder's code", () => {
        const source = MeetingRunner.hook_source("/* hook */", "meet", selectors("meet"));
        expect(source.startsWith("window.__attendee_config = ")).toBe(true);
        expect(source.endsWith("/* hook */")).toBe(true);
        expect(source).toContain(";\n");
    });
});

describe("live speech", () => {
    test("a track speaks while its chunks are loud and a moment after", () => {
        const speech = new LiveSpeech();
        const start = 1_000_000;
        speech.take({ type: "pcm", track: "a", bytes: 3200, offset: 0, level: 4000 / 32768 }, start);
        speech.take({ type: "pcm", track: "b", bytes: 3200, offset: 0, level: 100 / 32768 }, start);
        expect(speech.list_speaking_tracks(start + 500)).toEqual(["a"]);
        expect(speech.list_speaking_tracks(start + 2000)).toEqual([]);
        expect(speech.recording(start).map_track_seconds["a"]).toBeCloseTo(0.1);
        const loud = new Uint8Array(4);
        new DataView(loud.buffer).setInt16(0, 4000, true);
        new DataView(loud.buffer).setInt16(2, -4000, true);
        expect(LiveSpeech.rms(loud)).toBeCloseTo(4000, 1);
    });

    test("its level falls off after a track goes quiet", () => {
        const speech = new LiveSpeech();
        speech.take({ type: "pcm", track: "a", bytes: 3200, offset: 0, level: 6000 / 32768 }, 0);
        expect(speech.level("a", 0)).toBeCloseTo(1);
        expect(speech.level("a", 200)).toBeCloseTo(0.5);
        expect(speech.level("a", 1000)).toBe(0);
    });

    test("the page's tiles, speakers and roster name the others, never the secretary", () => {
        const speech = new LiveSpeech();
        speech.take({ type: "tiles", list_tiles: [{ id: "s", name: "Ada", is_self: true }, { id: "1", name: "Mia" }, { id: "2", name: "Leo" }] }, 0);
        speech.take({ type: "speaking", list_speaking: ["Ada", "Leo"], list_active: ["Leo"] }, 0);
        speech.take({ type: "roster", list_roster: ["Mia", "Sam", "Ada"] }, 0);
        const recording = speech.recording(0);
        expect(recording.list_participants).toEqual(["Mia", "Leo", "Sam"]);
        expect(recording.list_speaking_names).toEqual(["Leo"]);
        speech.take("not a call", 0);
        speech.take({ type: "unknown" }, 0);
        expect(speech.recording(0).list_participants).toEqual(["Mia", "Leo", "Sam"]);
    });
});

describe("the camera frame", () => {
    test("the footer's words and mark stay inside every crop", () => {
        const layout = CameraFrame.layout(260);
        const frame = layout.frame;
        expect([frame.width, frame.height]).toEqual([1280, 720]);
        const centre_square = { x: (frame.width - frame.height) / 2, y: 0, width: frame.height, height: frame.height };
        const wide_tile = { x: 0, y: (frame.height - frame.width / 2) / 2, width: frame.width, height: frame.width / 2 };
        const portrait_tile = { x: frame.width / 2 - frame.height * 9 / 32, y: 0, width: frame.height * 9 / 16, height: frame.height };
        expect(contains(centre_square, layout.safe_area)).toBe(true);
        expect(layout.safe_area.x).toBeGreaterThan(centre_square.x);
        expect(layout.safe_area.y + layout.safe_area.height).toBeLessThan(frame.height);
        for (const part of [layout.portrait, layout.band, layout.mark, layout.caption]) {
            expect(contains(layout.safe_area, part)).toBe(true);
            expect(contains(wide_tile, part)).toBe(true);
        }
        expect(contains(portrait_tile, layout.portrait)).toBe(true);
        expect(layout.band.height).toBeGreaterThan(layout.portrait.height / 5);
        expect(layout.band.height).toBeLessThan(layout.portrait.height / 3);
        expect(contains(layout.band, layout.mark) && contains(layout.band, layout.caption)).toBe(true);
        expect(intersects(layout.band, layout.portrait)).toBe(false);
        expect(Math.abs(layout.band.x + layout.band.width / 2 - frame.width / 2)).toBeLessThan(0.5);
        expect(Math.abs(layout.portrait.x + layout.portrait.width / 2 - frame.width / 2)).toBeLessThan(0.5);
    });
});
