import type { JsonObject } from "@rollrook-ai/sdk";
import { MeetingFiles } from "../../src/processing/meeting-files.js";
import type { FakeIo } from "./fake-io.js";

/** One synthetic voice: a tone on a track, between two moments. */
export interface FixtureVoice {
    track: string;
    ssrc: number;
    source: number;
    name: string;
    start_seconds: number;
    end_seconds: number;
    frequency: number;
}

/** Builds a recorded meeting's folder in a fake data folder, as the recorder writes it. */
export class MeetingFixture {
    static readonly ORIGIN_MS = 1_000_000;
    static readonly SECONDS = 6;
    static readonly FRAME_MS = 20;

    /**
     * Write the meeting: each voice's track as one encoded chunk, the encoded frames carrying each sender's
     * source, the page's speaking marks and tiles.
     */
    static write(io: FakeIo, folder: string, list_voices: readonly FixtureVoice[]): void {
        const list_index: JsonObject[] = [];
        const list_frames: (number | number[])[][] = [];
        const count = MeetingFixture.SECONDS * 16_000;
        for (const voice of list_voices) {
            const bytes = new Uint8Array(count * 2);
            const view = new DataView(bytes.buffer);
            for (let index = 0; index < count; index += 1) {
                const seconds = index / 16_000;
                const is_on = seconds >= voice.start_seconds && seconds < voice.end_seconds;
                const sample = is_on ? 0.5 * Math.sin(2 * Math.PI * voice.frequency * seconds) : 0;
                view.setInt16(index * 2, Math.trunc(sample * 32_767), true);
            }
            const file = MeetingFiles.track_file_name(voice.track);
            io.map_files.set(`${folder}/${file}`, bytes);
            list_index.push({
                type: "pcm",
                track: voice.track,
                file,
                offset: 0,
                bytes: bytes.length,
                first_frame: 0,
                origin: MeetingFixture.ORIGIN_MS,
                performance_time: 0,
                context_time: 0,
                encoded: true,
            });
            for (let wall = 0; wall < MeetingFixture.SECONDS * 1000; wall += MeetingFixture.FRAME_MS) {
                const is_on = wall / 1000 >= voice.start_seconds && wall / 1000 < voice.end_seconds;
                list_frames.push([
                    MeetingFixture.ORIGIN_MS + wall,
                    voice.ssrc,
                    [voice.source],
                    is_on ? 120 : 3,
                    is_on ? 0.5 : 0,
                ]);
            }
        }
        const list_dom: JsonObject[] = [
            {
                type: "tiles",
                wall: MeetingFixture.ORIGIN_MS,
                list_tiles: [
                    ...list_voices.map((voice) => ({ id: `tile-${voice.source}`, name: voice.name })),
                    { id: "tile-self", name: "Secretary", is_self: true },
                ],
            },
        ];
        for (const voice of list_voices) {
            list_dom.push({
                type: "speaking",
                wall: MeetingFixture.ORIGIN_MS + voice.start_seconds * 1000,
                list_speaking: [voice.name],
                list_active: [],
            });
            list_dom.push({
                type: "speaking",
                wall: MeetingFixture.ORIGIN_MS + voice.end_seconds * 1000,
                list_speaking: [],
                list_active: [],
            });
        }
        MeetingFixture.lines(io, `${folder}/pcm-index.jsonl`, list_index);
        MeetingFixture.lines(io, `${folder}/encoded.jsonl`, [{ type: "encoded_frames", list_frames }]);
        MeetingFixture.lines(io, `${folder}/dom.jsonl`, list_dom);
    }

    private static lines(io: FakeIo, path: string, list_records: readonly JsonObject[]): void {
        io.put_text(path, list_records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    }
}
