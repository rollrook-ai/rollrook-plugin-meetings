import { FailedError, ModelsApi, PermissionError, RollRookError, UnknownMethodError, browser, calendar, events, files, mentions, models, raven } from "@rollrook-ai/sdk";
import type { BrowserCookie, CalendarEvent, LocalModel, MentionItem, ModelPolicy } from "@rollrook-ai/sdk";
import { MeetingFiles } from "../processing/meeting-files.js";
import { MeetingProcessor } from "../processing/meeting-processor.js";
import { MeetingSummary } from "../processing/meeting-summary.js";
import { ProcessingError } from "../processing/processing-error.js";
import hook_text from "../assets/hook.js?raw";
import tools_text from "../assets/page-tools.js?raw";
import selectors_json from "../assets/selectors.json";
import { CalendarMeetings } from "./calendar-meetings.js";
import type { CalendarOccurrence } from "./calendar-meetings.js";
import { CameraFrame } from "./camera-frame.js";
import type { FramePicture } from "./camera-frame.js";
import { LiveSpeech } from "./live-speech.js";
import type { MeetingRecording } from "./live-speech.js";
import { MeetingError } from "./meeting-error.js";
import { MeetingIndex } from "./meeting-index.js";
import { MeetingJson } from "./meeting-json.js";
import { MeetingLink } from "./meeting-link.js";
import { MeetingMentions } from "./meeting-mentions.js";
import { Pause } from "./meeting-page.js";
import type { MeetingPhase, MeetingRecord, MeetingRequester } from "./meeting-record.js";
import { MeetingRecords } from "./meeting-record.js";
import { MeetingRunner } from "./meeting-runner.js";
import type { MeetingRunOutcome } from "./meeting-runner.js";
import { MeetingCall } from "./meeting-selectors.js";
import type { MeetingSelectors } from "./meeting-selectors.js";
import { MeetingStore } from "./meeting-store.js";
import type { MeetingContents, MeetingToolHost } from "./meeting-tools.js";
import { MeetingsSync } from "./meetings-sync.js";
import type { MeetingCommand, MeetingsState, ReadyModel, SyncMessage, UpcomingEvent } from "./meetings-sync.js";
import type { ScheduledJoin } from "./scheduled-join.js";
import { ScheduledJoins } from "./scheduled-join.js";
import { SecretaryAccounts } from "./secretary-accounts.js";
import { SecretaryWindow } from "./secretary-window.js";
import type { JoinMode, MeetingSettings, SecretaryService } from "./secretary.js";
import { Secretary, SecretaryServices } from "./secretary.js";

/**
 * The background view's model of the secretary: its settings and
 * accounts, the meetings it attended and the one it is in, the
 * invitations it holds, the processing of recordings into transcripts and
 * minutes, and its own browser. It alone writes the meetings' files and
 * tells the views every change.
 */
