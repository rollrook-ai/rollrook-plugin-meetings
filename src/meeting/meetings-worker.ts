import { FailedError, ModelsApi, RollRookError, browser, calendar, events, files, models, raven } from "@rollrook-ai/sdk";
import type { BrowserCookie, CalendarEvent, LocalModel, ModelPolicy } from "@rollrook-ai/sdk";
import { MeetingFiles } from "../processing/meeting-files.js";
import { MeetingProcessor } from "../processing/meeting-processor.js";
import { MeetingSummary } from "../processing/meeting-summary.js";
import type { MeetingTranscript } from "../processing/meeting-transcript.js";
import { ProcessingError } from "../processing/processing-error.js";
import hook_text from "../assets/hook.js?raw";
import tools_text from "../assets/page-tools.js?raw";
import selectors_json from "../assets/selectors.json";
import { CameraFrame } from "./camera-frame.js";
import type { FramePicture } from "./camera-frame.js";
import { LiveSpeech } from "./live-speech.js";
import type { MeetingRecording } from "./live-speech.js";
import { MeetingError } from "./meeting-error.js";
import { MeetingLink } from "./meeting-link.js";
import { Pause } from "./meeting-page.js";
import type { MeetingPhase, MeetingRecord, MeetingRequester } from "./meeting-record.js";
import { MeetingRecords } from "./meeting-record.js";
import { MeetingRunner } from "./meeting-runner.js";
import type { MeetingRunOutcome } from "./meeting-runner.js";
import { MeetingCall } from "./meeting-selectors.js";
import type { MeetingSelectors } from "./meeting-selectors.js";
import { MeetingStore } from "./meeting-store.js";
import type { MeetingToolHost } from "./meeting-tools.js";
import { MeetingsSync } from "./meetings-sync.js";
import type { MeetingCommand, MeetingsState, ReadyModel, SignInState, SyncMessage, UpcomingEvent } from "./meetings-sync.js";
import type { ScheduledJoin } from "./scheduled-join.js";
import { ScheduledJoins } from "./scheduled-join.js";
import type { MeetingSettings, SecretaryAccount, SecretaryService } from "./secretary.js";
import { Secretary, SecretaryServices, SecretarySwitch } from "./secretary.js";

/**
 * The background view's model of the secretary: its settings and
 * accounts, the meetings it attended and the one it is in, the
 * invitations it holds, the processing of recordings into transcripts and
 * minutes, and its own browser. It alone writes the meetings' files and
 * tells the views every change.
 */
export class MeetingsWorker implements MeetingToolHost {
    /** The browser profile the secretary attends and signs in with; it holds the sign-ins carried over from the app. */
    static readonly PROFILE = "default";
    static readonly QUIT_OUTCOME = "RollRook quit during the meeting";
    static readonly UPCOMING_DAYS = 7;
    static readonly UPCOMING_LIMIT = 24;
    static readonly UPCOMING_REFRESH_MS = 10 * 60 * 1000;
    static readonly RETENTION_CHECK_MS = 6 * 60 * 60 * 1000;
    static readonly SCHEDULE_CHECK_MAX_MS = 60 * 60 * 1000;
    static readonly BROADCAST_DELAY_MS = 40;
    static readonly RECORDING_EVERY_MS = 250;
    static readonly SAVE_DELAY_MS = 400;
    static readonly SIGN_IN_POLL_MS = 1500;
    static readonly SIGN_IN_LIMIT_MS = 15 * 60 * 1000;
    static readonly SUCCEEDED_LINGER_MS = 1400;
    static readonly SIGN_OUT_CHECKS = 8;
    static readonly IDENTITY_EVERY = 4;
    static readonly IDENTITY_TRIES = 10;
    static readonly IDENTITY_PAUSE_MS = 400;
    static readonly DAY_MS = 86_400_000;
    static readonly SPEECH_KIND = "speech-to-text";
    static readonly BODY_TEXT = "document.body ? document.body.innerText : ''";
    static readonly NO_MODEL_PREFIX = "no model";
    static readonly MAP_DATE_FORMAT: Intl.DateTimeFormatOptions = {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
    };

    settings: MeetingSettings = Secretary.initial();
    list_meetings: MeetingRecord[] = [];
    live: MeetingRecord | undefined = undefined;
    private speech = new LiveSpeech();
    private picture_version = 0;
    private list_scheduled: ScheduledJoin[] = [];
    private list_upcoming: UpcomingEvent[] = [];
    private sign_in: SignInState | undefined = undefined;
    private readonly set_signing_out = new Set<SecretaryService>();
    private readonly map_account_problems: Partial<Record<SecretaryService, string>> = {};
    private is_reading_accounts = false;
    private join_problem: string | undefined = undefined;
    private list_models: LocalModel[] = [];
    private policy: ModelPolicy | undefined = undefined;
    private paused_reason: string | undefined = undefined;
    private is_browser_installed = true;
    private runner: MeetingRunner | undefined = undefined;
    private processing_id: string | undefined = undefined;
    private sign_in_token = 0;
    private broadcast_timer: ReturnType<typeof setTimeout> | undefined = undefined;
    private save_timer: ReturnType<typeof setTimeout> | undefined = undefined;
    private schedule_timer: ReturnType<typeof setTimeout> | undefined = undefined;
    private recording_timer: ReturnType<typeof setInterval> | undefined = undefined;
    private camera_chain: Promise<void> = Promise.resolve();
    private readonly map_selectors: Map<string, MeetingSelectors> = MeetingCall.read(selectors_json);

