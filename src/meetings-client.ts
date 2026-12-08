import { FailedError, PermissionError, RollRookError, UnknownMethodError, calendar, events, files, people, ui } from "@rollrook-ai/sdk";
import type { CalendarEvent, Person, PluginMessage } from "@rollrook-ai/sdk";
import type { MeetingSummary } from "./processing/meeting-summary.js";
import type { MeetingTranscript } from "./processing/meeting-transcript.js";
import type { MeetingRecording } from "./meeting/live-speech.js";
import type { MeetingRecord } from "./meeting/meeting-record.js";
import { MeetingStore } from "./meeting/meeting-store.js";
import { MeetingsSync } from "./meeting/meetings-sync.js";
import type { MeetingCommand, MeetingsState } from "./meeting/meetings-sync.js";

/** A meeting's written documents, as a view last read them. */
export interface MeetingDocuments {
    /** What they were read for: the meeting's step states then. */
    key: string;
    transcript: MeetingTranscript | undefined;
    summary: MeetingSummary | undefined;
    /** The user's notes, empty when there are none. */
    notes: string;
    /** The minutes the user pasted, or undefined when none were. */
    pasted_minutes: string | undefined;
}

/**
 * A view's picture of the meetings: the state the background view last
 * broadcast, the live meeting's recording, each opened meeting's documents
 * and calendar event, and the user's people. Commands go to the background
 * view; one it refuses is shown as a toast.
 */
export class MeetingsClient {
    static readonly DAY_MS = 86_400_000;
    /** How long a command waits to hear it was refused. */
    static readonly REFUSAL_WAIT_MS = 1500;

    private current: MeetingsState | undefined = undefined;
    private live_recording: MeetingRecording = MeetingsSync.empty_recording();
    private readonly map_documents = new Map<string, MeetingDocuments>();
    private readonly set_reading = new Set<string>();
    private readonly map_events = new Map<string, CalendarEvent | null>();
    private readonly set_reading_events = new Set<string>();
    private list_people: Person[] = [];
    private readonly map_waiting = new Map<string, (message: string | undefined) => void>();
    private readonly set_listeners = new Set<() => void>();
    private readonly set_recording_listeners = new Set<() => void>();
    private next_command = 0;
    private picture_version = 0;
    private shown_picture_url: string | undefined = undefined;

    /** Follow the background view and ask it for the state. */
    async start(): Promise<void> {
        events.on("message", (message: PluginMessage) => this.receive(message));
        await MeetingsSync.send({ type: "hello" });
        await this.read_people();
    }

    /** The state, once the background view has sent one. */
    get state(): MeetingsState | undefined {
        return this.current;
    }

    /** What the live meeting's recorder hears now. */
    get recording(): MeetingRecording {
        return this.live_recording;
    }

    /** The secretary's picture, ready to show, or undefined without one. */
    get picture_url(): string | undefined {
        return this.shown_picture_url;
    }

    /** The people the user keeps. */
    get people(): readonly Person[] {
        return this.list_people;
    }

    /**
     * @param listener - called after every state
     * @returns a function that removes it
     */
    listen(listener: () => void): () => void {
        this.set_listeners.add(listener);
        return () => this.set_listeners.delete(listener);
    }

    /**
     * @param listener - called after every recording, a few times a second during a meeting
     * @returns a function that removes it
     */
    listen_recording(listener: () => void): () => void {
        this.set_recording_listeners.add(listener);
        return () => this.set_recording_listeners.delete(listener);
    }

    /**
     * Ask the background view to do something; a refusal shows as a toast.
     *
     * @param command - what to do
     * @returns the refusal's reason, or undefined when it was done
     */
    async send(command: MeetingCommand): Promise<string | undefined> {
        this.next_command += 1;
        const command_id = `${Date.now().toString(36)}-${this.next_command}`;
        const answered = new Promise<string | undefined>((resolve) => this.map_waiting.set(command_id, resolve));
        await MeetingsSync.send({ type: "command", command_id, command });
        const message = await Promise.race([answered, new Promise<undefined>((resolve) => setTimeout(resolve, MeetingsClient.REFUSAL_WAIT_MS))]);
        this.map_waiting.delete(command_id);
        if (message !== undefined) {
            await ui.toast(MeetingsClient.sentence(message));
        }
        return message;
    }

    /**
     * @param text - a message from the background view
     * @returns it as a sentence for a toast
     */
    static sentence(text: string): string {
        const trimmed = text.trim();
        if (trimmed === "") {
            return trimmed;
        }
        const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
        return /[.!?]$/.test(capital) ? capital : `${capital}.`;
    }

