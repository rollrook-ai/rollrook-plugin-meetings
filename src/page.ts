import "@rollrook-ai/sdk/theme.css";
import "./styles/base.css";
import "./styles/menu.css";
import "./styles/page.css";
import { Wire, events, theme, ui } from "@rollrook-ai/sdk";
import manifest from "../rollrook-plugin.json";
import { MeetingsClient } from "./meetings-client.js";
import { Dom } from "./ui/dom.js";
import { HomeView } from "./ui/home-view.js";
import { LiveView } from "./ui/live-view.js";
import { MeetingDetail } from "./ui/meeting-detail.js";
import { MeetingList } from "./ui/meeting-list.js";
import { NewMeetingView } from "./ui/new-meeting-view.js";
import type { MeetingListHost } from "./ui/meeting-list.js";

if (import.meta.env.DEV) {
    const { MockHost } = await import("@rollrook-ai/sdk/mock");
    MockHost.install({ manifest });
}

/**
 * The page in RollRook's sidebar: the meetings in a column, and the one
 * open beside it: the live meeting, a past one, or the secretary itself.
 */
class MeetingsPage implements MeetingListHost {
    static readonly MINUTE_MS = 60_000;

    readonly client = new MeetingsClient();
    selected_id: string | undefined = undefined;
    is_adding = false;
    private readonly list = new MeetingList(this);
    private readonly home = new HomeView(this.client, () => this.open_settings());
    private readonly live = new LiveView(this.client);
    private readonly detail = new MeetingDetail(this.client, () => this.select(undefined));
    private readonly adding = new NewMeetingView(this.client, (meeting_id: string | undefined) => this.added(meeting_id));
    private readonly content = Dom.element("main", "content-pane");
    private shown: HTMLElement | undefined = undefined;
    /** The live meeting the page showed last, so a join that fails stays in view with why. */
    private shown_live_id: string | undefined = undefined;

    async start(): Promise<void> {
        theme.follow();
        const page = Dom.by_id("page");
        page.append(this.list.element, this.content);
        this.client.listen(() => this.render());
        events.on("view.open", (open) => {
            if (Wire.is_record(open.state) && typeof open.state["meeting_id"] === "string") {
                this.select(open.state["meeting_id"]);
            }
        });
        events.on("visibility", (change) => {
            if (!change.is_shown) {
                this.detail.flush();
            }
            if (change.is_shown) {
                this.client.read_people().then(() => this.adding.render_people()).catch((err: unknown) => console.error(err));
                this.client.send({ type: "refresh_upcoming" }).catch((err: unknown) => console.error(err));
            }
        });
        document.addEventListener("keydown", (event: KeyboardEvent) => {
            if (
                event.key === "Escape"
                && this.selected_id !== undefined
                && !this.is_adding
                && !(event.target instanceof HTMLInputElement)
                && !(event.target instanceof HTMLTextAreaElement)
            ) {
                this.select(undefined);
            }
        });
        setInterval(() => {
            if (document.visibilityState === "visible") {
                this.render();
            }
        }, MeetingsPage.MINUTE_MS);
        await this.client.start();
    }

    select(meeting_id: string | undefined): void {
        this.detail.flush();
        this.is_adding = false;
        this.selected_id = meeting_id;
        this.render();
    }

    add_meeting(): void {
        if (this.is_adding) {
            return;
        }
        this.detail.flush();
        this.is_adding = true;
        this.adding.reset(new Date());
        this.render();
    }

    private added(meeting_id: string | undefined): void {
        this.is_adding = false;
        if (meeting_id !== undefined) {
            this.selected_id = meeting_id;
        }
        this.render();
    }

    open_settings(): void {
        ui.open_settings("plugin").catch((err: unknown) => console.error(err));
    }

    private render(): void {
        const state = this.client.state;
        if (state === undefined) {
            return;
        }
        if (
            this.selected_id !== undefined
            && state.live?.id !== this.selected_id
            && !state.list_meetings.some((record) => record.id === this.selected_id)
        ) {
            this.selected_id = undefined;
        }
        this.list.render();
        const live = state.live;
        const failed = state.list_meetings.find((record) => record.id === this.shown_live_id);
        if (live === undefined && this.selected_id === undefined && failed?.phase === "failed") {
            this.selected_id = failed.id;
        }
        this.shown_live_id = live !== undefined && (this.selected_id === undefined || this.selected_id === live.id) ? live.id : undefined;
        const selected = state.list_meetings.find((record) => record.id === this.selected_id);
        let view: HTMLElement;
        if (this.is_adding) {
            view = this.adding.element;
            this.swap(view);
        } else if (live !== undefined && (this.selected_id === undefined || this.selected_id === live.id)) {
            view = this.live.element;
            this.swap(view);
            this.live.show(live);
        } else if (selected !== undefined) {
            view = this.detail.element;
            this.swap(view);
            this.detail.show(selected);
        } else {
            view = this.home.element;
            this.swap(view);
            this.home.render();
        }
        if (view !== this.live.element) {
            this.live.hide();
        }
    }

    private swap(view: HTMLElement): void {
        if (this.shown === view) {
            return;
        }
        this.shown = view;
        this.content.replaceChildren(view);
        if (!Dom.is_reduced_motion()) {
            view.animate([{ opacity: 0, transform: "scale(0.985)" }, { opacity: 1, transform: "none" }], { duration: 280, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
        }
    }
}

new MeetingsPage().start().catch((err: unknown) => console.error(err));
