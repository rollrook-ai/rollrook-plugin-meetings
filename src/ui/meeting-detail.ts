import { assets, calendar, ui } from "@rollrook-ai/sdk";
import type { CalendarAttendee, CalendarEvent, Person } from "@rollrook-ai/sdk";
import type { MeetingSummary, SummaryAction, SummaryTopic } from "../processing/meeting-summary.js";
import type { MeetingTranscript, SpeakerTurn } from "../processing/meeting-transcript.js";
import { MeetingJson } from "../meeting/meeting-json.js";
import type { MeetingRecord, MeetingRequester } from "../meeting/meeting-record.js";
import { MeetingRecords } from "../meeting/meeting-record.js";
import type { MeetingsState } from "../meeting/meetings-sync.js";
import { Secretary, SecretaryServices } from "../meeting/secretary.js";
import type { MeetingDocuments, MeetingsClient } from "../meetings-client.js";
import { Dom } from "./dom.js";
import { Icons } from "./icons.js";
import { Marks } from "./marks.js";
import { MeetingFormat } from "./meeting-format.js";
import { MeetingList } from "./meeting-list.js";
import { Menu } from "./menu.js";
import { NotesEditor } from "./notes-editor.js";
import { PastedMinutes } from "./pasted-minutes.js";
import { Segmented } from "./segmented.js";

/** Someone the detail lists: who spoke, who was seen, who was invited. */
export interface MeetingParticipant {
    name: string;
    address: string | undefined;
    person: Person | undefined;
    speaking_seconds: number | undefined;
}

/**
 * A meeting the secretary attended or the user added by hand: what it was,
 * its index, where its transcript and minutes stand, and either its summary
 * (overview, facts, pasted minutes, the user's notes, participants,
 * conversation, the assistant's minutes) or its transcript.
 */
export class MeetingDetail {
    static readonly MAP_REQUESTERS: Readonly<Record<MeetingRequester, string>> = {
        user: "You",
        agent: "A code agent",
        calendar: "Calendar invite",
    };
    static readonly COPIED_MS = 1600;
    static readonly ASSISTANT_SOURCE = "By the assistant";
    /** How long before a meeting starts the secretary may be sent from its page. */
    static readonly SEND_EARLY_MS = 15 * 60 * 1000;
    static readonly CALENDAR_TITLE = "From the calendar";

    readonly element = Dom.element("div", "detail-view");
    private readonly scroller = Dom.element("div", "detail-scroller");
    private readonly content = Dom.element("div", "detail-content");
    private readonly minutes_host = Dom.element("div", "minutes-host");
    private readonly upper = Dom.element("div", "detail-part");
    private readonly lower = Dom.element("div", "detail-part");
    private readonly notes: NotesEditor;
    private readonly pasted: PastedMinutes;
    private copied_key: string | undefined = undefined;
    private readonly tabs: Segmented;
    private readonly client: MeetingsClient;
    private tab: "summary" | "transcript" = "summary";
    private shown_id: string | undefined = undefined;
    private is_minutes_open = true;
    private copied_until = 0;

    /**
     * @param client - the meetings
     * @param on_deleted - called when the user deletes the meeting shown
     */
    constructor(client: MeetingsClient, private readonly on_deleted: () => void) {
        this.client = client;
        this.tabs = new Segmented({
            label: "Show",
            list_choices: [{ key: "summary", label: "Summary" }, { key: "transcript", label: "Transcript" }],
            class_name: "segmented detail-tabs",
            on_select: (key: string) => {
                this.tab = key === "transcript" ? "transcript" : "summary";
                this.client_changed();
            },
        });
        this.notes = new NotesEditor((meeting_id: string, text: string) => this.send_text("notes", meeting_id, text));
        this.pasted = new PastedMinutes((meeting_id: string, text: string) => this.send_text("minutes", meeting_id, text));
        this.content.append(this.upper, this.pasted.element, this.notes.element, this.lower);
        this.scroller.append(this.content);
        this.element.append(this.scroller, this.minutes_host);
    }

