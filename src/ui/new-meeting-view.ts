import { assets } from "@rollrook-ai/sdk";
import type { Person } from "@rollrook-ai/sdk";
import { CalendarMeetings } from "../meeting/calendar-meetings.js";
import { MeetingJson } from "../meeting/meeting-json.js";
import { MeetingLink } from "../meeting/meeting-link.js";
import type { MeetingRecord } from "../meeting/meeting-record.js";
import { MeetingRecords } from "../meeting/meeting-record.js";
import type { MeetingsClient } from "../meetings-client.js";
import { Dom } from "./dom.js";
import { Icons } from "./icons.js";
import { Marks } from "./marks.js";

/**
 * A meeting the secretary did not attend, added by hand to hold its
 * minutes and the user's notes: its title, when it started, how long it
 * ran, its link when the user has it, who attended (anyone, or someone
 * from People), and minutes pasted from elsewhere. A meeting already kept
 * with the same link or title at about that time, such as one from the
 * calendar, is added to rather than kept twice.
 */
export class NewMeetingView {
    static readonly LIST_LENGTHS: readonly number[] = [15, 30, 45, 60, 90, 120];
    static readonly DEFAULT_LENGTH = 30;
    static readonly MINUTE_MS = 60_000;
    static readonly PEOPLE_LIST_ID = "people-names";

    readonly element = Dom.element("div", "new-meeting-view");
    private readonly title = Dom.element("input", "form-field");
    private readonly day = Dom.element("input", "form-field");
    private readonly time = Dom.element("input", "form-field");
    private readonly length = Dom.element("select", "form-field");
    private readonly link = Dom.element("input", "form-field");
    private readonly attendee = Dom.element("input", "form-field attendee-field");
    private readonly people_list = Dom.element("datalist");
    private readonly chips = Dom.element("div", "attendee-chips");
    private readonly minutes = Dom.element("textarea", "form-field minutes-field");
    private readonly create = Dom.element("button", "rr-primary", "Add Meeting");
    private list_attendees: string[] = [];

