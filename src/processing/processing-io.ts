import { FailedError, files, models } from "@rollrook-ai/sdk";
import type { SpeechSpan } from "./meeting-attribution.js";
import type { WhisperReading } from "./meeting-transcript.js";

/** How a meeting's folder is read and written: paths are relative to the plugin's data folder. */
export interface ProcessingFiles {
    /**
     * @param path - a file
     * @returns its text, undefined when there is no such file
     */
    read_text(path: string): Promise<string | undefined>;
    /**
     * @param path - a file
     * @returns its bytes, undefined when there is no such file
     */
    read_bytes(path: string): Promise<Uint8Array | undefined>;
    /** Write a text file, folders made. */
    write_text(path: string, text: string): Promise<void>;
    /** Write a file's bytes, folders made. */
    write_bytes(path: string, bytes: Uint8Array): Promise<void>;
    /** Delete a file or a folder with all it holds; nothing when it is not there. */
    delete(path: string): Promise<void>;
}

/** A request to read clips with a speech-to-text model. */
export interface TranscribeRequest {
    list_paths: string[];
    language: string;
    prompt?: string;
    script?: "simplified";
}

/** The speech models a meeting is processed with. */
export interface ProcessingModels {
    /**
     * Where speech is in a WAV file.
     *
     * @param path - the file
     * @param min_speech_ms - speech shorter than this is ignored
     * @param min_silence_ms - silences shorter than this do not split
     */
    detect_speech(path: string, min_speech_ms: number, min_silence_ms: number): Promise<SpeechSpan[]>;
    /**
     * Read WAV clips with one model.
     *
     * @returns each clip's reading, by path; a clip that could not be read is missing
     */
    transcribe(request: TranscribeRequest): Promise<Map<string, WhisperReading>>;
}

/** Both of what processing reaches. */
export interface ProcessingIo {
    files: ProcessingFiles;
    models: ProcessingModels;
}

/**
 * Processing's reach into RollRook through the SDK: the plugin's data
 * folder and the local speech-to-text models.
 */
export class SdkProcessingIo implements ProcessingIo, ProcessingFiles, ProcessingModels {
    /** The most bytes one `files.read_bytes` call carries. */
    static readonly READ_CHUNK_BYTES = 16 * 1024 * 1024;

    readonly files: ProcessingFiles = this;
    readonly models: ProcessingModels = this;

    /**
     * @param model_id - the speech model to use; the user's default when undefined
     * @param job_id - the name of the runs, so they can be cancelled
     */
    constructor(
        private readonly model_id?: string,
        private readonly job_id?: string,
    ) {}

    async read_text(path: string): Promise<string | undefined> {
        try {
            return await files.read(path);
        } catch (err: unknown) {
            if (err instanceof FailedError) {
                return undefined;
            }
            throw err;
        }
    }

    async read_bytes(path: string): Promise<Uint8Array | undefined> {
        const stat = await files.stat(path);
        if (!stat.exists || stat.is_directory) {
            return undefined;
        }
        const bytes = new Uint8Array(stat.size);
        let offset = 0;
        while (offset < stat.size) {
            const piece = await files.read_bytes(path, {
                offset,
                length: SdkProcessingIo.READ_CHUNK_BYTES,
            });
            if (piece.bytes.length === 0) {
                break;
            }
            bytes.set(piece.bytes.subarray(0, Math.min(piece.bytes.length, stat.size - offset)), offset);
            offset += piece.bytes.length;
        }
        return offset >= stat.size ? bytes : bytes.subarray(0, offset);
    }

    async write_text(path: string, text: string): Promise<void> {
        await files.write(path, text);
    }

    async write_bytes(path: string, bytes: Uint8Array): Promise<void> {
        await files.write_bytes(path, bytes);
    }

    async delete(path: string): Promise<void> {
        const stat = await files.stat(path);
        if (stat.exists) {
            await files.delete(path);
        }
    }

    async detect_speech(path: string, min_speech_ms: number, min_silence_ms: number): Promise<SpeechSpan[]> {
        const list_spans = await models.detect_speech(path, {
            min_speech_ms,
            min_silence_ms,
        });
        return list_spans.map((span) => ({
            start_seconds: span.start,
            end_seconds: span.end,
        }));
    }

    async transcribe(request: TranscribeRequest): Promise<Map<string, WhisperReading>> {
        const map_readings = new Map<string, WhisperReading>();
        if (request.list_paths.length === 0) {
            return map_readings;
        }
        const transcription = await models.transcribe({
            list_paths: request.list_paths,
            language: request.language,
            ...(this.model_id === undefined ? {} : { model: this.model_id }),
            ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
            ...(request.script === undefined ? {} : { script: request.script }),
            ...(this.job_id === undefined ? {} : { job_id: this.job_id }),
        });
        for (const result of transcription.list_results) {
            map_readings.set(result.path, {
                language: result.language,
                text: result.text,
                log_probability: result.log_probability,
                confidence: result.confidence,
            });
        }
        return map_readings;
    }
}
