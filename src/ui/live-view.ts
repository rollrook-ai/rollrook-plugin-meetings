import type { MeetingRecording } from "../meeting/live-speech.js";
import type { MeetingRecord } from "../meeting/meeting-record.js";
import { MeetingRecords } from "../meeting/meeting-record.js";
import { Secretary } from "../meeting/secretary.js";
import type { MeetingsClient } from "../meetings-client.js";
import { Dom } from "./dom.js";
import { Icons } from "./icons.js";
import { Marks } from "./marks.js";
import { MeetingFormat } from "./meeting-format.js";

/**
 * The meeting the secretary is in: the secretary listening, its rings
 * following how loud the meeting is, how long it has been in, who speaks
 * now, who is there, lit while they speak, and Leave.
 */
export class LiveView {
    static readonly MARK_SIDE = 76;
    static readonly SOUND_LEVEL = 0.05;
    /** How fast the shown level follows the heard one, per second. */
    static readonly LEVEL_EASE = 9;
    static readonly LIST_RINGS = [0, 1, 2];

    readonly element = Dom.element("div", "live-view");
    private readonly phase = Dom.element("span", "live-phase");
    private readonly service = Dom.element("span", "live-service");
    private readonly title = Dom.element("h2", "live-title");
    private readonly listening = Dom.element("div", "listening-mark");
    private readonly list_rings: HTMLElement[] = [];
    private readonly mark = Marks.secretary("", undefined, LiveView.MARK_SIDE);
    private readonly clock = Dom.element("div", "live-clock");
    private readonly speaker = Dom.element("div", "speaker-chip");
    private readonly speaker_mark = Dom.element("span", "speaker-mark");
    private readonly speaker_text = Dom.element("span", "speaker-text");
    private readonly participants = Dom.element("div", "participant-flow");
    private readonly map_chips = new Map<string, HTMLElement>();
    private readonly leave = Dom.element("button", "leave-button");
    private readonly leave_label = Dom.element("span");
    private readonly client: MeetingsClient;
    private record: MeetingRecord | undefined = undefined;
    private shown_level = 0;
    private last_frame = 0;
    private frame: number | undefined = undefined;

    /**
     * @param client - the meetings
     */
    constructor(client: MeetingsClient) {
        this.client = client;
        const status = Dom.element("div", "live-status");
        status.append(Marks.live_pulse(), this.phase, Dom.element("span", "live-dot", "·"), this.service);
        for (const ring of LiveView.LIST_RINGS) {
            const element = Dom.element("span", "listening-ring");
            element.style.setProperty("--ring", String(ring));
            this.list_rings.push(element);
        }
        this.listening.append(...this.list_rings, this.mark);
        this.speaker.append(this.speaker_mark, this.speaker_text);
        this.leave.type = "button";
        this.leave.append(Dom.icon(Icons.STOP, "leave-icon"), this.leave_label);
        this.leave.addEventListener("click", () => {
            this.client.send({ type: "leave" }).catch((err: unknown) => console.error(err));
        });
        const heading = Dom.element("div", "live-heading");
        heading.append(status, this.title);
        const body = Dom.element("div", "live-body");
        body.append(heading, this.listening, this.clock, this.speaker, this.participants, this.leave);
        this.element.append(body);
        client.listen_recording(() => this.render_recording());
        setInterval(() => this.render_clock(), 1000);
    }

    /**
     * Show a live meeting.
     *
     * @param record - the meeting the secretary is in
     */
    show(record: MeetingRecord): void {
        const state = this.client.state;
        if (state === undefined) {
            return;
        }
        const is_new = this.record?.id !== record.id;
        this.record = record;
        const name = Secretary.display_name(state.settings);
        this.element.classList.toggle("is-in-call", record.phase === "in_call");
        LiveView.swap_text(this.phase, MeetingRecords.MAP_PHASE_TITLES[record.phase]);
        this.service.textContent = record.link.platform_title;
        this.title.textContent = record.title;
        Marks.fill_secretary(this.mark, Secretary.initials(state.settings), this.client.picture_url);
        this.listening.title = record.phase === "in_call" ? `${name} is listening` : MeetingRecords.MAP_PHASE_TITLES[record.phase];
        this.leave_label.textContent = record.phase === "leaving" ? "Leaving…" : "Leave Meeting";
        this.leave.disabled = record.phase === "leaving";
        this.leave.title = `${name} leaves; what it recorded stays`;
        if (is_new) {
            this.participants.replaceChildren();
            this.map_chips.clear();
        }
        this.render_clock();
        this.render_recording();
        this.start_motion();
    }