    /** Keep the notes typed now, as the page shows something else. */
    flush(): void {
        this.notes.flush();
    }

    private async send_text(type: "notes" | "minutes", meeting_id: string, text: string): Promise<void> {
        await this.client.send({ type, meeting_id, text });
    }

    private last_record: MeetingRecord | undefined = undefined;

    private client_changed(): void {
        if (this.last_record !== undefined) {
            this.show(this.last_record);
        }
    }

    /**
     * Show a meeting.
     *
     * @param record - the meeting
     */
    show(record: MeetingRecord): void {
        const state = this.client.state;
        if (state === undefined) {
            return;
        }
        this.last_record = record;
        const is_new = this.shown_id !== record.id;
        if (is_new) {
            this.shown_id = record.id;
            this.tab = "summary";
            this.scroller.scrollTop = 0;
        }
        const documents = this.client.documents(record);
        const event = this.client.event(record) ?? undefined;
        const list_upper: HTMLElement[] = [this.header(record, event), ...this.steps(record, state)];
        const transcript = documents?.transcript;
        if (transcript !== undefined && transcript.list_lines.length > 0) {
            this.tabs.show(this.tab);
            list_upper.push(this.tabs.element);
        } else {
            this.tab = "summary";
        }
        const is_summary = !(this.tab === "transcript" && transcript !== undefined);
        if (is_summary) {
            const summary_parts = this.summary_tab(record, documents, event);
            this.upper.replaceChildren(...list_upper, ...summary_parts.list_upper);
            this.lower.replaceChildren(...summary_parts.list_lower);
        } else if (transcript !== undefined) {
            this.upper.replaceChildren(...list_upper);
            this.lower.replaceChildren(...this.transcript_tab(record, transcript));
        }
        const has_assistant_minutes = documents?.summary?.has_structure === true;
        this.pasted.show(record.id, documents?.pasted_minutes, documents !== undefined && !has_assistant_minutes);
        this.notes.show(record.id, documents?.notes);
        this.notes.element.hidden = !is_summary;
        if (!is_summary) {
            this.pasted.element.hidden = true;
        }
        if (is_new) {
            this.content.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 260, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
        }
        this.render_minutes(documents?.summary);
    }

    private header(record: MeetingRecord, event: CalendarEvent | undefined): HTMLElement {
        const header = Dom.element("header", "detail-header");
        const texts = Dom.element("div", "detail-heading");
        const title = Dom.element("h1", "detail-title", record.title);
        const ids = this.ids(record);
        if (!MeetingRecords.is_live(record.phase)) {
            ids.prepend(MeetingList.status_label(MeetingFormat.status(record)));
        }
        texts.append(title, Dom.element("div", "detail-metadata", MeetingFormat.metadata(record, new Date())), ids);
        const state = this.client.state;
        if (record.phase === "failed" && record.refusal !== undefined && state !== undefined) {
            texts.append(this.refusal(record, state));
        } else if (record.phase === "failed" && record.outcome !== undefined && record.outcome !== "") {
            const outcome = Dom.element("div", "detail-outcome");
            outcome.append(Dom.icon(Icons.WARNING, "outcome-icon"), Dom.element("span", "", MeetingDetail.sentence(record.outcome)));
            texts.append(outcome);
        }
        header.append(texts);
        const send = state === undefined ? undefined : this.send_button(record, state);
        if (send !== undefined) {
            header.append(send);
        }
        if (event !== undefined) {
            const open = Dom.element("button", "quiet-button");
            open.type = "button";
            open.title = `Open ${event.title} in Calendar`;
            open.append(Dom.icon(Icons.CALENDAR, "button-icon"), Dom.element("span", "", "Event"));
            open.addEventListener("click", () => {
                calendar.open_event(event.id).catch((err: unknown) => console.error(err));
            });
            header.append(open);
        }
        const more = Dom.icon_button(Icons.MORE, "More");
        more.addEventListener("click", () => {
            Menu.open({ element: more }, [
                {
                    kind: "item",
                    label: record.minutes_pasted_at === undefined ? "Paste Minutes…" : "Edit Pasted Minutes…",
                    icon: Icons.PASTE,
                    action: () => {
                        this.tab = "summary";
                        this.client_changed();
                        this.pasted.begin_edit();
                    },
                },
                {
                    kind: "item",
                    label: "Delete Meeting",
                    icon: Icons.TRASH,
                    is_destructive: true,
                    action: () => {
                        this.on_deleted();
                        this.client.send({ type: "delete", meeting_id: record.id }).catch((err: unknown) => console.error(err));
                    },
                },
            ]);
        });
        header.append(more);
        return header;
    }