    /** Load what is kept, listen to RollRook and the views, and set the schedule going. */
    async start(): Promise<void> {
        events.on("message", (received) => {
            const message = MeetingsSync.receive(received);
            if (message !== undefined) {
                this.receive(message).catch((err: unknown) => console.error(err));
            }
        });
        events.on("browser.page", (change) => {
            if (change.kind === "closed" && change.page_id === this.runner?.page_id) {
                this.runner.note_tab_closed();
            }
        });
        events.on("browser.binding", (call) => {
            if (call.name === MeetingFiles.BINDING_NAME && call.page_id === this.runner?.page_id) {
                this.speech.take(call.payload, Date.now());
            }
        });
        events.on("models.changed", (change) => {
            this.list_models = change.list_models;
            this.changed();
            this.process_waiting();
        });
        events.on("models.policy", (policy) => {
            this.policy = policy;
            this.paused_reason = undefined;
            this.changed();
            this.process_waiting();
        });
        this.settings = await MeetingStore.read_settings();
        this.picture_version = await MeetingStore.has_picture() ? Date.now() : 0;
        await this.load_meetings();
        this.list_scheduled = ScheduledJoins.pending(await MeetingStore.read_scheduled(), new Date());
        this.arm_schedule();
        this.changed();
        await Promise.all([
            this.read_models(),
            this.read_browser_status(),
            this.refresh_upcoming(),
            this.render_camera(),
        ]);
        this.changed();
        this.process_waiting();
        setInterval(() => this.refresh_upcoming().catch((err: unknown) => console.error(err)), MeetingsWorker.UPCOMING_REFRESH_MS);
        setInterval(() => this.apply_retention().catch((err: unknown) => console.error(err)), MeetingsWorker.RETENTION_CHECK_MS);
        await this.refresh_accounts();
    }

    /**
     * Show a meeting as the one the secretary is in, without a browser: the
     * dev server's demo, which feeds it recorder calls with `hear`.
     *
     * @param record - the meeting
     */
    show_live(record: MeetingRecord): void {
        this.live = record;
        this.speech = new LiveSpeech();
        clearInterval(this.recording_timer);
        this.recording_timer = setInterval(() => this.send_recording(), MeetingsWorker.RECORDING_EVERY_MS);
        this.changed();
    }

    /**
     * @param payload - one of the recorder's forwarded calls in the live meeting
     */
    hear(payload: unknown): void {
        this.speech.take(payload, Date.now());
    }

    get recording(): MeetingRecording {
        return this.speech.recording(Date.now());
    }

    /** The views' picture of everything. */
    get state(): MeetingsState {
        return {
            settings: this.settings,
            picture_version: this.picture_version,
            list_meetings: this.list_meetings,
            live: this.live,
            list_scheduled: this.list_scheduled,
            list_upcoming: this.list_upcoming,
            sign_in: this.sign_in,
            list_signing_out: [...this.set_signing_out],
            map_account_problems: { ...this.map_account_problems },
            is_reading_accounts: this.is_reading_accounts,
            join_problem: this.join_problem,
            list_models: this.ready_models(),
            paused_reason: this.paused_reason,
            is_browser_installed: this.is_browser_installed,
        };
    }

    transcription_model_title(): string | undefined {
        const list_ready = this.ready_models();
        const chosen = list_ready.find((model: ReadyModel) => model.id === this.settings.transcription_model)
            ?? list_ready.find((model: ReadyModel) => model.is_default)
            ?? list_ready[0];
        return chosen?.title;
    }

    async read_documents(meeting_id: string): Promise<{ transcript: MeetingTranscript | undefined; summary: MeetingSummary | undefined }> {
        return {
            transcript: await MeetingStore.read_transcript(meeting_id),
            summary: await MeetingStore.read_summary(meeting_id),
        };
    }

    // The views

    private async receive(message: SyncMessage): Promise<void> {
        if (message.type === "hello") {
            this.broadcast_now();
            return;
        }
        if (message.type !== "command") {
            return;
        }
        try {
            await this.run_command(message.command);
        } catch (err: unknown) {
            if (!(err instanceof MeetingError || err instanceof RollRookError)) {
                throw err;
            }
            await MeetingsSync.send({ type: "refused", command_id: message.command_id, message: err.message });
        }
    }

