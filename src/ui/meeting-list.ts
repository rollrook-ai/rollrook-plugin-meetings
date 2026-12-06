import { MeetingLink } from "../meeting/meeting-link.js";
import type { MeetingRecord } from "../meeting/meeting-record.js";
import type { MeetingsState, UpcomingEvent } from "../meeting/meetings-sync.js";
import type { ScheduledJoin } from "../meeting/scheduled-join.js";
import { Secretary } from "../meeting/secretary.js";
import type { MeetingsClient } from "../meetings-client.js";
import { Dom } from "./dom.js";
import { Icons } from "./icons.js";
import { Marks } from "./marks.js";
import { MeetingFormat } from "./meeting-format.js";
import { Menu } from "./menu.js";

/** What the list asks of the page. */
export interface MeetingListHost {
    readonly client: MeetingsClient;
    readonly selected_id: string | undefined;
    select(meeting_id: string | undefined): void;
    open_settings(): void;
}

/**
 * The column at the left of the page: a field to send the secretary to a
 * meeting by its link, the meeting it is in now, the calendar's meetings
 * ahead it can be invited to, and the meetings it attended.
 */
export class MeetingList {
    static readonly UPCOMING_SHOWN = 5;

    readonly element = Dom.element("aside", "list-column");
    private readonly field = Dom.element("input", "join-field");
    private readonly join_button = Dom.element("button", "rr-primary join-button", "Join");
    private readonly scroller = Dom.element("div", "list-scroller");
    private readonly map_rows = new Map<string, HTMLElement>();
    private readonly host: MeetingListHost;
    private is_upcoming_open = false;

    /**
     * @param host - the page
     */
    constructor(host: MeetingListHost) {
        this.host = host;
        const header = Dom.element("header", "list-header");
        const settings = Dom.icon_button(Icons.SETTINGS, "Settings");
        settings.addEventListener("click", () => host.open_settings());
        header.append(Dom.element("h1", "list-title", "Meetings"), Dom.element("span", "rr-grow"), settings);
        const join_row = Dom.element("form", "join-row");
        this.field.type = "text";
        this.field.placeholder = "Meet or Zoom link";
        this.field.spellcheck = false;
        this.field.autocomplete = "off";
        this.field.setAttribute("aria-label", "Meeting link");
        this.field.addEventListener("input", () => this.render_join());
        this.join_button.type = "submit";
        join_row.append(this.field, this.join_button);
        join_row.addEventListener("submit", (event: SubmitEvent) => {
            event.preventDefault();
            this.join().catch((err: unknown) => console.error(err));
        });
        this.element.append(header, join_row, this.scroller);
    }

    /** Show the state as it is now. */
    render(): void {
        const state = this.host.client.state;
        this.render_join();
        if (state === undefined) {
            return;
        }
        const now = new Date();
        const list_sections: HTMLElement[] = [];
        if (state.live !== undefined) {
            list_sections.push(this.section("Now", [this.live_row(state.live)]));
        }
        const list_upcoming = this.upcoming_rows(state, now);
        if (list_upcoming.length > 0) {
            list_sections.push(this.section("Upcoming", list_upcoming));
        }
        const list_past = state.list_meetings.map((record: MeetingRecord) => this.past_row(record, now));
        if (list_past.length > 0) {
            list_sections.push(this.section("Past", list_past));
        }
        if (list_sections.length === 0) {
            list_sections.push(Dom.element("div", "list-empty", "No meetings yet"));
        }
        this.scroller.replaceChildren(...list_sections);
    }

    private render_join(): void {
        const live = this.host.client.state?.live;
        const link = MeetingLink.parse(this.field.value);
        this.join_button.disabled = link === undefined || live !== undefined;
        this.join_button.title = live === undefined ? "" : `${live.secretary_name} is already in ${live.title}`;
    }

    private async join(): Promise<void> {
        const link = MeetingLink.parse(this.field.value);
        if (link === undefined) {
            return;
        }
        this.join_button.disabled = true;
        const refusal = await this.host.client.send({ type: "join", link: this.field.value });
        if (refusal === undefined) {
            this.field.value = "";
            this.host.select(undefined);
        }
        this.render_join();
    }

    private section(title: string, list_rows: HTMLElement[]): HTMLElement {
        const section = Dom.element("section", "list-section");
        section.append(Dom.element("h2", "list-section-title", title), ...list_rows);
        return section;
    }

    private row(key: string, class_name: string): HTMLElement {
        let row = this.map_rows.get(key);
        if (row === undefined) {
            row = Dom.element("div", class_name);
            row.classList.add("is-new");
            this.map_rows.set(key, row);
        } else {
            row.className = class_name;
        }
        return row;
    }

    private live_row(record: MeetingRecord): HTMLElement {
        const row = this.row(`live:${record.id}`, "list-row is-live");
        const button = this.row_button(row, record.id);
        const icon = Dom.element("span", "row-icon live-icon");
        icon.append(Marks.live_pulse());
        button.replaceChildren(icon, MeetingList.texts(record.title, MeetingFormat.row_detail(record, new Date())));
        row.replaceChildren(button);
        return row;
    }