    /**
     * For a meeting nobody sent the secretary to that is on now and that it
     * can join: a button to send it, which goes on as this same meeting.
     */
    private send_button(record: MeetingRecord, state: MeetingsState): HTMLElement | undefined {
        const link = record.link;
        const now = Date.now();
        const start = (record.occurrence_start ?? record.started_at).getTime();
        const end = record.ended_at?.getTime() ?? start;
        if (
            !MeetingRecords.is_unattended(record)
            || link === undefined
            || !link.is_joinable
            || now < start - MeetingDetail.SEND_EARLY_MS
            || now >= end
        ) {
            return undefined;
        }
        const name = Secretary.display_name(state.settings);
        const send = Dom.element("button", "rr-primary", `Send ${name}`);
        send.type = "button";
        send.disabled = state.live !== undefined;
        send.title = state.live === undefined
            ? `${name} joins ${record.title} now and records it here`
            : `${name} is in ${state.live.title}; it attends one meeting at a time`;
        send.addEventListener("click", () => {
            send.disabled = true;
            this.client.send({
                type: "join",
                link: link.url,
                title: record.title,
                ...(record.event_id === undefined ? {} : { event_id: record.event_id }),
                ...(record.occurrence_start === undefined ? {} : { occurrence_start: MeetingJson.date(record.occurrence_start) }),
            }).catch((err: unknown) => console.error(err));
        });
        return send;
    }

    /**
     * The meeting's index, the short id the user writes and mentions, and
     * its internal id, each copied with a click.
     */
    private ids(record: MeetingRecord): HTMLElement {
        const row = Dom.element("div", "detail-ids");
        const list_ids: [string, string, string][] = [];
        if (record.index !== undefined) {
            list_ids.push([record.index, "index-chip", `Copy ${record.index}, the meeting's index; write @${record.index} to Raven to mention it`]);
        }
        list_ids.push([record.id, "id-chip", "Copy the meeting's id"]);
        for (const [text, class_name, tip] of list_ids) {
            const is_copied = this.copied_key === text && Date.now() < this.copied_until;
            const chip = Dom.element("button", `id-button ${class_name}`);
            chip.type = "button";
            chip.title = tip;
            chip.append(Dom.element("span", "id-text", text), Dom.icon(is_copied ? Icons.CHECK : Icons.COPY, "id-icon"));
            chip.addEventListener("click", () => {
                navigator.clipboard.writeText(text).then(() => {
                    this.copied_key = text;
                    this.copied_until = Date.now() + MeetingDetail.COPIED_MS;
                    this.client_changed();
                    setTimeout(() => this.client_changed(), MeetingDetail.COPIED_MS);
                }).catch((err: unknown) => console.error(err));
            });
            row.append(chip);
        }
        return row;
    }

