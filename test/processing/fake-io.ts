import type { SpeechSpan } from "../../src/processing/meeting-attribution.js";
import type { WhisperReading } from "../../src/processing/meeting-transcript.js";
import type { ProcessingFiles, ProcessingIo, ProcessingModels, TranscribeRequest } from "../../src/processing/processing-io.js";

/** An in-memory data folder and speech models for processing tests. */
export class FakeIo implements ProcessingIo, ProcessingFiles, ProcessingModels {
    readonly files: ProcessingFiles = this;
    readonly models: ProcessingModels = this;
    readonly map_files = new Map<string, Uint8Array>();
    readonly list_requests: TranscribeRequest[] = [];
    readonly list_detected: string[] = [];

    /**
     * @param read - what a clip reads as, per language asked
     */
    constructor(
        private readonly read: (path: string, request: TranscribeRequest) => WhisperReading,
    ) {}

    put_text(path: string, text: string): void {
        this.map_files.set(path, new TextEncoder().encode(text));
    }

    text(path: string): string | undefined {
        const bytes = this.map_files.get(path);
        return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
    }

    async read_text(path: string): Promise<string | undefined> {
        return this.text(path);
    }

    async read_bytes(path: string): Promise<Uint8Array | undefined> {
        return this.map_files.get(path);
    }

    async write_text(path: string, text: string): Promise<void> {
        this.put_text(path, text);
    }

    async write_bytes(path: string, bytes: Uint8Array): Promise<void> {
        this.map_files.set(path, bytes.slice());
    }

    async delete(path: string): Promise<void> {
        for (const key of [...this.map_files.keys()]) {
            if (key === path || key.startsWith(`${path}/`)) {
                this.map_files.delete(key);
            }
        }
    }

    /** Speech is where 50 ms windows of the WAV are louder than 0.05. */
    async detect_speech(path: string, _min_speech_ms: number, _min_silence_ms: number): Promise<SpeechSpan[]> {
        this.list_detected.push(path);
        const bytes = this.map_files.get(path);
        if (bytes === undefined) {
            throw new Error(`no file ${path}`);
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const count = (bytes.length - 44) / 2;
        const window = 800;
        const list_spans: SpeechSpan[] = [];
        let start: number | undefined;
        for (let first = 0; first < count; first += window) {
            let peak = 0;
            for (let index = first; index < Math.min(count, first + window); index += 1) {
                peak = Math.max(peak, Math.abs(view.getInt16(44 + index * 2, true)) / 32_767);
            }
            const seconds = first / 16_000;
            if (peak > 0.05 && start === undefined) {
                start = seconds;
            } else if (peak <= 0.05 && start !== undefined) {
                list_spans.push({ start_seconds: start, end_seconds: seconds });
                start = undefined;
            }
        }
        if (start !== undefined) {
            list_spans.push({ start_seconds: start, end_seconds: count / 16_000 });
        }
        return list_spans;
    }

    async transcribe(request: TranscribeRequest): Promise<Map<string, WhisperReading>> {
        this.list_requests.push(request);
        const map_readings = new Map<string, WhisperReading>();
        for (const path of request.list_paths) {
            if (!this.map_files.has(path)) {
                throw new Error(`no clip ${path}`);
            }
            map_readings.set(path, this.read(path, request));
        }
        return map_readings;
    }
}