export class MeetingsWorker implements MeetingToolHost {
    /** The browser profile the secretary signs in with and attends with an account; it holds the sign-ins carried over from the app. */
    static readonly ACCOUNT_PROFILE = Secretary.MAP_PROFILES.account;
    /** The browser profile the secretary attends as a guest, never signed in to Google or Zoom. */
    static readonly GUEST_PROFILE = Secretary.MAP_PROFILES.guest;
    static readonly QUIT_OUTCOME = "RollRook quit during the meeting";
    static readonly UPCOMING_DAYS = 7;
    static readonly UPCOMING_LIMIT = 24;
    static readonly UPCOMING_REFRESH_MS = 10 * 60 * 1000;
    /** How long after an occurrence starts the calendar is read again to keep it. */
    static readonly START_SETTLE_MS = 5000;
    static readonly RETENTION_CHECK_MS = 6 * 60 * 60 * 1000;
    static readonly SCHEDULE_CHECK_MAX_MS = 60 * 60 * 1000;
    static readonly BROADCAST_DELAY_MS = 40;
    static readonly RECORDING_EVERY_MS = 250;
    static readonly SAVE_DELAY_MS = 400;
    /** The longest title a meeting added by hand may have. */
    static readonly TITLE_LENGTH_MAX = 200;
    /** The most notes or pasted minutes a meeting keeps, in characters. */
    static readonly TEXT_LENGTH_MAX = 400_000;
    /** A meeting added by hand's id, as `MeetingRecords.manual_id` makes it. */
    static readonly MANUAL_ID_PATTERN = /^manual-[0-9-]+$/;
    static readonly DAY_MS = 86_400_000;
    static readonly SPEECH_KIND = "speech-to-text";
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
    /** The calendar occurrences whose meeting the user deleted, each key with its start, never kept again. */
    private map_dismissed = new Map<string, Date>();
    private calendar_chain: Promise<void> = Promise.resolve();
    private calendar_timer: ReturnType<typeof setTimeout> | undefined = undefined;
    private readonly read_events: (start: Date, end: Date) => Promise<CalendarEvent[]>;
    private join_problem: string | undefined = undefined;
    private list_models: LocalModel[] = [];
    private policy: ModelPolicy | undefined = undefined;
    private paused_reason: string | undefined = undefined;
    private is_browser_installed = true;
    private runner: MeetingRunner | undefined = undefined;
    private processing_id: string | undefined = undefined;
    private broadcast_timer: ReturnType<typeof setTimeout> | undefined = undefined;
    private save_timer: ReturnType<typeof setTimeout> | undefined = undefined;
    private schedule_timer: ReturnType<typeof setTimeout> | undefined = undefined;
    private recording_timer: ReturnType<typeof setInterval> | undefined = undefined;
    private camera_chain: Promise<void> = Promise.resolve();
    private index_chain: Promise<unknown> = Promise.resolve();
    /** The mention items last published, as JSON, so an unchanged list is not sent again. */
    private published_mentions = "";
    /** Whether this RollRook takes mention items; false once it refused them. */
    private is_mentioning = true;
    private readonly map_selectors: Map<string, MeetingSelectors> = MeetingCall.read(selectors_json);
    private readonly accounts = new SecretaryAccounts({
        host: {
            settings: () => this.settings,
            is_in_meeting: () => this.live !== undefined,
            launch_browser: () => this.launch_browser(MeetingsWorker.ACCOUNT_PROFILE),
            hide_browser: () => SecretaryWindow.hide(MeetingsWorker.ACCOUNT_PROFILE),
            write_settings: () => MeetingStore.write_settings(this.settings),
            save_settings_soon: () => this.save_settings_soon(),
            changed: () => this.changed(),
        },
        browser,
        profile: MeetingsWorker.ACCOUNT_PROFILE,
    });

    /**
     * @param options - where the calendar's events come from; the Mac's calendars through RollRook when left out
     */
    constructor(options: { read_events?: (start: Date, end: Date) => Promise<CalendarEvent[]> } = {}) {
        this.read_events = options.read_events ?? ((start: Date, end: Date) => calendar.events(start, end));
    }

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
        this.map_dismissed = await MeetingStore.read_dismissed();
        this.list_scheduled = ScheduledJoins.pending(await MeetingStore.read_scheduled(), new Date());
        this.arm_schedule();
        this.changed();
        await Promise.all([
            this.read_models(),
            this.read_browser_status(),
            this.sync_calendar(),
            this.render_camera(),
        ]);
        this.changed();
        this.process_waiting();
        setInterval(() => this.sync_calendar().catch((err: unknown) => console.error(err)), MeetingsWorker.UPCOMING_REFRESH_MS);
        setInterval(() => this.apply_retention().catch((err: unknown) => console.error(err)), MeetingsWorker.RETENTION_CHECK_MS);
        await this.accounts.refresh();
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
            sign_in: this.accounts.sign_in,
            list_signing_out: [...this.accounts.set_signing_out],
            map_account_problems: { ...this.accounts.map_account_problems },
            is_reading_accounts: this.accounts.is_reading_accounts,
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