    /**
     * A meeting that would not have the secretary as a guest: why, said
     * plainly, and a way in with the service's account when one is signed
     * in, else to the settings where one is; never joined without the user.
     */
    private refusal(record: MeetingRecord, state: MeetingsState): HTMLElement {
        const link = record.link;
        const panel = Dom.element("div", "refusal-panel");
        panel.append(Dom.element("span", "refusal-text", MeetingDetail.sentence(record.outcome ?? "")));
        if (link === undefined) {
            return panel;
        }
        const service = SecretaryServices.of_platform(link.platform);
        const service_title = SecretaryServices.MAP_TITLES[service];
        const account = state.settings.map_accounts[service];
        const name = Secretary.display_name(state.settings);
        const busy = state.live === undefined ? "" : `${name} is in ${state.live.title}; it attends one meeting at a time`;
        if (account?.state === "signedIn" && record.join_mode !== "account") {
            const shown = link.platform === "meet" && account.name !== "" ? account.name : name;
            const join = Dom.element("button", "rr-primary", `Join with ${service_title} Account`);
            join.type = "button";
            join.disabled = state.live !== undefined;
            join.title = busy || `${name} joins again with the ${service_title} account ${account.email || account.name}; the meeting shows ${shown}`;
            join.addEventListener("click", () => {
                this.client.send({ type: "join", link: link.url, title: record.title, join_mode: "account" }).catch((err: unknown) => console.error(err));
            });
            panel.append(join);
        } else if (account?.state !== "signedIn") {
            const set_up = Dom.element("button", "quiet-button", `Sign In to ${service_title}…`);
            set_up.type = "button";
            set_up.title = `Sign ${name}'s browser in to ${service_title} in the Meetings settings, then join with the account`;
            set_up.addEventListener("click", () => {
                ui.open_settings("plugin").catch((err: unknown) => console.error(err));
            });
            panel.append(set_up);
        }
        return panel;
    }

    private static sentence(text: string): string {
        const trimmed = text.trim();
        return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
    }

    private steps(record: MeetingRecord, state: MeetingsState): HTMLElement[] {
        const has_model = state.list_models.length > 0;
        const is_paused = state.paused_reason !== undefined;
        let message: string | undefined = undefined;
        switch (record.transcript_state) {
            case "waiting":
                message = !has_model ? "Transcribes once a speech model is downloaded" : is_paused ? "Waiting until RollRook may run models again" : "Waiting to transcribe";
                break;
            case "working":
                message = "Transcribing";
                break;
            case "failed":
                message = "Could not transcribe this meeting";
                break;
            case "done":
                if (record.summary_state === "waiting") {
                    message = "Waiting to write the minutes";
                } else if (record.summary_state === "working") {
                    message = "Writing the minutes";
                } else if (record.summary_state === "failed") {
                    message = "Could not write the minutes";
                }
                break;
            default:
                break;
        }
        if (message === undefined) {
            return [];
        }
        const is_failed = record.transcript_state === "failed" || record.summary_state === "failed";
        const is_working = record.transcript_state === "working" || record.summary_state === "working";
        const banner = Dom.element("div", `steps-banner${is_failed ? " is-failed" : ""}`);
        const mark = is_working ? Marks.working_dots() : Dom.icon(is_failed ? Icons.WARNING : Icons.HOURGLASS, "steps-icon");
        const text = Dom.element("span", "steps-text", message);
        if (is_failed && record.step_problem !== undefined) {
            text.title = MeetingDetail.sentence(record.step_problem);
        } else if (is_paused && record.transcript_state === "waiting") {
            text.title = state.paused_reason ?? "";
        }
        banner.append(mark, text, Dom.element("span", "rr-grow"));
        if (is_failed) {
            const retry = Dom.element("button", "quiet-button", "Try Again");
            retry.type = "button";
            retry.addEventListener("click", () => {
                this.client.send({ type: "retry", meeting_id: record.id }).catch((err: unknown) => console.error(err));
            });
            banner.append(retry);
        } else if (record.transcript_state === "waiting" && !has_model) {
            const models = Dom.element("button", "quiet-button", "Open Models…");
            models.type = "button";
            models.title = "Download a speech-to-text model in RollRook's settings";
            models.addEventListener("click", () => {
                ui.open_settings("models").catch((err: unknown) => console.error(err));
            });
            banner.append(models);
        }
        return [banner];
    }

