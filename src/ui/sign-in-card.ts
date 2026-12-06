import type { SignInState } from "../meeting/meetings-sync.js";
import { Secretary, SecretaryServices } from "../meeting/secretary.js";
import type { MeetingsClient } from "../meetings-client.js";
import { Dom } from "./dom.js";
import { Icons } from "./icons.js";
import { Marks } from "./marks.js";

/**
 * The card over the settings while the secretary signs in to Google or
 * Zoom in its own browser: what to do there, then that it is done or why it
 * is not.
 */
export class SignInCard {
    static readonly CLOSE_MS = 200;

    readonly element = Dom.element("div", "sign-in-layer");
    private readonly card = Dom.element("div", "sign-in-card");
    private readonly mark = Marks.secretary("", undefined, 38);
    private readonly title = Dom.element("h2", "sign-in-title");
    private readonly tag = Dom.element("span", "sign-in-tag");
    private readonly body = Dom.element("div", "sign-in-body");
    private readonly client: MeetingsClient;
    private shown_key = "";
    private close_timer: ReturnType<typeof setTimeout> | undefined = undefined;

    /**
     * @param client - the meetings
     */
    constructor(client: MeetingsClient) {
        this.client = client;
        this.element.hidden = true;
        const header = Dom.element("div", "sign-in-header");
        const texts = Dom.element("div", "sign-in-heading");
        texts.append(this.title, this.tag);
        const close = Dom.icon_button(Icons.CLOSE, "Close", "icon-button sign-in-close");
        close.addEventListener("click", () => this.dismiss());
        header.append(this.mark, texts, Dom.element("span", "rr-grow"), close);
        this.card.setAttribute("role", "dialog");
        this.card.setAttribute("aria-modal", "true");
        this.card.append(header, this.body);
        this.element.append(this.card);
        document.addEventListener("keydown", (event: KeyboardEvent) => {
            if (event.key === "Escape" && !this.element.hidden) {
                this.dismiss();
            }
        });
    }

    /** Show the sign-in as it stands, or close the card when there is none. */
    render(): void {
        const state = this.client.state;
        const sign_in = state?.sign_in;
        if (state === undefined || sign_in === undefined) {
            this.close();
            return;
        }
        clearTimeout(this.close_timer);
        if (this.element.hidden || this.element.classList.contains("is-closing")) {
            this.element.hidden = false;
            this.element.classList.remove("is-closing");
            this.element.classList.add("is-opening");
            requestAnimationFrame(() => requestAnimationFrame(() => this.element.classList.remove("is-opening")));
        }
        const name = Secretary.display_name(state.settings);
        const service = SecretaryServices.MAP_TITLES[sign_in.service];
        Marks.fill_secretary(this.mark, Secretary.initials(state.settings), this.client.picture_url);
        this.title.textContent = sign_in.previous === undefined ? `Sign ${name} in to ${service}` : `Switch ${name}'s ${service} account`;
        this.tag.textContent = `In ${name}'s own browser`;
        const key = `${sign_in.service}/${sign_in.stage}/${sign_in.is_previous_still_signed_in}/${sign_in.message}/${name}`;
        if (key === this.shown_key) {
            return;
        }
        const is_stage_change = this.shown_key.split("/")[1] !== sign_in.stage;
        this.shown_key = key;
        this.body.replaceChildren(...this.stage(sign_in, name, service));
        if (is_stage_change && !Dom.is_reduced_motion()) {
            this.body.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 260, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
        }
    }

    private dismiss(): void {
        this.client.send({ type: "dismiss_sign_in" }).catch((err: unknown) => console.error(err));
        this.close();
    }

    private close(): void {
        if (this.element.hidden || this.element.classList.contains("is-closing")) {
            return;
        }
        this.element.classList.add("is-closing");
        this.shown_key = "";
        this.close_timer = setTimeout(() => {
            this.element.hidden = true;
            this.element.classList.remove("is-closing");
        }, SignInCard.CLOSE_MS);
    }

    private stage(sign_in: SignInState, name: string, service: string): HTMLElement[] {
        const previous = sign_in.previous?.name !== undefined && sign_in.previous.name !== "" ? sign_in.previous.name : sign_in.previous?.email || "the account";
        switch (sign_in.stage) {
            case "starting":
                return [SignInCard.progress(`Opening ${name}'s browser…`)];
            case "signing_out": {
                const line = SignInCard.progress(`Signing ${previous} out of ${name}'s browser…`);
                line.title = `Only ${name}'s browser is signed out; your own Chrome is not touched`;
                return [line];
            }
            case "waiting": {
                const first = SignInCard.step(1, sign_in.previous === undefined ? `Sign in on the ${service} page that opened` : `Sign in with the other account on the ${service} page that opened`);
                first.title = "RollRook never sees or types the password";
                if (sign_in.is_previous_still_signed_in) {
                    const warning = Dom.element("div", "sign-in-warning");
                    warning.append(Dom.icon(Icons.WARNING, "warning-icon"), Dom.element("span", "", `The page is still signed in as ${previous}. Sign out there, or add the other account.`));
                    first.querySelector(".step-texts")?.append(warning);
                }
                const second = SignInCard.step(2, "Come back here");
                const waiting = Dom.element("div", "sign-in-waiting");
                waiting.append(Marks.working_dots(), Dom.element("span", "", `Waiting for ${service} to sign in`));
                second.querySelector(".step-texts")?.append(waiting);
                const show = Dom.element("button", "show-page-button");
                show.type = "button";
                show.title = `Bring ${name}'s browser to the front, with the ${service} page open`;
                show.append(Dom.icon(Icons.OPEN, "button-icon"), Dom.element("span", "", "Show Window"));
                show.addEventListener("click", () => {
                    this.client.send({ type: "show_sign_in" }).catch((err: unknown) => console.error(err));
                });
                return [first, second, show];
            }
            case "succeeded": {
                const done = Dom.element("div", "sign-in-done");
                done.append(Dom.icon(Icons.CHECK, "done-icon"), Dom.element("span", "", `${name} is signed in to ${service}`));
                return [done];
            }
            case "failed": {
                const failure = Dom.element("div", "sign-in-failure");
                failure.append(Dom.icon(Icons.WARNING, "warning-icon"), Dom.element("span", "", sign_in.message));
                const actions = Dom.element("div", "sign-in-actions");
                const close = Dom.element("button", "", "Close");
                close.type = "button";
                close.addEventListener("click", () => this.dismiss());
                const retry = Dom.element("button", "rr-primary", "Try Again");
                retry.type = "button";
                retry.addEventListener("click", () => {
                    this.client.send({ type: "sign_in", service: sign_in.service, is_switch: sign_in.previous !== undefined }).catch((err: unknown) => console.error(err));
                });
                actions.append(Dom.element("span", "rr-grow"), close, retry);
                return [failure, actions];
            }
            default:
                return [];
        }
    }

    private static progress(text: string): HTMLElement {
        const line = Dom.element("div", "sign-in-progress");
        line.append(Dom.element("span", "spinner"), Dom.element("span", "", text));
        return line;
    }

    private static step(number: number, title: string): HTMLElement {
        const step = Dom.element("div", "sign-in-step");
        const texts = Dom.element("div", "step-texts");
        texts.append(Dom.element("div", "step-title", title));
        step.append(Dom.element("span", "step-number", String(number)), texts);
        return step;
    }
}