    /** Stop drawing while the view is not shown. */
    hide(): void {
        if (this.frame !== undefined) {
            cancelAnimationFrame(this.frame);
            this.frame = undefined;
        }
    }

    private static swap_text(element: HTMLElement, text: string): void {
        if (element.textContent === text) {
            return;
        }
        element.textContent = text;
        element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: "ease-out" });
    }

    private static level(recording: MeetingRecording): number {
        return Math.max(0, ...Object.values(recording.map_track_levels));
    }

    private render_clock(): void {
        const record = this.record;
        if (record === undefined || !this.element.isConnected) {
            return;
        }
        const now = new Date();
        const seconds = MeetingRecords.duration(record, now) ?? (now.getTime() - record.started_at.getTime()) / 1000;
        this.clock.textContent = MeetingFormat.clock(seconds);
    }

    private render_recording(): void {
        const record = this.record;
        if (record === undefined || !this.element.isConnected) {
            return;
        }
        const recording = this.client.recording;
        const list_names = recording.list_speaking_names;
        const is_in_call = record.phase === "in_call";
        let text: string;
        if (list_names.length > 0) {
            text = new Intl.ListFormat(MeetingFormat.LOCALE, { type: "conjunction" }).format(list_names);
        } else if (!is_in_call) {
            text = "Not in the call yet";
        } else {
            text = LiveView.level(recording) > LiveView.SOUND_LEVEL ? "Someone is speaking" : "Quiet";
        }
        if (this.speaker_text.textContent !== text) {
            const first = list_names[0];
            this.speaker_mark.replaceChildren(first === undefined ? Dom.icon(Icons.WAVE, "speaker-wave") : Marks.participant(first, undefined, 24));
            this.speaker_mark.classList.toggle("is-lit", first !== undefined);
            this.speaker.classList.toggle("has-speaker", first !== undefined);
            this.speaker_text.textContent = text;
            if (!Dom.is_reduced_motion()) {
                this.speaker_text.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: 300, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
            }
        }
        const set_speaking = new Set(list_names);
        const list_names_shown = [...record.list_participants];
        for (const name of recording.list_participants) {
            if (!list_names_shown.includes(name)) {
                list_names_shown.push(name);
            }
        }
        for (const name of list_names_shown) {
            let chip = this.map_chips.get(name);
            if (chip === undefined) {
                chip = Dom.element("span", "participant-chip is-new");
                chip.append(Marks.participant(name, undefined, 20), Dom.element("span", "participant-name", name));
                this.map_chips.set(name, chip);
                this.participants.append(chip);
                const added = chip;
                requestAnimationFrame(() => added.classList.remove("is-new"));
            }
            chip.classList.toggle("is-speaking", set_speaking.has(name));
        }
        this.participants.hidden = this.map_chips.size === 0;
    }

    private start_motion(): void {
        if (this.frame !== undefined) {
            return;
        }
        const step = (time: number): void => {
            this.frame = undefined;
            if (!this.element.isConnected || this.record === undefined) {
                return;
            }
            const elapsed = this.last_frame === 0 ? 0 : Math.min(0.1, (time - this.last_frame) / 1000);
            this.last_frame = time;
            const level = this.record.phase === "in_call" ? Math.min(1, LiveView.level(this.client.recording)) : 0;
            const is_still = Dom.is_reduced_motion();
            this.shown_level += (level - this.shown_level) * Math.min(1, elapsed * LiveView.LEVEL_EASE);
            const breath = is_still ? 0.5 : (Math.sin(time / 1000 * 1.3) + 1) / 2;
            for (const [index, ring] of this.list_rings.entries()) {
                const reach = 0.56 + 0.1 * index + (0.05 + 0.16 * index) * this.shown_level + 0.025 * breath;
                ring.style.transform = `scale(${reach.toFixed(4)})`;
                ring.style.opacity = ((0.5 + this.shown_level) / 1.5).toFixed(3);
            }
            this.mark.style.transform = `scale(${(1 + 0.04 * this.shown_level).toFixed(4)})`;
            this.frame = requestAnimationFrame(step);
        };
        this.frame = requestAnimationFrame(step);
    }
}