    private async run_command(command: MeetingCommand): Promise<void> {
        switch (command.type) {
            case "join": {
                const link = MeetingLink.parse(command.link);
                if (link === undefined) {
                    throw new MeetingError(`${command.link} is not a Google Meet or Zoom meeting link`);
                }
                await this.join(link, { title: undefined, requester: "user" });
                break;
            }
            case "leave":
                this.leave();
                break;
            case "invite":
                this.invite(command.event_id);
                break;
            case "cancel_invite":
                this.cancel_invite(command.event_id);
                break;
            case "delete":
                await this.delete(command.meeting_id);
                break;
            case "retry":
                this.retry(command.meeting_id);
                break;
            case "rename":
                this.rename(command.name);
                break;
            case "picture_changed":
                this.picture_version = await MeetingStore.has_picture() ? Date.now() : 0;
                this.changed();
                await this.render_camera();
                break;
            case "retention":
                this.settings.retention = command.retention;
                this.save_settings_soon();
                this.changed();
                break;
            case "model":
                this.settings.transcription_model = command.model_id;
                this.save_settings_soon();
                this.changed();
                this.process_waiting();
                break;
            case "sign_in":
                this.begin_sign_in(command.service, command.is_switch);
                break;
            case "sign_out":
                await this.sign_out(command.service);
                break;
            case "dismiss_sign_in":
                this.sign_in_token += 1;
                this.sign_in = undefined;
                this.changed();
                break;
            case "show_sign_in":
                await browser.bring_forward(MeetingsWorker.PROFILE);
                break;
            case "open_name_page":
                await this.open_name_page(command.service);
                break;
            case "refresh_accounts":
                await this.refresh_accounts();
                break;
            case "refresh_upcoming":
                await this.refresh_upcoming();
                break;
            default:
                break;
        }
    }

    /** Tell the views soon, once for a burst of changes. */
    private changed(): void {
        if (this.broadcast_timer !== undefined) {
            return;
        }
        this.broadcast_timer = setTimeout(() => this.broadcast_now(), MeetingsWorker.BROADCAST_DELAY_MS);
    }

    private broadcast_now(): void {
        clearTimeout(this.broadcast_timer);
        this.broadcast_timer = undefined;
        MeetingsSync.send({ type: "state", state: this.state }).catch((err: unknown) => console.error(err));
    }

    // Settings and the picture

    private rename(name: string): void {
        const initials = Secretary.initials(this.settings);
        this.settings.secretary_name = [...name].slice(0, Secretary.NAME_LENGTH_MAX).join("");
        this.save_settings_soon();
        this.changed();
        if (Secretary.initials(this.settings) !== initials && this.picture_version === 0) {
            this.render_camera().catch((err: unknown) => console.error(err));
        }
    }

    private save_settings_soon(): void {
        clearTimeout(this.save_timer);
        this.save_timer = setTimeout(() => {
            MeetingStore.write_settings(this.settings).catch((err: unknown) => console.error(err));
        }, MeetingsWorker.SAVE_DELAY_MS);
    }

    /** Draw the camera frame into `camera.png`, and show it to a running browser. */
    private render_camera(): Promise<void> {
        this.camera_chain = this.camera_chain.then(async () => {
            const picture = this.picture_version === 0 ? undefined : await MeetingsWorker.load_picture(MeetingStore.PICTURE_PATH);
            const canvas = document.createElement("canvas");
            CameraFrame.draw(canvas, Secretary.initials(this.settings), picture);
            await files.write_bytes(MeetingStore.CAMERA_PATH, await CameraFrame.png(canvas));
            const status = await browser.status(MeetingsWorker.PROFILE);
            if (status.is_running) {
                await browser.set_camera(MeetingStore.CAMERA_PATH, MeetingsWorker.PROFILE);
            }
        }).catch((err: unknown) => {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            console.error(`cannot draw the camera frame: ${err.message}`);
        });
        return this.camera_chain;
    }