    private past_row(record: MeetingRecord, now: Date): HTMLElement {
        const row = this.row(record.id, "list-row");
        const button = this.row_button(row, record.id);
        const is_working = record.transcript_state === "working" || record.summary_state === "working";
        const icon = Dom.icon(record.phase === "failed" ? Icons.FAILED : Icons.VIDEO, "row-icon");
        if (is_working) {
            icon.classList.add("is-working");
            icon.title = record.transcript_state === "working" ? "Transcribing" : "Writing the minutes";
        }
        button.replaceChildren(icon, MeetingList.texts(record.title, MeetingFormat.row_detail(record, now)));
        button.oncontextmenu = (event: MouseEvent) => {
            event.preventDefault();
            Menu.open({ x: event.clientX, y: event.clientY }, [
                {
                    kind: "item",
                    label: "Delete Meeting",
                    icon: Icons.TRASH,
                    is_destructive: true,
                    action: () => {
                        if (this.host.selected_id === record.id) {
                            this.host.select(undefined);
                        }
                        this.host.client.send({ type: "delete", meeting_id: record.id }).catch((err: unknown) => console.error(err));
                    },
                },
            ]);
        };
        row.replaceChildren(button);
        return row;
    }

    private row_button(row: HTMLElement, meeting_id: string): HTMLButtonElement {
        const button = Dom.element("button", "row-button");
        button.type = "button";
        button.classList.toggle("is-selected", this.host.selected_id === meeting_id);
        button.setAttribute("aria-current", String(this.host.selected_id === meeting_id));
        button.addEventListener("click", () => this.host.select(meeting_id));
        requestAnimationFrame(() => row.classList.remove("is-new"));
        return button;
    }

    private upcoming_rows(state: MeetingsState, now: Date): HTMLElement[] {
        const set_invited = new Set(state.list_scheduled.map((join: ScheduledJoin) => join.event_id));
        const list_events = state.list_upcoming;
        const list_shown = this.is_upcoming_open ? list_events : list_events.slice(0, MeetingList.UPCOMING_SHOWN);
        const list_rows = list_shown.map((event: UpcomingEvent) => this.upcoming_row(event, set_invited.has(event.event_id), state, now));
        for (const join of state.list_scheduled) {
            if (!list_events.some((event: UpcomingEvent) => event.event_id === join.event_id)) {
                list_rows.push(this.upcoming_row({ ...join, calendar: "" }, true, state, now));
            }
        }
        if (list_events.length > MeetingList.UPCOMING_SHOWN) {
            const more = Dom.element("button", "more-button", this.is_upcoming_open ? "Show fewer" : `Show ${list_events.length - MeetingList.UPCOMING_SHOWN} more`);
            more.type = "button";
            more.addEventListener("click", () => {
                this.is_upcoming_open = !this.is_upcoming_open;
                this.render();
            });
            list_rows.push(more);
        }
        return list_rows;
    }

    private upcoming_row(event: UpcomingEvent, is_invited: boolean, state: MeetingsState, now: Date): HTMLElement {
        const row = this.row(`upcoming:${event.event_id}`, `list-row upcoming-row${is_invited ? " is-invited" : ""}`);
        const name = Secretary.display_name(state.settings);
        const icon = Dom.icon(is_invited ? Icons.CALENDAR_CHECK : Icons.CALENDAR, "row-icon");
        const detail = [MeetingFormat.ahead(event.starts_at, now), event.link.platform_title].join(MeetingFormat.SEPARATOR);
        const content = Dom.element("div", "row-content");
        content.append(icon, MeetingList.texts(event.title, detail));
        const invite = Dom.element("button", `invite-button${is_invited ? " is-invited" : ""}`);
        invite.type = "button";
        if (is_invited) {
            invite.append(Dom.icon(Icons.CHECK, "invite-icon"), Dom.element("span", "invite-label", "Invited"));
            invite.title = `${name} joins when it starts. Click to cancel.`;
            invite.setAttribute("aria-label", `Cancel ${name}'s invitation to ${event.title}`);
            invite.addEventListener("click", () => {
                this.host.client.send({ type: "cancel_invite", event_id: event.event_id }).catch((err: unknown) => console.error(err));
            });
        } else {
            invite.append(Dom.element("span", "invite-label", "Invite"));
            invite.title = `Send ${name} to ${event.title} when it starts`;
            invite.addEventListener("click", () => {
                this.host.client.send({ type: "invite", event_id: event.event_id }).catch((err: unknown) => console.error(err));
            });
        }
        content.append(invite);
        row.replaceChildren(content);
        requestAnimationFrame(() => row.classList.remove("is-new"));
        return row;
    }

    private static texts(title: string, detail: string): HTMLElement {
        const texts = Dom.element("span", "row-texts");
        texts.append(Dom.element("span", "row-title", title), Dom.element("span", "row-detail", detail));
        return texts;
    }
}