    /**
     * @param client - the meetings
     * @param on_done - called with the new meeting's id once it is added, or undefined when the user cancels
     */
    constructor(private readonly client: MeetingsClient, private readonly on_done: (meeting_id: string | undefined) => void) {
        const form = Dom.element("form", "new-meeting-form");
        const heading = Dom.element("div", "new-meeting-heading");
        heading.append(Dom.icon(Icons.NOTEBOOK, "new-meeting-icon"), Dom.element("h1", "detail-title", "Add a Meeting"));
        this.title.type = "text";
        this.title.required = true;
        this.title.autocomplete = "off";
        this.day.type = "date";
        this.time.type = "time";
        this.length.append(...NewMeetingView.LIST_LENGTHS.map((minutes: number) => {
            const option = Dom.element("option", "", minutes < 60 ? `${minutes} min` : `${minutes / 60} h`);
            option.value = String(minutes);
            return option;
        }));
        const unknown = Dom.element("option", "", "Not known");
        unknown.value = "";
        this.length.append(unknown);
        this.link.type = "text";
        this.link.autocomplete = "off";
        this.link.spellcheck = false;
        this.link.placeholder = "Meet, Zoom, Teams or Webex link";
        this.link.addEventListener("input", () => this.render_create());
        this.people_list.id = NewMeetingView.PEOPLE_LIST_ID;
        this.attendee.type = "text";
        this.attendee.autocomplete = "off";
        this.attendee.setAttribute("list", NewMeetingView.PEOPLE_LIST_ID);
        this.attendee.title = "Type a name, or pick someone from People, then press Return";
        this.attendee.addEventListener("keydown", (event: KeyboardEvent) => {
            if (event.key === "Enter" || event.key === ",") {
                event.preventDefault();
                this.add_attendee();
            } else if (event.key === "Backspace" && this.attendee.value === "" && this.list_attendees.length > 0) {
                this.list_attendees = this.list_attendees.slice(0, -1);
                this.render_chips();
            }
        });
        this.attendee.addEventListener("change", () => {
            if (this.client.people.some((person: Person) => person.name === this.attendee.value)) {
                this.add_attendee();
            }
        });
        this.minutes.rows = 6;
        this.minutes.addEventListener("input", () => Dom.fit(this.minutes));
        this.title.addEventListener("input", () => this.render_create());
        this.day.addEventListener("input", () => this.render_create());
        this.time.addEventListener("input", () => this.render_create());
        const when = Dom.element("div", "form-row");
        when.append(
            NewMeetingView.field("Day", this.day),
            NewMeetingView.field("Starts", this.time),
            NewMeetingView.field("Length", this.length),
        );
        const attendees = Dom.element("div", "attendee-box");
        attendees.append(this.chips, this.attendee);
        attendees.addEventListener("click", (event: MouseEvent) => {
            if (event.target === attendees || event.target === this.chips) {
                this.attendee.focus();
            }
        });
        const cancel = Dom.element("button", "quiet-button", "Cancel");
        cancel.type = "button";
        cancel.addEventListener("click", () => this.on_done(undefined));
        this.create.type = "submit";
        const actions = Dom.element("div", "form-actions");
        actions.append(Dom.element("span", "rr-grow"), cancel, this.create);
        form.append(
            heading,
            NewMeetingView.field("Title", this.title),
            when,
            NewMeetingView.field("Link", this.link),
            NewMeetingView.field("Attendees", attendees),
            NewMeetingView.field("Minutes", this.minutes),
            actions,
            this.people_list,
        );
        form.addEventListener("submit", (event: SubmitEvent) => {
            event.preventDefault();
            this.submit().catch((err: unknown) => console.error(err));
        });
        form.addEventListener("keydown", (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                this.on_done(undefined);
            }
        });
        const scroller = Dom.element("div", "detail-scroller");
        scroller.append(form);
        this.element.append(scroller);
    }

    /**
     * Start afresh: today, at the last half hour, nobody yet.
     *
     * @param now - the moment now
     */
    reset(now: Date): void {
        const start = new Date(now.getTime() - (now.getMinutes() % 30) * NewMeetingView.MINUTE_MS);
        const pad = (value: number): string => String(value).padStart(2, "0");
        this.title.value = "";
        this.day.value = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
        this.time.value = `${pad(start.getHours())}:${pad(start.getMinutes())}`;
        this.length.value = String(NewMeetingView.DEFAULT_LENGTH);
        this.link.value = "";
        this.attendee.value = "";
        this.minutes.value = "";
        this.list_attendees = [];
        this.render_chips();
        this.render_people();
        this.render_create();
        requestAnimationFrame(() => this.title.focus());
    }

    /** Offer the people the user keeps as attendees. */
    render_people(): void {
        this.people_list.replaceChildren(...this.client.people.map((person: Person) => {
            const option = Dom.element("option");
            option.value = person.name;
            return option;
        }));
    }

    private static field(label: string, control: HTMLElement): HTMLElement {
        const field = Dom.element("label", "form-label");
        field.append(Dom.element("span", "form-label-text", label), control);
        return field;
    }

    private add_attendee(): void {
        const name = this.attendee.value.replace(/,/g, " ").trim();
        if (name !== "" && !this.list_attendees.includes(name)) {
            this.list_attendees = [...this.list_attendees, name];
            this.render_chips();
        }
        this.attendee.value = "";
    }

    private render_chips(): void {
        this.chips.replaceChildren(...this.list_attendees.map((name: string) => {
            const chip = Dom.element("span", "attendee-chip");
            const person = this.client.people.find((candidate: Person) => candidate.name === name);
            chip.append(Marks.participant(name, person === undefined ? undefined : assets.person(person.id), 18), Dom.element("span", "", name));
            const remove = Dom.icon_button(Icons.CLOSE, `Take ${name} out`, "icon-button chip-remove");
            remove.addEventListener("click", () => {
                this.list_attendees = this.list_attendees.filter((known: string) => known !== name);
                this.render_chips();
            });
            chip.append(remove);
            return chip;
        }));
    }

    private started_at(): Date | undefined {
        if (this.day.value === "" || this.time.value === "") {
            return undefined;
        }
        const date = new Date(`${this.day.value}T${this.time.value}`);
        return Number.isNaN(date.getTime()) ? undefined : date;
    }

    private render_create(): void {
        const link_text = this.link.value.trim();
        const is_link_bad = link_text !== "" && MeetingLink.recognise(link_text) === undefined;
        this.link.classList.toggle("is-invalid", is_link_bad);
        this.create.disabled = this.title.value.trim() === "" || this.started_at() === undefined || is_link_bad;
    }

    private async submit(): Promise<void> {
        this.add_attendee();
        const started_at = this.started_at();
        const title = this.title.value.trim();
        if (started_at === undefined || title === "") {
            return;
        }
        const minutes = Number.parseInt(this.length.value, 10);
        const ended_at = Number.isNaN(minutes) ? undefined : new Date(started_at.getTime() + minutes * NewMeetingView.MINUTE_MS);
        const link_text = this.link.value.trim();
        const link = link_text === "" ? undefined : MeetingLink.recognise(link_text);
        const list_kept = this.kept_meetings();
        const same = CalendarMeetings.same_by_hand(list_kept, { title, started_at, link });
        const meeting_id = same?.id ?? MeetingRecords.manual_id(started_at, new Set(list_kept.map((record: MeetingRecord) => record.id)));
        this.create.disabled = true;
        const pasted = this.minutes.value;
        const refusal = await this.client.send({
            type: "create_meeting",
            meeting_id,
            title,
            started_at: MeetingJson.date(started_at),
            ...(ended_at === undefined ? {} : { ended_at: MeetingJson.date(ended_at) }),
            ...(link_text === "" ? {} : { link: link_text }),
            list_attendees: [...this.list_attendees],
            ...(pasted.trim() === "" ? {} : { minutes: pasted }),
        });
        if (refusal !== undefined) {
            this.render_create();
            return;
        }
        const list_now = this.kept_meetings();
        const kept = list_now.find((record: MeetingRecord) => record.id === meeting_id)
            ?? CalendarMeetings.same_by_hand(list_now, { title, started_at, link });
        this.on_done(kept?.id ?? meeting_id);
    }

    private kept_meetings(): MeetingRecord[] {
        const state = this.client.state;
        if (state === undefined) {
            return [];
        }
        return state.live === undefined ? state.list_meetings : [state.live, ...state.list_meetings];
    }
}
