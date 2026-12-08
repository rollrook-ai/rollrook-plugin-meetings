import { MeetingLink } from "../meeting/meeting-link.js";
import { MeetingIndex } from "../meeting/meeting-index.js";
import { MeetingJson } from "../meeting/meeting-json.js";
import type { MeetingRecord } from "../meeting/meeting-record.js";
import { MeetingRecords } from "../meeting/meeting-record.js";
import type { MeetingsState, UpcomingEvent } from "../meeting/meetings-sync.js";
import type { ScheduledJoin } from "../meeting/scheduled-join.js";
import { Secretary } from "../meeting/secretary.js";
import type { MeetingsClient } from "../meetings-client.js";
import { Dom } from "./dom.js";
import { Icons } from "./icons.js";
import { Marks } from "./marks.js";
import { MeetingFormat } from "./meeting-format.js";
import type { MeetingStatus } from "./meeting-format.js";
import { Menu } from "./menu.js";

/** What the list asks of the page. */
export interface MeetingListHost {
    readonly client: MeetingsClient;
    readonly selected_id: string | undefined;
    readonly is_adding: boolean;
    select(meeting_id: string | undefined): void;
    open_settings(): void;
    add_meeting(): void;
}

/**
 * The column at the left of the page: a field to send the secretary to a
 * meeting by its link, the meeting it is in now, the calendar's meetings
 * ahead it can be invited to, and the past meetings, each labelled with
 * how it went (recorded, minutes pasted, did not join, not attended),
 * found by title, index or attendee.
 */
export class MeetingList {
    static readonly UPCOMING_SHOWN = 5;

    static readonly MAP_STATUS_ICONS: Readonly<Record<MeetingStatus, string>> = {
        recorded: Icons.VIDEO,
        minutes: Icons.NOTEBOOK,
        failed: Icons.FAILED,
        not_attended: Icons.CIRCLE_DASHED,
    };

    readonly element = Dom.element("aside", "list-column");
    private readonly field = Dom.element("input", "join-field");
    private readonly join_button = Dom.element("button", "rr-primary join-button", "Join");
    private readonly scroller = Dom.element("div", "list-scroller");
    private readonly search = Dom.element("input", "search-field");
    private readonly search_clear = Dom.icon_button(Icons.CLOSE, "Clear the search", "icon-button search-clear");
    private readonly add_button = Dom.icon_button(Icons.PLUS, "Add a meeting by hand, to keep its minutes and notes");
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
        this.add_button.addEventListener("click", () => host.add_meeting());
        header.append(Dom.element("h1", "list-title", "Meetings"), Dom.element("span", "rr-grow"), this.add_button, settings);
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
        const search_row = Dom.element("div", "search-row");
        this.search.type = "search";
        this.search.placeholder = "Search";
        this.search.spellcheck = false;
        this.search.autocomplete = "off";
        this.search.setAttribute("aria-label", "Search meetings by title, index or attendee");
        this.search.addEventListener("input", () => this.render());
        this.search.addEventListener("keydown", (event: KeyboardEvent) => {
            if (event.key === "Escape" && this.search.value !== "") {
                event.preventDefault();
                event.stopPropagation();
                this.search.value = "";
                this.render();
            }
        });
        this.search_clear.addEventListener("click", () => {
            this.search.value = "";
            this.render();
            this.search.focus();
        });
        search_row.append(Dom.icon(Icons.SEARCH, "search-icon"), this.search, this.search_clear);
        this.element.append(header, join_row, search_row, this.scroller);
    }

    /**
     * @param record - a meeting
     * @param query - what the user searched for, lowercased and trimmed
     * @returns whether its title, index, id or an attendee holds every word searched
     */
    static matches(record: MeetingRecord, query: string): boolean {
        if (query === "") {
            return true;
        }
        const haystack = [record.title, record.index ?? "", record.id, ...record.list_participants].join("\n").toLowerCase();
        const number = MeetingIndex.number_of(query);
        if (number !== undefined && record.index !== undefined && MeetingIndex.number_of(record.index) === number) {
            return true;
        }
        return query.split(/\s+/).every((word: string) => haystack.includes(word));
    }

    /** Show the state as it is now. */
    render(): void {
        const state = this.host.client.state;
        this.render_join();
        if (state === undefined) {
            return;
        }
        const now = new Date();
        const query = this.search.value.trim().toLowerCase();
        this.search_clear.hidden = query === "";
        this.add_button.classList.toggle("is-active", this.host.is_adding);
        const list_sections: HTMLElement[] = [];
        if (query !== "") {
            const list_found = state.list_meetings
                .filter((record: MeetingRecord) => MeetingList.matches(record, query))
                .map((record: MeetingRecord) => this.past_row(record, now));
            this.scroller.replaceChildren(list_found.length > 0 ? this.section("Found", list_found) : Dom.element("div", "list-empty", "No meetings found"));
            return;
        }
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
        const status = MeetingFormat.status(record);
        const icon = Dom.icon(MeetingList.MAP_STATUS_ICONS[status], `row-icon is-${status.replace("_", "-")}`);
        if (record.origin === "manual") {
            icon.title = MeetingRecords.MANUAL_TITLE;
        } else if (record.origin === "calendar") {
            icon.title = "From the calendar";
        }
        if (is_working) {
            icon.classList.add("is-working");
            icon.title = record.transcript_state === "working" ? "Transcribing" : "Writing the minutes";
        }
        const detail = [record.index, MeetingFormat.row_detail(record, now)].filter((part: string | undefined) => part !== undefined).join(MeetingFormat.SEPARATOR);
        const texts = Dom.element("span", "row-texts");
        const detail_line = Dom.element("span", "row-detail-line");
        detail_line.append(MeetingList.status_label(status), Dom.element("span", "row-detail", detail));
        texts.append(Dom.element("span", "row-title", record.title), detail_line);
        button.replaceChildren(icon, texts);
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

    /**
     * @param status - how a meeting went
     * @returns its label at the row's end
     */
    static status_label(status: MeetingStatus): HTMLElement {
        return Dom.element("span", `status-label is-${status.replace("_", "-")}`, MeetingFormat.MAP_STATUS_TITLES[status]);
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
        const key = (event_id: string, starts_at: Date): string => `${event_id}@${starts_at.getTime()}`;
        const set_invited = new Set(state.list_scheduled.map((join: ScheduledJoin) => key(join.event_id, join.starts_at)));
        const list_events = state.list_upcoming;
        const list_shown = this.is_upcoming_open ? list_events : list_events.slice(0, MeetingList.UPCOMING_SHOWN);
        const list_rows = list_shown.map((event: UpcomingEvent) => this.upcoming_row(event, set_invited.has(key(event.event_id, event.starts_at)), state, now));
        for (const join of state.list_scheduled) {
            if (!list_events.some((event: UpcomingEvent) => key(event.event_id, event.starts_at) === key(join.event_id, join.starts_at))) {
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
        const row = this.row(`upcoming:${event.event_id}@${event.starts_at.getTime()}`, `list-row upcoming-row${is_invited ? " is-invited" : ""}`);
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
                this.host.client.send({ type: "cancel_invite", event_id: event.event_id, starts_at: MeetingJson.date(event.starts_at) }).catch((err: unknown) => console.error(err));
            });
        } else {
            invite.append(Dom.element("span", "invite-label", "Invite"));
            invite.title = `Send ${name} to ${event.title} when it starts`;
            invite.addEventListener("click", () => {
                this.host.client.send({ type: "invite", event_id: event.event_id, starts_at: MeetingJson.date(event.starts_at) }).catch((err: unknown) => console.error(err));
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