    async read_documents(meeting_id: string): Promise<MeetingContents> {
        return {
            transcript: await MeetingStore.read_transcript(meeting_id),
            summary: await MeetingStore.read_summary(meeting_id),
            notes: await MeetingStore.read_notes(meeting_id),
            pasted_minutes: await MeetingStore.read_pasted_minutes(meeting_id),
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
            this.broadcast_now();
            await MeetingsSync.send({ type: "done", command_id: message.command_id });
        } catch (err: unknown) {
            if (!(err instanceof MeetingError || err instanceof RollRookError)) {
                throw err;
            }
            await MeetingsSync.send({ type: "refused", command_id: message.command_id, message: err.message });
        }
    }

    /**
     * Do what a view asks.
     *
     * @param command - the view's command
     * @throws MeetingError when it cannot be done, said so the user can read it
     */
    async run_command(command: MeetingCommand): Promise<void> {
        switch (command.type) {
            case "join": {
                const link = MeetingLink.parse(command.link);
                if (link === undefined) {
                    throw new MeetingError(`${command.link} is not a Google Meet or Zoom meeting link`);
                }
                await this.join(link, {
                    title: typeof command.title === "string" && command.title.trim() !== "" ? command.title : undefined,
                    requester: "user",
                    join_mode: Secretary.LIST_JOIN_MODES.find((candidate: JoinMode) => candidate === command.join_mode),
                    event_id: typeof command.event_id === "string" ? command.event_id : undefined,
                    occurrence_start: MeetingJson.read_date(command.occurrence_start),
                });
                break;
            }
            case "leave":
                this.leave();
                break;
            case "show_meeting":
                await this.show_meeting();
                break;
            case "invite":
                this.invite(command.event_id, MeetingJson.read_date(command.starts_at));
                break;
            case "cancel_invite":
                this.cancel_invite(command.event_id, MeetingJson.read_date(command.starts_at));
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
            case "join_mode": {
                const join_mode = Secretary.LIST_JOIN_MODES.find((candidate: JoinMode) => candidate === command.join_mode);
                if (join_mode !== undefined && SecretaryServices.LIST_SERVICES.includes(command.service)) {
                    this.settings.map_join_modes[command.service] = join_mode;
                    this.save_settings_soon();
                    this.changed();
                }
                break;
            }
            case "model":
                this.settings.transcription_model = command.model_id;
                this.save_settings_soon();
                this.changed();
                this.process_waiting();
                break;
            case "sign_in":
                this.accounts.begin_sign_in(command.service, command.is_switch);
                break;
            case "sign_out":
                await this.accounts.sign_out(command.service);
                break;
            case "dismiss_sign_in":
                this.accounts.dismiss_sign_in();
                break;
            case "show_sign_in":
                await this.accounts.show_sign_in();
                break;
            case "open_name_page":
                await this.accounts.open_name_page(command.service);
                break;
            case "refresh_accounts":
                await this.accounts.refresh();
                break;
            case "refresh_upcoming":
                await this.sync_calendar();
                break;
            case "create_meeting":
                await this.add_by_hand(command);
                break;
            case "notes":
                await this.write_notes(command.meeting_id, command.text);
                break;
            case "minutes":
                await this.write_minutes(command.meeting_id, command.text);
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
        this.publish_mentions().catch((err: unknown) => console.error(err));
    }

    /** Offer the meetings to `@` in the assistant, when they changed and this RollRook takes them. */
    private async publish_mentions(): Promise<void> {
        if (!this.is_mentioning) {
            return;
        }
        const list_items: MentionItem[] = MeetingMentions.items(this.all_meetings());
        const published = JSON.stringify(list_items);
        if (published === this.published_mentions) {
            return;
        }
        this.published_mentions = published;
        try {
            await mentions.publish(list_items);
        } catch (err: unknown) {
            if (err instanceof UnknownMethodError || err instanceof PermissionError) {
                this.is_mentioning = false;
                return;
            }
            throw err;
        }
    }

    /**
     * @returns every meeting kept, the live one first
     */
    private all_meetings(): MeetingRecord[] {
        const live = this.live;
        return live === undefined ? this.list_meetings : [live, ...this.list_meetings.filter((record: MeetingRecord) => record.id !== live.id)];
    }

    /**
     * Give the next meeting index, keeping the next number before it is used, one at a time.
     *
     * @returns the index
     */
    private allocate_index(): Promise<string> {
        const allocated = this.index_chain.then(async () => {
            const next = MeetingIndex.next(await MeetingStore.read_index_counter(), this.all_meetings());
            await MeetingStore.write_index_counter(next + 1);
            return MeetingIndex.format(next);
        });
        this.index_chain = allocated.catch(() => undefined);
        return allocated;
    }

    /** Give every meeting kept without an index one, oldest first: those kept before indices, once. */
    private async index_meetings(): Promise<void> {
        const next = MeetingIndex.next(await MeetingStore.read_index_counter(), this.list_meetings);
        const list_given = MeetingIndex.assign_missing(this.list_meetings, next);
        if (list_given.length === 0) {
            return;
        }
        await MeetingStore.write_index_counter(next + list_given.length);
        for (const record of list_given) {
            await MeetingStore.save(record);
        }
    }

    // Meetings added by hand, notes and pasted minutes

    /**
     * Keep a meeting the user added by hand, or add to the one kept that it
     * is: the same link or title at about the same time, such as a meeting
     * from the calendar the secretary did not attend.
     *
     * @param command - what the user entered
     * @returns the meeting kept or added to
     */
    async add_by_hand(command: Extract<MeetingCommand, { type: "create_meeting" }>): Promise<MeetingRecord> {
        const title = [...command.title.trim()].slice(0, MeetingsWorker.TITLE_LENGTH_MAX).join("");
        const started_at = MeetingJson.read_date(command.started_at);
        const ended_at = command.ended_at === undefined ? undefined : MeetingJson.read_date(command.ended_at);
        const link_text = typeof command.link === "string" ? command.link.trim() : "";
        const link = link_text === "" ? undefined : MeetingLink.recognise(link_text);
        const list_attendees = Array.isArray(command.list_attendees) ? command.list_attendees.filter((name: unknown): name is string => typeof name === "string") : [];
        if (title === "") {
            throw new MeetingError("a meeting needs a title");
        }
        if (started_at === undefined) {
            throw new MeetingError("a meeting needs the time it started");
        }
        if (ended_at !== undefined && ended_at < started_at) {
            throw new MeetingError("a meeting cannot end before it starts");
        }
        if (link_text !== "" && link === undefined) {
            throw new MeetingError(`${link_text} is not a Google Meet, Zoom, Teams or Webex meeting link`);
        }
        const same = this.all_meetings().find((record: MeetingRecord) => record.id === command.meeting_id)
            ?? CalendarMeetings.same_by_hand(this.all_meetings(), { title, started_at, link });
        let record: MeetingRecord;
        if (same !== undefined) {
            record = same;
            MeetingRecords.add_names(record.list_participants, list_attendees);
            if (record.link === undefined && link !== undefined) {
                record.link = link;
            }
            await MeetingStore.save(record);
        } else {
            if (!MeetingsWorker.MANUAL_ID_PATTERN.test(command.meeting_id)) {
                throw new MeetingError("that meeting is kept already");
            }
            record = MeetingRecords.manual({
                id: command.meeting_id,
                index: await this.allocate_index(),
                title,
                link,
                started_at,
                ended_at,
                list_attendees,
            });
            await MeetingStore.save(record);
            this.list_meetings = MeetingsWorker.newest_first([...this.list_meetings, record]);
        }
        if (typeof command.minutes === "string" && command.minutes.trim() !== "") {
            await this.write_minutes(record.id, command.minutes);
        }
        this.changed();
        return record;
    }

    private static newest_first(list_records: MeetingRecord[]): MeetingRecord[] {
        return list_records.sort((first: MeetingRecord, second: MeetingRecord) => second.started_at.getTime() - first.started_at.getTime());
    }

    private kept(meeting_id: string): MeetingRecord {
        const record = this.all_meetings().find((candidate: MeetingRecord) => candidate.id === meeting_id);
        if (record === undefined) {
            throw new MeetingError("that meeting is no longer kept");
        }
        return record;
    }

    private async write_notes(meeting_id: string, text: string): Promise<void> {
        const record = this.kept(meeting_id);
        const kept_text = String(text).slice(0, MeetingsWorker.TEXT_LENGTH_MAX);
        await MeetingStore.write_notes(meeting_id, kept_text);
        record.notes_updated_at = kept_text.trim() === "" ? undefined : new Date();
        await MeetingStore.save(record);
        this.changed();
    }

    private async write_minutes(meeting_id: string, text: string): Promise<void> {
        const record = this.kept(meeting_id);
        const kept_text = String(text).slice(0, MeetingsWorker.TEXT_LENGTH_MAX);
        await MeetingStore.write_pasted_minutes(meeting_id, kept_text);
        record.minutes_pasted_at = kept_text.trim() === "" ? undefined : new Date();
        await MeetingStore.save(record);
        this.changed();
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

    /** Draw the camera frame into `camera.png`, and show it to the browsers that run. */
    private render_camera(): Promise<void> {
        this.camera_chain = this.camera_chain.then(async () => {
            const picture = this.picture_version === 0 ? undefined : await MeetingsWorker.load_picture(MeetingStore.PICTURE_PATH);
            const canvas = document.createElement("canvas");
            CameraFrame.draw(canvas, Secretary.initials(this.settings), picture);
            await files.write_bytes(MeetingStore.CAMERA_PATH, await CameraFrame.png(canvas));
            for (const profile of [MeetingsWorker.GUEST_PROFILE, MeetingsWorker.ACCOUNT_PROFILE]) {
                if ((await browser.status(profile)).is_running) {
                    await browser.set_camera(MeetingStore.CAMERA_PATH, profile);
                }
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
            this.is_browser_installed = (await browser.status(MeetingsWorker.ACCOUNT_PROFILE)).is_installed;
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
        this.list_meetings = MeetingsWorker.newest_first(list_read);
        await this.index_meetings();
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
     * Send the secretary to a meeting; it attends one at a time, as a guest
     * or with the service's account as the settings say, unless told which.
     *
     * @param link - the meeting
     * A meeting kept that it has not recorded and that is the same occurrence
     * or link at about this time (one from the calendar, added by hand, or
     * one it failed to get into) goes on as that meeting rather than a new one.
     *
     * @param link - the meeting
     * @param options - its title, the calendar occurrence it is for, who asked, and how to join when not as the settings say
     * @returns the meeting as it starts
     */
    async join(link: MeetingLink, options: {
        title: string | undefined;
        requester: MeetingRequester;
        event_id?: string;
        occurrence_start?: Date;
        join_mode?: JoinMode;
    }): Promise<MeetingRecord> {
        this.refuse_while_live();
        const platform = link.platform;
        const selectors = MeetingLink.is_joinable_platform(platform) ? this.map_selectors.get(platform) : undefined;
        if (!MeetingLink.is_joinable_platform(platform) || selectors === undefined) {
            throw new MeetingError(`the plugin has no way into ${link.platform_title}`);
        }
        await this.read_browser_status();
        if (!this.is_browser_installed) {
            throw new MeetingError("Google Chrome is not in Applications; the secretary attends in a Chrome of its own");
        }
        const join_mode = options.join_mode ?? Secretary.join_mode(this.settings, platform);
        const display_name = Secretary.display_name(this.settings);
        const secretary_name = Secretary.shown_name(this.settings, platform, join_mode);
        const resumable = (): MeetingRecord | undefined => CalendarMeetings.resumable(this.list_meetings, {
            link,
            event_id: options.event_id,
            occurrence_start: options.occurrence_start,
            now: new Date(),
        });
        const first_kept = resumable();
        const index = first_kept === undefined ? await this.allocate_index() : first_kept.index;
        this.refuse_while_live();
        const kept = first_kept ?? resumable();
        const record = kept === undefined
            ? MeetingRecords.start({
                index,
                link,
                title: options.title ?? MeetingRecords.default_title(link),
                event_id: options.event_id,
                occurrence_start: options.occurrence_start,
                requester: options.requester,
                secretary_name,
                join_mode,
                started_at: new Date(),
            })
            : MeetingRecords.resume(kept, { link, requester: options.requester, secretary_name, join_mode, started_at: new Date() });
        if (kept !== undefined) {
            record.index = record.index ?? index;
            this.list_meetings = this.list_meetings.filter((known: MeetingRecord) => known.id !== kept.id);
        }
        await MeetingStore.save(record);
        const folder = MeetingStore.folder(record.id);
        const runner = new MeetingRunner({
            platform,
            url: link.join_url_named(display_name),
            selectors,
            hook_source: MeetingRunner.hook_source(hook_text, platform, selectors),
            tools_source: tools_text,
            display_name,
            folder,
            profile: Secretary.MAP_PROFILES[join_mode],
            admission_limit_ms: MeetingRunner.ADMISSION_LIMIT_MS,
            call_limit_ms: MeetingRunner.CALL_LIMIT_MS,
        }, {
            browser,
            files,
            clock: Pause.REAL_CLOCK,
            on_phase: (phase: MeetingPhase) => this.apply_phase(record.id, phase),
            is_browser_hidden: () => SecretaryWindow.is_hidden(Secretary.MAP_PROFILES[join_mode]),
            show_page: (page_id: string) => browser.focus(page_id),
            hide_browser: () => SecretaryWindow.hide(Secretary.MAP_PROFILES[join_mode]),
        });
        this.join_problem = undefined;
        this.live = record;
        this.runner = runner;
        this.speech = new LiveSpeech();
        this.changed();
        this.recording_timer = setInterval(() => this.send_recording(), MeetingsWorker.RECORDING_EVERY_MS);
        this.attend(record, runner).catch((err: unknown) => console.error(err));
        return record;
    }

    private refuse_while_live(): void {
        if (this.live !== undefined) {
            throw new MeetingError(`the secretary is already in ${this.live.title}; it attends one meeting at a time`);
        }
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

    /** Bring the secretary's meeting window forward, for a check only a person can finish. */
    private async show_meeting(): Promise<void> {
        const page_id = this.runner?.page_id;
        if (page_id === undefined) {
            throw new MeetingError("the secretary has no meeting window open");
        }
        await browser.focus(page_id);
    }

    private async attend(started: MeetingRecord, runner: MeetingRunner): Promise<void> {
        const meeting_id = started.id;
        const join_mode = started.join_mode ?? "account";
        const profile = Secretary.MAP_PROFILES[join_mode];
        let outcome: MeetingRunOutcome;
        try {
            await this.launch_browser(profile);
            if (join_mode === "guest" || this.accounts.sign_in === undefined) {
                await SecretaryWindow.hide(profile);
            }
            const platform = started.link?.platform;
            if (join_mode === "guest" && platform !== undefined && MeetingLink.is_joinable_platform(platform)) {
                await this.sign_out_guest(SecretaryServices.of_platform(platform));
            }
            outcome = await runner.run();
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            outcome = { phase: "failed", joined_at: undefined, ended_at: new Date(), reason: err.message, refusal: undefined };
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
        record.refusal = outcome.refusal;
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
        const record = this.list_meetings.find((candidate: MeetingRecord) => candidate.id === meeting_id);
        await MeetingStore.delete(meeting_id);
        this.list_meetings = this.list_meetings.filter((candidate: MeetingRecord) => candidate.id !== meeting_id);
        if (record?.event_id !== undefined && record.occurrence_start !== undefined) {
            this.map_dismissed.set(CalendarMeetings.key(record.event_id, record.occurrence_start), record.occurrence_start);
            await MeetingStore.write_dismissed(this.map_dismissed);
        }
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
        const platform = record.link?.platform;
        if (platform === undefined || !MeetingLink.is_joinable_platform(platform)) {
            record.transcript_state = undefined;
            record.summary_state = undefined;
            this.update(record);
            return;
        }
        if (record.transcript_state !== "done") {
            record.transcript_state = "working";
            record.step_problem = undefined;
            this.update(record);
            const chosen = this.ready_models().find((model: ReadyModel) => model.id === this.settings.transcription_model);
            try {
                const transcript = await MeetingProcessor.run({
                    folder: MeetingStore.folder(record.id),
                    platform,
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

    /**
     * Read the calendar from the backfill's start to a week ahead, one read
     * at a time: list the meetings ahead the secretary can be invited to,
     * and keep every meeting that started and is not kept yet.
     *
     * @param now - the moment
     */
    sync_calendar(now: Date = new Date()): Promise<void> {
        this.calendar_chain = this.calendar_chain.then(() => this.read_calendar(now));
        return this.calendar_chain;
    }

    private async read_calendar(now: Date): Promise<void> {
        const window_start = new Date(now.getTime() - CalendarMeetings.BACKFILL_DAYS * MeetingsWorker.DAY_MS);
        let list_events: CalendarEvent[];
        try {
            list_events = await this.read_events(window_start, new Date(now.getTime() + MeetingsWorker.UPCOMING_DAYS * MeetingsWorker.DAY_MS));
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            console.error(`cannot read the calendar: ${err.message}`);
            return;
        }
        const list_occurrences = CalendarMeetings.occurrences(list_events);
        this.list_upcoming = list_occurrences
            .filter((occurrence: CalendarOccurrence) => occurrence.link.is_joinable && occurrence.starts_at.getTime() > now.getTime())
            .slice(0, MeetingsWorker.UPCOMING_LIMIT)
            .map((occurrence: CalendarOccurrence) => ({
                event_id: occurrence.event_id,
                title: occurrence.title,
                starts_at: occurrence.starts_at,
                ends_at: occurrence.ends_at,
                link: occurrence.link,
                calendar: occurrence.calendar,
            }));
        await this.keep_occurrences(list_occurrences, window_start, now, list_events.length > 0);
        this.arm_calendar(list_occurrences, now);
        this.changed();
    }

    /** Keep each occurrence that started and no meeting kept is, tie and move those that are, and let go of those whose event is gone. */
    private async keep_occurrences(list_occurrences: CalendarOccurrence[], window_start: Date, now: Date, may_remove: boolean): Promise<void> {
        for (const [key, starts_at] of [...this.map_dismissed]) {
            if (starts_at < window_start) {
                this.map_dismissed.delete(key);
            }
        }
        const plan = CalendarMeetings.plan({
            list_records: this.all_meetings(),
            list_occurrences,
            set_dismissed: new Set(this.map_dismissed.keys()),
            window_start,
            now,
            may_remove,
        });
        for (const record of plan.list_updated) {
            await MeetingStore.save(record);
        }
        for (const record of plan.list_removed) {
            await MeetingStore.delete(record.id);
        }
        const set_removed = new Set(plan.list_removed);
        this.list_meetings = this.list_meetings.filter((record: MeetingRecord) => !set_removed.has(record));
        for (const occurrence of plan.list_new) {
            const is_kept = (): boolean => this.all_meetings().some((record: MeetingRecord) => CalendarMeetings.covers(record, occurrence));
            if (is_kept()) {
                continue;
            }
            const index = await this.allocate_index();
            if (is_kept()) {
                continue;
            }
            const record = MeetingRecords.from_calendar({
                index,
                event_id: occurrence.event_id,
                title: occurrence.title,
                link: occurrence.link,
                starts_at: occurrence.starts_at,
                ends_at: occurrence.ends_at,
                list_attendees: occurrence.list_attendees,
            });
            await MeetingStore.save(record);
            this.list_meetings = MeetingsWorker.newest_first([...this.list_meetings, record]);
        }
        await MeetingStore.write_dismissed(this.map_dismissed);
    }

    /** Read the calendar again just after the next meeting starts, so it is kept as it begins. */
    private arm_calendar(list_occurrences: readonly CalendarOccurrence[], now: Date): void {
        clearTimeout(this.calendar_timer);
        this.calendar_timer = undefined;
        const next = list_occurrences.find((occurrence: CalendarOccurrence) => occurrence.starts_at.getTime() > now.getTime());
        if (next === undefined) {
            return;
        }
        const delay = next.starts_at.getTime() - now.getTime() + MeetingsWorker.START_SETTLE_MS;
        if (delay < MeetingsWorker.UPCOMING_REFRESH_MS) {
            this.calendar_timer = setTimeout(() => this.sync_calendar().catch((err: unknown) => console.error(err)), delay);
        }
    }

    private invite(event_id: string, starts_at: Date | undefined): void {
        const event = this.list_upcoming.find((candidate: UpcomingEvent) =>
            candidate.event_id === event_id && (starts_at === undefined || candidate.starts_at.getTime() === starts_at.getTime()));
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
        this.list_scheduled = ScheduledJoins.pending([...this.list_scheduled.filter((known: ScheduledJoin) => !ScheduledJoins.is_same(known, join)), join], now);
        this.save_scheduled();
        this.arm_schedule();
        this.changed();
    }

    private cancel_invite(event_id: string, starts_at: Date | undefined): void {
        this.list_scheduled = this.list_scheduled.filter((join: ScheduledJoin) =>
            !(join.event_id === event_id && (starts_at === undefined || join.starts_at.getTime() === starts_at.getTime())));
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
            this.join(due.link, { title: due.title, requester: "calendar", event_id: due.event_id, occurrence_start: due.starts_at }).catch((err: unknown) => {
                if (!(err instanceof MeetingError || err instanceof RollRookError)) {
                    throw err;
                }
                console.error(`cannot join ${due.title}: ${err.message}`);
            });
        }
        this.arm_schedule();
        this.changed();
    }

    private async launch_browser(profile: string): Promise<void> {
        await this.camera_chain;
        await SecretaryWindow.launch(profile, MeetingStore.CAMERA_PATH);
    }

    /**
     * Make sure the guest browser is signed in to nothing on the service, so
     * the meeting shows the secretary's own name: when someone signed in
     * there with the window shown, that session's cookies go.
     *
     * @param service - the service the meeting is on
     */
    private async sign_out_guest(service: SecretaryService): Promise<void> {
        const profile = MeetingsWorker.GUEST_PROFILE;
        const list_cookies = await browser.cookies({ profile, list_domains: [...SecretaryServices.MAP_SIGN_OUT_DOMAINS[service]] });
        if (SecretaryServices.state(service, list_cookies) === "signedOut") {
            return;
        }
        const list_doomed = SecretaryServices.cookies_to_sign_out(service, await browser.cookies({ profile }));
        await browser.delete_cookies(list_doomed.map((cookie: BrowserCookie) => ({ name: cookie.name, domain: cookie.domain })), profile);
    }
}