    private summary_tab(
        record: MeetingRecord,
        documents: MeetingDocuments | undefined,
        event: CalendarEvent | undefined,
    ): { list_upper: HTMLElement[]; list_lower: HTMLElement[] } {
        const list_upper: HTMLElement[] = [];
        const list_lower: HTMLElement[] = [];
        const summary = documents?.summary;
        const transcript = documents?.transcript;
        if (summary !== undefined && summary.overview !== "") {
            list_upper.push(Dom.element("p", "detail-overview", summary.overview));
        }
        list_upper.push(this.facts(record, transcript, event));
        const list_participants = this.participants(record, transcript, event);
        if (list_participants.length > 0) {
            list_lower.push(this.section(MeetingRecords.is_unattended(record) ? "Attendees" : "Participants", this.participant_rows(list_participants)));
        }
        if (transcript !== undefined && transcript.list_lines.length > 0) {
            list_lower.push(this.section("Conversation", [this.timeline(transcript, list_participants)]));
        } else if (documents !== undefined && !MeetingRecords.is_unattended(record)) {
            list_lower.push(MeetingDetail.empty(record, transcript));
        }
        return { list_upper, list_lower };
    }

    private static empty(record: MeetingRecord, transcript: MeetingTranscript | undefined): HTMLElement {
        let text: string;
        if (transcript?.note !== undefined) {
            text = `No one was heard: ${transcript.note}.`;
        } else if (record.transcript_state === undefined) {
            text = "Nothing was recorded.";
        } else {
            text = "The transcript appears here once it is written.";
        }
        return Dom.element("div", "detail-empty", text);
    }

    private facts(record: MeetingRecord, transcript: MeetingTranscript | undefined, event: CalendarEvent | undefined): HTMLElement {
        const list_facts: [string, string][] = [["When", MeetingFormat.short(record.started_at)]];
        const duration = MeetingRecords.duration(record, new Date());
        if (duration !== undefined) {
            list_facts.push(["Length", MeetingFormat.minutes(duration)]);
        }
        if (record.link !== undefined) {
            list_facts.push(["Where", `${record.link.platform_title} ${record.link.code}`]);
        }
        if (record.origin === "secretary") {
            list_facts.push(["Asked by", MeetingDetail.MAP_REQUESTERS[record.requester]]);
        } else {
            list_facts.push(["Kept", record.origin === "manual" ? MeetingRecords.MANUAL_TITLE : MeetingDetail.CALENDAR_TITLE]);
        }
        if (event !== undefined && event.calendar !== "") {
            list_facts.push(["Calendar", event.calendar]);
        }
        const count = transcript?.list_speaker_names.length ?? 0;
        if (count > 0) {
            list_facts.push(["Speakers", String(count)]);
        }
        const row = Dom.element("div", "fact-row");
        row.append(...list_facts.map(([label, value]) => {
            const tile = Dom.element("div", "fact-tile");
            tile.append(Dom.element("span", "fact-label", label), Dom.element("span", "fact-value", value));
            return tile;
        }));
        return row;
    }

    private section(title: string, list_children: HTMLElement[]): HTMLElement {
        const section = Dom.element("section", "detail-section");
        section.append(Dom.element("h2", "detail-section-title", title), ...list_children);
        return section;
    }

    private person_of(name: string, address: string | undefined): Person | undefined {
        const folded_name = name.trim().toLowerCase();
        const folded_address = address?.trim().toLowerCase();
        return this.client.people.find((person: Person) =>
            (folded_address !== undefined && person.list_addresses.some((known: string) => known.toLowerCase() === folded_address))
            || (folded_name !== "" && person.name.trim().toLowerCase() === folded_name));
    }

    private participants(record: MeetingRecord, transcript: MeetingTranscript | undefined, event: CalendarEvent | undefined): MeetingParticipant[] {
        const map_seconds = transcript?.map_speaking_seconds ?? new Map<string, number>();
        const list_names = [...(transcript?.list_speaker_names ?? [])];
        for (const name of record.list_participants) {
            if (!list_names.includes(name) && name !== record.secretary_name) {
                list_names.push(name);
            }
        }
        const list_attendees: CalendarAttendee[] = event?.list_attendees ?? [];
        const list_participants: MeetingParticipant[] = list_names.map((name: string) => {
            const attendee = list_attendees.find((candidate: CalendarAttendee) => candidate.name.trim().toLowerCase() === name.trim().toLowerCase());
            return {
                name,
                address: attendee?.address,
                person: this.person_of(name, attendee?.address),
                speaking_seconds: map_seconds.get(name),
            };
        });
        return list_participants;
    }