    /**
     * A meeting's documents, read again when its steps change.
     *
     * @param record - the meeting
     * @returns what is read so far, undefined while it is being read the first time
     */
    documents(record: MeetingRecord): MeetingDocuments | undefined {
        const key = [
            record.transcript_state ?? "-",
            record.summary_state ?? "-",
            record.notes_updated_at?.getTime() ?? "-",
            record.minutes_pasted_at?.getTime() ?? "-",
        ].join("/");
        const known = this.map_documents.get(record.id);
        if ((known === undefined || known.key !== key) && !this.set_reading.has(record.id)) {
            this.set_reading.add(record.id);
            this.read_documents(record.id, key).finally(() => this.set_reading.delete(record.id)).catch((err: unknown) => console.error(err));
        }
        return known;
    }

    /**
     * The calendar event a meeting was for, looked up once.
     *
     * @param record - the meeting
     * @returns the event, null when there is none or it cannot be read, undefined while it is looked up
     */
    event(record: MeetingRecord): CalendarEvent | null | undefined {
        if (record.event_id === undefined) {
            return null;
        }
        if (!this.map_events.has(record.id) && !this.set_reading_events.has(record.id)) {
            this.set_reading_events.add(record.id);
            this.read_event(record).finally(() => this.set_reading_events.delete(record.id)).catch((err: unknown) => console.error(err));
        }
        return this.map_events.get(record.id);
    }

    /** Read the people again, as when the page shows. */
    async read_people(): Promise<void> {
        try {
            this.list_people = await people.list();
            this.notify();
        } catch (err: unknown) {
            if (!(err instanceof PermissionError || err instanceof UnknownMethodError)) {
                throw err;
            }
        }
    }

    /**
     * Add someone from a meeting to People.
     *
     * @param name - their name
     * @param address - their mail address
     */
    async add_person(name: string, address: string): Promise<void> {
        await people.add(name, [address]);
        await ui.toast(`Added ${name} to People.`);
        await this.read_people();
    }

    private async read_documents(meeting_id: string, key: string): Promise<void> {
        const transcript = await MeetingStore.read_transcript(meeting_id);
        const summary = await MeetingStore.read_summary(meeting_id);
        const notes = await MeetingStore.read_notes(meeting_id);
        const pasted_minutes = await MeetingStore.read_pasted_minutes(meeting_id);
        this.map_documents.set(meeting_id, { key, transcript, summary, notes, pasted_minutes });
        this.notify();
    }

    private async read_picture(version: number): Promise<void> {
        let url: string | undefined = undefined;
        if (version !== 0) {
            try {
                const { bytes } = await files.read_bytes(MeetingStore.PICTURE_PATH);
                url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "image/png" }));
            } catch (err: unknown) {
                if (!(err instanceof FailedError)) {
                    throw err;
                }
            }
        }
        if (version !== this.picture_version) {
            if (url !== undefined) {
                URL.revokeObjectURL(url);
            }
            return;
        }
        if (this.shown_picture_url !== undefined) {
            URL.revokeObjectURL(this.shown_picture_url);
        }
        this.shown_picture_url = url;
        this.notify();
    }

    private async read_event(record: MeetingRecord): Promise<void> {
        const start = (record.occurrence_start ?? record.started_at).getTime();
        try {
            const list_events = await calendar.events(new Date(start - MeetingsClient.DAY_MS), new Date(start + MeetingsClient.DAY_MS));
            const list_same = list_events.filter((event: CalendarEvent) => event.id === record.event_id);
            const occurrence_start = record.occurrence_start?.getTime();
            const occurrence = list_same.find((event: CalendarEvent) => new Date(event.start).getTime() === occurrence_start);
            this.map_events.set(record.id, occurrence ?? list_same[0] ?? null);
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            this.map_events.set(record.id, null);
        }
        this.notify();
    }

    private receive(received: PluginMessage): void {
        const message = MeetingsSync.receive(received);
        if (message === undefined) {
            return;
        }
        if (message.type === "state") {
            this.current = message.state;
            if (message.state.picture_version !== this.picture_version) {
                this.picture_version = message.state.picture_version;
                this.read_picture(this.picture_version).catch((err: unknown) => console.error(err));
            }
            if (message.state.live === undefined) {
                this.live_recording = MeetingsSync.empty_recording();
            }
            this.notify();
        } else if (message.type === "recording") {
            if (this.current?.live?.id === message.meeting_id) {
                this.live_recording = message.recording;
                for (const listener of [...this.set_recording_listeners]) {
                    listener();
                }
            }
        } else if (message.type === "refused") {
            this.map_waiting.get(message.command_id)?.(message.message);
        } else if (message.type === "done") {
            this.map_waiting.get(message.command_id)?.(undefined);
        }
    }

    private notify(): void {
        for (const listener of [...this.set_listeners]) {
            listener();
        }
    }
}
