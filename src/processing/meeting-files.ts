/** One of the recorder's JSON-lines files in a meeting's folder. */
export type MeetingEventFile = "events" | "sources" | "frames" | "dom" | "pcm-index" | "encoded";

/**
 * Where the recorder keeps a meeting: each remote audio track as raw 16 kHz
 * mono samples in `tracks/<track>.s16`, indexed by `pcm-index.jsonl`, and
 * every other event of the injected recorder in its JSON-lines file.
 */
export class MeetingFiles {
    /** The binding the injected recorder calls. */
    static readonly BINDING_NAME = "__attendee_emit";
    /** The sample rate of the audio it sends. */
    static readonly SAMPLE_RATE = 16_000;
    /** The folder of a meeting's audio tracks. */
    static readonly TRACKS_FOLDER = "tracks";
    /** The extension of a track's raw samples. */
    static readonly TRACK_EXTENSION = "s16";
    /** The recorder's event types that describe the page: tiles, speaking marks, captions, roster. */
    static readonly SET_DOM_TYPES: ReadonlySet<string> = new Set([
        "tiles",
        "speaking",
        "captions",
        "roster",
    ]);
    /** Every JSON-lines file the recorder writes. */
    static readonly LIST_EVENT_FILES: readonly MeetingEventFile[] = [
        "events",
        "sources",
        "frames",
        "dom",
        "pcm-index",
        "encoded",
    ];

    /**
     * The file an event of a type goes to; audio goes to its track's file
     * and is indexed in `pcm-index`.
     *
     * @param type - the event's type
     * @returns the file
     */
    static file_for_type(type: string): MeetingEventFile {
        switch (type) {
            case "pcm":
                return "pcm-index";
            case "sources":
                return "sources";
            case "encoded_frames":
                return "encoded";
            case "frame_meta_sample":
                return "frames";
            default:
                return MeetingFiles.SET_DOM_TYPES.has(type) ? "dom" : "events";
        }
    }

    /**
     * @param file - one of the recorder's files
     * @returns its name in the meeting's folder
     */
    static file_name(file: MeetingEventFile): string {
        return `${file}.jsonl`;
    }

    /**
     * A track's file in the tracks folder, its key kept to ASCII letters,
     * digits, `_` and `-`.
     *
     * @param key - the track's key
     * @returns the path relative to the meeting's folder
     */
    static track_file_name(key: string): string {
        let safe = "";
        for (const character of key) {
            safe += /^[A-Za-z0-9_-]$/.test(character) ? character : "_";
        }
        return `${MeetingFiles.TRACKS_FOLDER}/${safe}.${MeetingFiles.TRACK_EXTENSION}`;
    }

    /**
     * A path inside a meeting's folder.
     *
     * @param folder - the meeting's folder in the plugin's data folder
     * @param name - the path inside it
     * @returns the joined path
     */
    static join(folder: string, name: string): string {
        if (folder.length === 0) {
            return name;
        }
        return folder.endsWith("/") ? `${folder}${name}` : `${folder}/${name}`;
    }
}