    private participant_rows(list_participants: MeetingParticipant[]): HTMLElement[] {
        const longest = Math.max(0, ...list_participants.map((participant: MeetingParticipant) => participant.speaking_seconds ?? 0));
        return list_participants.map((participant: MeetingParticipant) => {
            const row = Dom.element("div", "participant-row");
            const photo = participant.person === undefined ? undefined : assets.person(participant.person.id);
            const texts = Dom.element("div", "participant-texts");
            texts.append(Dom.element("span", "participant-row-name", participant.person?.name ?? participant.name));
            if (participant.address !== undefined) {
                texts.append(Dom.element("span", "participant-address", participant.address));
            }
            row.append(Marks.participant(participant.name, photo, 26), texts, Dom.element("span", "rr-grow"));
            if (participant.speaking_seconds !== undefined && longest > 0) {
                const spoke = Dom.element("div", "spoke");
                spoke.title = `Spoke for ${MeetingFormat.minutes(participant.speaking_seconds)}`;
                const bar = Dom.element("span", "spoke-bar");
                const fill = Dom.element("span", "spoke-fill");
                fill.style.setProperty("--share", (participant.speaking_seconds / longest).toFixed(4));
                bar.append(fill);
                spoke.append(bar, Dom.element("span", "spoke-clock", MeetingFormat.clock(participant.speaking_seconds)));
                row.append(spoke);
            }
            if (participant.person === undefined && participant.address !== undefined) {
                const address = participant.address;
                const add = Dom.icon_button(Icons.USER_PLUS, `Add ${participant.name} to People`, "icon-button add-person");
                add.addEventListener("click", () => {
                    this.client.add_person(participant.name, address).catch((err: unknown) => console.error(err));
                });
                row.append(add);
            }
            return row;
        });
    }

    private timeline(transcript: MeetingTranscript, list_participants: MeetingParticipant[]): HTMLElement {
        const timeline = Dom.element("div", "timeline");
        timeline.append(...transcript.list_turns.map((turn: SpeakerTurn) => {
            const participant = list_participants.find((candidate: MeetingParticipant) => candidate.name === turn.name);
            const photo = participant?.person === undefined ? undefined : assets.person(participant.person.id);
            const item = Dom.element("div", "turn");
            const line = Dom.element("div", "turn-line");
            line.append(Marks.participant(turn.name, photo, 30));
            const body = Dom.element("div", "turn-body");
            const head = Dom.element("div", "turn-head");
            head.append(Dom.element("span", "turn-name", participant?.person?.name ?? turn.name), Dom.element("span", "turn-clock", MeetingFormat.clock(turn.start)));
            body.append(head, Dom.element("div", "turn-bubble", turn.list_texts.join(" ")));
            item.append(line, body);
            return item;
        }));
        return timeline;
    }

    private transcript_tab(record: MeetingRecord, transcript: MeetingTranscript): HTMLElement[] {
        const bar = Dom.element("div", "transcript-bar");
        const is_copied = Date.now() < this.copied_until;
        const copy = Dom.element("button", "quiet-button");
        copy.type = "button";
        copy.append(Dom.icon(is_copied ? Icons.CHECK : Icons.COPY, "button-icon"), Dom.element("span", "", is_copied ? "Copied" : "Copy Transcript"));
        copy.addEventListener("click", () => {
            navigator.clipboard.writeText(transcript.markdown(record.title)).then(() => {
                this.copied_until = Date.now() + MeetingDetail.COPIED_MS;
                this.client_changed();
                setTimeout(() => this.client_changed(), MeetingDetail.COPIED_MS);
            }).catch((err: unknown) => console.error(err));
        });
        bar.append(Dom.element("span", "rr-grow"), copy);
        const list = Dom.element("div", "transcript-lines");
        list.append(...transcript.list_turns.map((turn: SpeakerTurn) => {
            const item = Dom.element("div", "transcript-line");
            const head = Dom.element("div", "transcript-head");
            head.append(Dom.element("span", "transcript-clock", MeetingFormat.clock(turn.start)), Dom.element("span", "transcript-name", turn.name));
            item.append(head, Dom.element("p", "transcript-text", turn.list_texts.join(" ")));
            return item;
        }));
        return [bar, list];
    }

