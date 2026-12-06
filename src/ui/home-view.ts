import { Secretary } from "../meeting/secretary.js";
import type { MeetingsClient } from "../meetings-client.js";
import { Dom } from "./dom.js";
import { Icons } from "./icons.js";
import { Marks } from "./marks.js";

/**
 * What the page shows with no meeting open: the secretary, what it does,
 * which of the things it needs are ready, and a way to set it up.
 */
export class HomeView {
    readonly element = Dom.element("div", "home-view");
    private readonly mark = Marks.secretary("", undefined, 72);
    private readonly name = Dom.element("h2", "home-name");
    private readonly chips = Dom.element("div", "readiness-row");
    private readonly setup = Dom.element("button", "setup-button");
    private readonly client: MeetingsClient;

    /**
     * @param client - the meetings
     * @param open_settings - opens the plugin's settings
     */
    constructor(client: MeetingsClient, open_settings: () => void) {
        this.client = client;
        this.setup.type = "button";
        this.setup.addEventListener("click", open_settings);
        const blurb = Dom.element("p", "home-blurb", "Joins your Google Meet and Zoom meetings, records each speaker and writes the minutes.");
        this.element.append(this.mark, this.name, blurb, this.chips, this.setup);
    }

    /** Show the secretary as it is now. */
    render(): void {
        const state = this.client.state;
        if (state === undefined) {
            return;
        }
        const settings = state.settings;
        const name = Secretary.display_name(settings);
        Marks.fill_secretary(this.mark, Secretary.initials(settings), this.client.picture_url);
        this.name.textContent = name;
        this.setup.textContent = `Set Up ${name}…`;
        const list_items: [string, boolean, string][] = [
            ["Google Meet", settings.map_accounts.google?.state === "signedIn", "Signed in to Google, Meet lets it in under the account's name; otherwise it asks to join as a guest"],
            ["Zoom", settings.map_accounts.zoom?.state === "signedIn", "Signed in to Zoom, it can join meetings that require an account"],
            ["Transcription", state.list_models.length > 0, "Without a speech model it still records, and transcribes once one is downloaded"],
        ];
        this.chips.replaceChildren(...list_items.map(([title, is_ready, help]) => {
            const chip = Dom.element("span", `readiness-chip${is_ready ? " is-ready" : ""}`);
            chip.title = help;
            chip.append(is_ready ? Dom.icon(Icons.CHECK, "readiness-icon") : Dom.element("span", "readiness-ring"), Dom.element("span", "", title));
            return chip;
        }));
    }
}