    /**
     * @param path - a picture in the data folder
     * @returns it, ready to draw, or undefined when it is not there or not a picture
     */
    static async load_picture(path: string): Promise<FramePicture | undefined> {
        try {
            const { bytes } = await files.read_bytes(path);
            const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: "image/png" }));
            return { image: bitmap, width: bitmap.width, height: bitmap.height };
        } catch (err: unknown) {
            if (err instanceof FailedError || err instanceof DOMException) {
                return undefined;
            }
            throw err;
        }
    }

    // Models

    private async read_models(): Promise<void> {
        try {
            this.list_models = await models.list(MeetingsWorker.SPEECH_KIND);
            this.policy = await models.policy(MeetingsWorker.SPEECH_KIND);
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            console.error(`cannot read the speech models: ${err.message}`);
        }
    }

    private ready_models(): ReadyModel[] {
        return this.list_models
            .filter((model: LocalModel) => model.kind === MeetingsWorker.SPEECH_KIND && model.state === "ready")
            .map((model: LocalModel) => ({ id: model.id, title: model.title, is_default: model.is_default }));
    }

    private async read_browser_status(): Promise<void> {
        try {
            this.is_browser_installed = (await browser.status(MeetingsWorker.PROFILE)).is_installed;
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
        }
    }

    // Meetings

    private async load_meetings(): Promise<void> {
        const now = new Date();
        const list_read: MeetingRecord[] = [];
        for (const meeting_id of await MeetingStore.list_ids()) {
            const record = await MeetingStore.read(meeting_id);
            if (record === undefined) {
                continue;
            }
            if (Secretary.is_expired(this.settings.retention, record.ended_at ?? record.started_at, now)) {
                await MeetingStore.delete(meeting_id);
                continue;
            }
            let is_changed = false;
            if (record.transcript_state === "working") {
                record.transcript_state = "waiting";
                is_changed = true;
            }
            if (record.summary_state === "working") {
                record.summary_state = "waiting";
                is_changed = true;
            }
            if (MeetingRecords.is_live(record.phase)) {
                record.phase = record.joined_at === undefined ? "failed" : "ended";
                record.ended_at = record.ended_at ?? now;
                record.outcome = record.outcome ?? MeetingsWorker.QUIT_OUTCOME;
                if (record.joined_at !== undefined && record.transcript_state === undefined) {
                    record.transcript_state = "waiting";
                }
                is_changed = true;
            }
            if (is_changed) {
                await MeetingStore.save(record);
            }
            list_read.push(record);
        }
        this.list_meetings = list_read.sort((first: MeetingRecord, second: MeetingRecord) => second.started_at.getTime() - first.started_at.getTime());
    }

    private async apply_retention(): Promise<void> {
        const now = new Date();
        const list_expired = this.list_meetings.filter((record: MeetingRecord) =>
            record.id !== this.processing_id
            && Secretary.is_expired(this.settings.retention, record.ended_at ?? record.started_at, now));
        for (const record of list_expired) {
            await MeetingStore.delete(record.id);
        }
        if (list_expired.length > 0) {
            this.list_meetings = this.list_meetings.filter((record: MeetingRecord) => !list_expired.includes(record));
            this.changed();
        }
    }

    /**
     * Send the secretary to a meeting; it attends one at a time.
     *
     * @param link - the meeting
     * @param options - its title, the calendar event it is for, and who asked
     * @returns the meeting as it starts
     */
    async join(link: MeetingLink, options: { title: string | undefined; requester: MeetingRequester; event_id?: string }): Promise<MeetingRecord> {
        if (this.live !== undefined) {
            throw new MeetingError(`the secretary is already in ${this.live.title}; it attends one meeting at a time`);
        }
        const selectors = this.map_selectors.get(link.platform);
        if (selectors === undefined) {
            throw new MeetingError(`the plugin has no way into ${link.platform_title}`);
        }
        await this.read_browser_status();
        if (!this.is_browser_installed) {
            throw new MeetingError("Google Chrome is not in Applications; the secretary attends in a Chrome of its own");
        }
        const record = MeetingRecords.start({
            link,
            title: options.title ?? MeetingRecords.default_title(link),
            event_id: options.event_id,
            requester: options.requester,
            secretary_name: Secretary.shown_name(this.settings, link.platform),
            started_at: new Date(),
        });
        await MeetingStore.save(record);
        const folder = MeetingStore.folder(record.id);
        const runner = new MeetingRunner({
            platform: link.platform,
            url: link.join_url,
            selectors,
            hook_source: MeetingRunner.hook_source(hook_text, link.platform, selectors),
            tools_source: tools_text,
            display_name: Secretary.display_name(this.settings),
            folder,
            profile: MeetingsWorker.PROFILE,
            admission_limit_ms: MeetingRunner.ADMISSION_LIMIT_MS,
            call_limit_ms: MeetingRunner.CALL_LIMIT_MS,
        }, (phase: MeetingPhase) => this.apply_phase(record.id, phase));
        this.join_problem = undefined;
        this.live = record;
        this.runner = runner;
        this.speech = new LiveSpeech();
        this.changed();
        this.recording_timer = setInterval(() => this.send_recording(), MeetingsWorker.RECORDING_EVERY_MS);
        this.attend(record.id, runner).catch((err: unknown) => console.error(err));
        return record;
    }

    /** Have the secretary leave the meeting it is in, or stop getting in. */
    leave(): void {
        if (this.live === undefined) {
            throw new MeetingError("the secretary is not in a meeting");
        }
        this.runner?.request_leave();
        this.live.phase = "leaving";
        this.changed();
    }

    private async attend(meeting_id: string, runner: MeetingRunner): Promise<void> {
        let outcome: MeetingRunOutcome;
        try {
            await this.camera_chain;
            await browser.launch({ profile: MeetingsWorker.PROFILE, camera: MeetingStore.CAMERA_PATH });
            outcome = await runner.run();
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            outcome = { phase: "failed", joined_at: undefined, ended_at: new Date(), reason: err.message };
        }
        clearInterval(this.recording_timer);
        this.recording_timer = undefined;
        this.runner = undefined;
        const record = this.live;
        if (record === undefined || record.id !== meeting_id) {
            return;
        }
        record.phase = outcome.phase;
        record.joined_at = outcome.joined_at ?? record.joined_at;
        record.ended_at = outcome.ended_at;
        record.outcome = outcome.reason;
        for (const name of this.speech.recording(Date.now()).list_participants) {
            MeetingRecords.note_participant(record, name);
        }
        if (outcome.phase === "failed") {
            this.join_problem = outcome.reason;
        }
        if (record.joined_at !== undefined) {
            record.transcript_state = "waiting";
        }
        await MeetingStore.save(record);
        this.live = undefined;
        this.list_meetings = [record, ...this.list_meetings.filter((known: MeetingRecord) => known.id !== record.id)];
        this.changed();
        this.process_waiting();
    }

    private apply_phase(meeting_id: string, phase: MeetingPhase): void {
        const record = this.live;
        if (record === undefined || record.id !== meeting_id) {
            return;
        }
        if (record.phase === "leaving" && MeetingRecords.is_live(phase)) {
            return;
        }
        record.phase = phase;
        if (phase === "in_call" && record.joined_at === undefined) {
            record.joined_at = new Date();
        }
        MeetingStore.save(record).catch((err: unknown) => console.error(err));
        this.changed();
    }

    private send_recording(): void {
        const record = this.live;
        if (record === undefined) {
            return;
        }
        const recording = this.speech.recording(Date.now());
        const count = record.list_participants.length;
        for (const name of recording.list_participants) {
            MeetingRecords.note_participant(record, name);
        }
        if (record.list_participants.length !== count) {
            this.changed();
        }
        MeetingsSync.send({ type: "recording", meeting_id: record.id, recording }).catch((err: unknown) => console.error(err));
    }

    private async delete(meeting_id: string): Promise<void> {
        if (this.live?.id === meeting_id) {
            throw new MeetingError("the secretary is in this meeting; it can be deleted once it leaves");
        }
        if (this.processing_id === meeting_id) {
            await models.cancel(MeetingsWorker.job_id(meeting_id));
        }
        await MeetingStore.delete(meeting_id);
        this.list_meetings = this.list_meetings.filter((record: MeetingRecord) => record.id !== meeting_id);
        this.changed();
    }

    private update(record: MeetingRecord): void {
        MeetingStore.save(record).catch((err: unknown) => console.error(err));
        this.changed();
    }

    // Transcripts and minutes

    private static job_id(meeting_id: string): string {
        return `meeting-${meeting_id}`;
    }

    private retry(meeting_id: string): void {
        const record = this.list_meetings.find((candidate: MeetingRecord) => candidate.id === meeting_id);
        if (record === undefined) {
            return;
        }
        if (record.transcript_state === "failed") {
            record.transcript_state = "waiting";
        }
        if (record.summary_state === "failed") {
            record.summary_state = "waiting";
        }
        record.step_problem = undefined;
        this.update(record);
        this.process_waiting();
    }

    /** Process the oldest meeting waiting, when models may run and one is ready. */
    private process_waiting(): void {
        if (this.processing_id !== undefined) {
            return;
        }
        const list_waiting = this.list_meetings.filter((record: MeetingRecord) =>
            record.transcript_state === "waiting" || (record.transcript_state === "done" && record.summary_state === "waiting"));
        const record = list_waiting[list_waiting.length - 1];
        if (record === undefined) {
            return;
        }
        const needs_model = record.transcript_state === "waiting";
        if (needs_model && (this.policy?.is_allowed === false || this.ready_models().length === 0)) {
            return;
        }
        this.processing_id = record.id;
        this.process(record).finally(() => {
            this.processing_id = undefined;
            this.process_waiting();
        }).catch((err: unknown) => console.error(err));
    }

    private async process(record: MeetingRecord): Promise<void> {
        if (record.transcript_state !== "done") {
            record.transcript_state = "working";
            record.step_problem = undefined;
            this.update(record);
            const chosen = this.ready_models().find((model: ReadyModel) => model.id === this.settings.transcription_model);
            try {
                const transcript = await MeetingProcessor.run({
                    folder: MeetingStore.folder(record.id),
                    platform: record.link.platform,
                    secretary_name: record.secretary_name,
                    title: record.title,
                    model_id: chosen?.id,
                    job_id: MeetingsWorker.job_id(record.id),
                });
                record.transcript_state = "done";
                record.summary_state = transcript.list_lines.length === 0 ? undefined : "waiting";
                this.update(record);
            } catch (err: unknown) {
                if (!(err instanceof ProcessingError || err instanceof RollRookError)) {
                    throw err;
                }
                if (ModelsApi.is_paused(err) || (err instanceof FailedError && err.message.startsWith(MeetingsWorker.NO_MODEL_PREFIX))) {
                    record.transcript_state = "waiting";
                    this.paused_reason = ModelsApi.is_paused(err) ? err.message.replace(FailedError.PAUSED_PREFIX, "").trim() : undefined;
                    this.policy = ModelsApi.is_paused(err) ? { ...this.policy ?? MeetingsWorker.open_policy(), is_allowed: false } : this.policy;
                } else if (err instanceof FailedError && err.is_cancelled) {
                    record.transcript_state = "waiting";
                } else {
                    record.transcript_state = "failed";
                    record.step_problem = err.message;
                }
                this.update(record);
                return;
            }
        }
        if (record.summary_state !== "waiting") {
            return;
        }
        record.summary_state = "working";
        this.update(record);
        try {
            const summary = await this.summarise(record);
            await MeetingStore.write_summary(record.id, summary);
            record.summary_state = "done";
        } catch (err: unknown) {
            if (!(err instanceof MeetingError || err instanceof RollRookError)) {
                throw err;
            }
            record.summary_state = "failed";
            record.step_problem = err.message;
        }
        this.update(record);
    }

    private static open_policy(): ModelPolicy {
        return { is_allowed: true, reason: undefined, is_low_power: false, is_on_battery: false };
    }

    private async summarise(record: MeetingRecord): Promise<MeetingSummary> {
        const transcript = await MeetingStore.read_transcript(record.id);
        if (transcript === undefined || transcript.list_lines.length === 0) {
            throw new MeetingError("the meeting has no transcript to summarise");
        }
        const date = new Intl.DateTimeFormat("en-US", MeetingsWorker.MAP_DATE_FORMAT).format(record.started_at);
        const conversation_id = await raven.ask(MeetingSummary.prompt(record.title, date, transcript));
        const answer = await raven.wait(conversation_id);
        const summary = MeetingSummary.parse(answer.answer, MeetingSummary.timestamp(new Date()));
        if (summary === undefined) {
            throw new MeetingError("the summary came back in a form RollRook could not read");
        }
        return summary;
    }

    // Invitations

    private async refresh_upcoming(): Promise<void> {
        const now = new Date();
        let list_events: CalendarEvent[];
        try {
            list_events = await calendar.events(now, new Date(now.getTime() + MeetingsWorker.UPCOMING_DAYS * MeetingsWorker.DAY_MS));
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            console.error(`cannot read the calendar: ${err.message}`);
            return;
        }
        const list_upcoming: UpcomingEvent[] = [];
        for (const event of list_events) {
            const join = ScheduledJoins.of_event(event, now);
            if (join !== undefined && !ScheduledJoins.is_past(join, now)) {
                list_upcoming.push({ ...join, calendar: event.calendar });
            }
        }
        list_upcoming.sort((first: UpcomingEvent, second: UpcomingEvent) => first.starts_at.getTime() - second.starts_at.getTime());
        this.list_upcoming = list_upcoming.slice(0, MeetingsWorker.UPCOMING_LIMIT);
        this.changed();
    }

    private invite(event_id: string): void {
        const event = this.list_upcoming.find((candidate: UpcomingEvent) => candidate.event_id === event_id);
        if (event === undefined) {
            throw new MeetingError("that event is no longer in the calendar");
        }
        const now = new Date();
        const join: ScheduledJoin = {
            event_id: event.event_id,
            title: event.title,
            link: event.link,
            starts_at: event.starts_at,
            ends_at: event.ends_at,
        };
        this.list_scheduled = ScheduledJoins.pending([...this.list_scheduled.filter((known: ScheduledJoin) => known.event_id !== event_id), join], now);
        this.save_scheduled();
        this.arm_schedule();
        this.changed();
    }

    private cancel_invite(event_id: string): void {
        this.list_scheduled = this.list_scheduled.filter((join: ScheduledJoin) => join.event_id !== event_id);
        this.save_scheduled();
        this.arm_schedule();
        this.changed();
    }

    private save_scheduled(): void {
        MeetingStore.write_scheduled(this.list_scheduled).catch((err: unknown) => console.error(err));
    }

    private arm_schedule(): void {
        clearTimeout(this.schedule_timer);
        this.schedule_timer = undefined;
        const next = this.list_scheduled[0];
        if (next === undefined) {
            return;
        }
        const delay = Math.min(MeetingsWorker.SCHEDULE_CHECK_MAX_MS, Math.max(0, next.starts_at.getTime() - Date.now()));
        this.schedule_timer = setTimeout(() => this.join_due(), delay);
    }

    private join_due(): void {
        const now = new Date();
        const list_due = this.list_scheduled.filter((join: ScheduledJoin) => ScheduledJoins.is_due(join, now));
        this.list_scheduled = ScheduledJoins.pending(this.list_scheduled.filter((join: ScheduledJoin) => !list_due.includes(join)), now);
        this.save_scheduled();
        const due = list_due[0];
        if (due !== undefined) {
            this.join(due.link, { title: due.title, requester: "calendar", event_id: due.event_id }).catch((err: unknown) => {
                if (!(err instanceof MeetingError || err instanceof RollRookError)) {
                    throw err;
                }
                console.error(`cannot join ${due.title}: ${err.message}`);
            });
        }
        this.arm_schedule();
        this.changed();
    }

    // Accounts

    private async cookies(): Promise<BrowserCookie[]> {
        return browser.cookies({
            profile: MeetingsWorker.PROFILE,
            list_domains: SecretaryServices.LIST_SERVICES.flatMap((service: SecretaryService) => [...SecretaryServices.MAP_SIGN_OUT_DOMAINS[service]]),
        });
    }

    private async all_cookies(): Promise<BrowserCookie[]> {
        return browser.cookies({ profile: MeetingsWorker.PROFILE });
    }

    /** Read which accounts the secretary's browser is signed in to, from its cookies. */
    async refresh_accounts(): Promise<void> {
        if (this.is_reading_accounts) {
            return;
        }
        this.is_reading_accounts = true;
        this.changed();
        try {
            const list_cookies = await this.cookies();
            for (const service of SecretaryServices.LIST_SERVICES) {
                const state = SecretaryServices.state(service, list_cookies);
                const known = this.settings.map_accounts[service];
                const signed_out = state === "signedOut";
                this.settings.map_accounts[service] = {
                    name: signed_out ? "" : known?.name ?? "",
                    email: signed_out ? "" : known?.email ?? "",
                    state,
                    checked_at: new Date(),
                };
            }
            this.save_settings_soon();
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            console.error(`cannot read the secretary's accounts: ${err.message}`);
        } finally {
            this.is_reading_accounts = false;
            this.changed();
        }
    }

    private can_change_accounts(): void {
        if (this.live !== undefined) {
            throw new MeetingError(`${Secretary.display_name(this.settings)} is in a meeting; change its accounts once it leaves`);
        }
    }

    private async launch(): Promise<void> {
        await this.camera_chain;
        await browser.launch({ profile: MeetingsWorker.PROFILE, camera: MeetingStore.CAMERA_PATH });
    }

    private async sign_out(service: SecretaryService): Promise<void> {
        this.can_change_accounts();
        if (this.set_signing_out.has(service)) {
            return;
        }
        this.set_signing_out.add(service);
        delete this.map_account_problems[service];
        this.changed();
        let page_id: string | undefined = undefined;
        try {
            await this.launch();
            page_id = await browser.open(MeetingRunner.BLANK_URL, { profile: MeetingsWorker.PROFILE, is_background: true });
            if (!await this.sign_out_session(service, page_id)) {
                throw new MeetingError(`${SecretaryServices.MAP_TITLES[service]} kept the secretary's browser signed in; try again`);
            }
            this.settings.map_accounts[service] = { name: "", email: "", state: "signedOut", checked_at: new Date() };
            await MeetingStore.write_settings(this.settings);
        } catch (err: unknown) {
            if (!(err instanceof MeetingError || err instanceof RollRookError)) {
                throw err;
            }
            this.map_account_problems[service] = err.message;
        } finally {
            if (page_id !== undefined) {
                await MeetingsWorker.close_quietly(page_id);
            }
            this.set_signing_out.delete(service);
            this.changed();
        }
    }

    /** @returns whether the browser is no longer signed in to the service */
    private async sign_out_session(service: SecretaryService, page_id: string): Promise<boolean> {
        const list_doomed = SecretaryServices.cookies_to_sign_out(service, await this.all_cookies());
        await browser.delete_cookies(list_doomed.map((cookie: BrowserCookie) => ({ name: cookie.name, domain: cookie.domain })), MeetingsWorker.PROFILE);
        if (SecretaryServices.state(service, await this.cookies()) !== "signedIn") {
            return true;
        }
        await browser.navigate(page_id, SecretaryServices.MAP_SIGN_OUT_URLS[service]);
        for (let check = 0; check < MeetingsWorker.SIGN_OUT_CHECKS; check += 1) {
            await Pause.for(MeetingsWorker.SIGN_IN_POLL_MS);
            if (SecretaryServices.state(service, await this.cookies()) !== "signedIn") {
                return true;
            }
        }
        return false;
    }

    private begin_sign_in(service: SecretaryService, is_switch: boolean): void {
        this.can_change_accounts();
        this.sign_in_token += 1;
        const token = this.sign_in_token;
        delete this.map_account_problems[service];
        const known = this.settings.map_accounts[service];
        const previous: SecretaryAccount | undefined = is_switch ? known ?? { name: "", email: "", state: "signedIn", checked_at: new Date() } : undefined;
        this.sign_in = {
            service,
            stage: "starting",
            message: "",
            previous: previous === undefined ? undefined : { name: previous.name, email: previous.email },
            is_previous_still_signed_in: false,
        };
        this.changed();
        this.run_sign_in(service, previous, token).catch((err: unknown) => console.error(err));
    }

    private stage(token: number, change: Partial<SignInState>): boolean {
        if (token !== this.sign_in_token || this.sign_in === undefined) {
            return false;
        }
        this.sign_in = { ...this.sign_in, ...change };
        this.changed();
        return true;
    }

    private async run_sign_in(service: SecretaryService, previous: SecretaryAccount | undefined, token: number): Promise<void> {
        let page_id: string | undefined = undefined;
        try {
            await this.launch();
            page_id = await browser.open(MeetingRunner.BLANK_URL, { profile: MeetingsWorker.PROFILE, is_background: true });
            const rule = new SecretarySwitch(previous);
            if (previous !== undefined) {
                this.stage(token, { stage: "signing_out" });
                if (await this.sign_out_session(service, page_id)) {
                    rule.observe("signedOut");
                }
            }
            await browser.navigate(page_id, SecretaryServices.MAP_SIGN_IN_URLS[service]);
            await browser.focus(page_id);
            if (!this.stage(token, { stage: "waiting" })) {
                return;
            }
            const deadline = Date.now() + MeetingsWorker.SIGN_IN_LIMIT_MS;
            let polls_since_identity = MeetingsWorker.IDENTITY_EVERY;
            while (Date.now() < deadline) {
                await Pause.for(MeetingsWorker.SIGN_IN_POLL_MS);
                if (token !== this.sign_in_token) {
                    return;
                }
                const state = SecretaryServices.state(service, await this.cookies());
                rule.observe(state);
                if (state !== "signedIn") {
                    continue;
                }
                if (rule.needs_identity) {
                    polls_since_identity += 1;
                    if (polls_since_identity < MeetingsWorker.IDENTITY_EVERY) {
                        continue;
                    }
                    polls_since_identity = 0;
                }
                const identity = await this.read_identity(service);
                if (!rule.accepts(identity)) {
                    this.stage(token, { is_previous_still_signed_in: true });
                    continue;
                }
                this.settings.map_accounts[service] = { name: identity.name, email: identity.email, state: "signedIn", checked_at: new Date() };
                await MeetingStore.write_settings(this.settings);
                this.stage(token, { stage: "succeeded" });
                await MeetingsWorker.close_quietly(page_id);
                page_id = undefined;
                await Pause.for(MeetingsWorker.SUCCEEDED_LINGER_MS);
                if (token === this.sign_in_token) {
                    this.sign_in = undefined;
                    this.changed();
                }
                return;
            }
            this.stage(token, { stage: "failed", message: "The sign-in page waited too long. Try again when you are ready." });
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            this.stage(token, { stage: "failed", message: err.message });
        }
    }

    private async read_identity(service: SecretaryService): Promise<{ name: string; email: string }> {
        const unnamed = { name: "", email: "" };
        if (service !== "google") {
            return unnamed;
        }
        let page_id: string | undefined = undefined;
        try {
            page_id = await browser.open(SecretaryServices.GOOGLE_ACCOUNTS_URL, { profile: MeetingsWorker.PROFILE, is_background: true });
            let text = "";
            for (let attempt = 0; attempt < MeetingsWorker.IDENTITY_TRIES && text === ""; attempt += 1) {
                await Pause.for(MeetingsWorker.IDENTITY_PAUSE_MS);
                const value = await browser.evaluate(page_id, MeetingsWorker.BODY_TEXT);
                text = typeof value === "string" ? value : "";
            }
            return SecretaryServices.google_first_account(text) ?? unnamed;
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            console.error(`cannot read the Google account: ${err.message}`);
            return unnamed;
        } finally {
            if (page_id !== undefined) {
                await MeetingsWorker.close_quietly(page_id);
            }
        }
    }

    private async open_name_page(service: SecretaryService): Promise<void> {
        await this.launch();
        await browser.open(SecretaryServices.MAP_NAME_URLS[service], { profile: MeetingsWorker.PROFILE, is_background: false });
    }

    private static async close_quietly(page_id: string): Promise<void> {
        try {
            await browser.close(page_id);
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
        }
    }
}