    private render_minutes(summary: MeetingSummary | undefined): void {
        if (summary === undefined || !summary.has_structure || this.tab === "transcript") {
            this.minutes_host.replaceChildren();
            this.minutes_host.hidden = true;
            return;
        }
        this.minutes_host.hidden = false;
        const box = Dom.element("section", `minutes-box${this.is_minutes_open ? " is-open" : ""}`);
        const toggle = Dom.element("button", "minutes-toggle");
        toggle.type = "button";
        toggle.title = this.is_minutes_open ? "Fold the minutes" : "Show the minutes";
        toggle.setAttribute("aria-expanded", String(this.is_minutes_open));
        toggle.append(
            Dom.icon(Icons.SPARKLES, "minutes-icon"),
            Dom.element("span", "minutes-title", "Minutes"),
            Dom.element("span", "source-pill", MeetingDetail.ASSISTANT_SOURCE),
            Dom.element("span", "rr-grow"),
            Dom.icon(Icons.CHEVRON_DOWN, "minutes-chevron"),
        );
        toggle.addEventListener("click", () => {
            this.is_minutes_open = !this.is_minutes_open;
            box.classList.toggle("is-open", this.is_minutes_open);
            toggle.setAttribute("aria-expanded", String(this.is_minutes_open));
            toggle.title = this.is_minutes_open ? "Fold the minutes" : "Show the minutes";
        });
        const fold = Dom.element("div", "minutes-fold");
        const body = Dom.element("div", "minutes-body");
        if (summary.list_topics.length > 0) {
            body.append(MeetingDetail.part("Questions", summary.list_topics.map((topic: SummaryTopic) => {
                const item = Dom.element("div", "minutes-topic");
                item.append(Dom.element("div", "topic-question", topic.question));
                if (topic.discussion !== "") {
                    item.append(Dom.element("div", "topic-discussion", topic.discussion));
                }
                if (topic.conclusion !== "") {
                    const conclusion = Dom.element("div", "topic-conclusion");
                    conclusion.append(Dom.icon(Icons.ARROW_RIGHT, "topic-arrow"), Dom.element("span", "", topic.conclusion));
                    item.append(conclusion);
                }
                return item;
            })));
        }
        if (summary.list_events.length > 0) {
            body.append(MeetingDetail.part("What happened", summary.list_events.map((text: string) => Dom.element("div", "minutes-bullet", text))));
        }
        if (summary.list_conclusions.length > 0) {
            body.append(MeetingDetail.part("Conclusions", summary.list_conclusions.map((text: string) => Dom.element("div", "minutes-bullet", text))));
        }
        if (summary.list_actions.length > 0) {
            body.append(MeetingDetail.part("Actions", summary.list_actions.map((action: SummaryAction) => {
                const item = Dom.element("div", "minutes-action");
                if (action.owner !== "") {
                    item.append(Dom.element("span", "action-owner", action.owner));
                }
                item.append(Dom.element("span", "action-item", action.item));
                if (action.due !== undefined && action.due !== "") {
                    item.append(Dom.element("span", "action-due", action.due));
                }
                return item;
            })));
        }
        fold.append(body);
        box.append(toggle, fold);
        this.minutes_host.replaceChildren(box);
    }

    private static part(title: string, list_items: HTMLElement[]): HTMLElement {
        const part = Dom.element("div", "minutes-part");
        part.append(Dom.element("h3", "minutes-part-title", title), ...list_items);
        return part;
    }
}
