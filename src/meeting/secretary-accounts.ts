import { RollRookError } from "@rollrook-ai/sdk";
import type { BrowserApi, BrowserCookie } from "@rollrook-ai/sdk";
import { MeetingError } from "./meeting-error.js";
import { Pause } from "./meeting-page.js";
import { MeetingRunner } from "./meeting-runner.js";
import type { SignInState } from "./meetings-sync.js";
import type { MeetingSettings, SecretaryAccount, SecretaryService } from "./secretary.js";
import { Secretary, SecretaryServices, SecretarySwitch } from "./secretary.js";

/** The calls of the secretary's browser the accounts use. */
export type SecretaryBrowser = Pick<BrowserApi, "status" | "open" | "navigate" | "focus" | "bring_forward" | "close" | "evaluate" | "cookies" | "delete_cookies">;

/** What the accounts need of the background view that owns them. */
export interface SecretaryAccountsHost {
    /** The settings, whose accounts these read and write. */
    settings(): MeetingSettings;
    /** Whether the secretary is in a meeting now. */
    is_in_meeting(): boolean;
    /** Start the secretary's browser hidden, with its camera, or do nothing when it runs. */
    launch_browser(): Promise<void>;
    /** Hide the secretary's browser again, once the user is done with it. */
    hide_browser(): Promise<void>;
    /** Keep the settings now. */
    write_settings(): Promise<void>;
    /** Keep the settings soon, once for a burst of changes. */
    save_settings_soon(): void;
    /** Tell the views. */
    changed(): void;
}

/** Time as the accounts see it, real in RollRook and stepped in tests. */
export interface SecretaryClock {
    now(): number;
    pause(milliseconds: number): Promise<void>;
}

/**
 * The secretary's Google and Zoom accounts in its own browser: which it is
 * signed in to, read from the browser's cookies; signing it in on the
 * service's page, which the user fills in, and watching the cookies until it
 * is; switching to another account; and signing it out.
 */
export class SecretaryAccounts {
    static readonly SIGN_IN_POLL_MS = 1500;
    static readonly SIGN_IN_LIMIT_MS = 15 * 60 * 1000;
    static readonly SUCCEEDED_LINGER_MS = 1400;
    static readonly SIGN_OUT_CHECKS = 8;
    static readonly IDENTITY_EVERY = 4;
    static readonly IDENTITY_TRIES = 10;
    static readonly IDENTITY_PAUSE_MS = 400;
    static readonly BODY_TEXT = "document.body ? document.body.innerText : ''";
    static readonly REAL_CLOCK: SecretaryClock = {
        now: () => Date.now(),
        pause: (milliseconds: number) => Pause.for(milliseconds),
    };

    sign_in: SignInState | undefined = undefined;
    readonly set_signing_out = new Set<SecretaryService>();
    readonly map_account_problems: Partial<Record<SecretaryService, string>> = {};
    is_reading_accounts = false;
    private readonly host: SecretaryAccountsHost;
    private readonly browser: SecretaryBrowser;
    private readonly profile: string;
    private readonly clock: SecretaryClock;
    private sign_in_token = 0;
    /** The page the user signs in on, while it is open. */
    private sign_in_page_id: string | undefined = undefined;
    /** The sign-in under way, settled once it succeeds, fails or is dismissed. */
    running: Promise<void> = Promise.resolve();

    /**
     * @param options - the owner, the browser, its profile and the clock
     */
    constructor(options: { host: SecretaryAccountsHost; browser: SecretaryBrowser; profile: string; clock?: SecretaryClock }) {
        this.host = options.host;
        this.browser = options.browser;
        this.profile = options.profile;
        this.clock = options.clock ?? SecretaryAccounts.REAL_CLOCK;
    }

    /** Read which accounts the secretary's browser is signed in to, from its cookies. */
    async refresh(): Promise<void> {
        if (this.is_reading_accounts) {
            return;
        }
        this.is_reading_accounts = true;
        this.host.changed();
        try {
            const list_cookies = await this.cookies();
            for (const service of SecretaryServices.LIST_SERVICES) {
                const state = SecretaryServices.state(service, list_cookies);
                const known = this.host.settings().map_accounts[service];
                const signed_out = state === "signedOut";
                this.host.settings().map_accounts[service] = {
                    name: signed_out ? "" : known?.name ?? "",
                    email: signed_out ? "" : known?.email ?? "",
                    state,
                    checked_at: new Date(this.clock.now()),
                };
            }
            this.host.save_settings_soon();
            await this.name_unnamed_google();
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            console.error(`cannot read the secretary's accounts: ${err.message}`);
        } finally {
            this.is_reading_accounts = false;
            this.host.changed();
        }
    }

    /**
     * Sign the secretary in to a service, or switch its account there.
     *
     * @param service - the service
     * @param is_switch - whether it changes the account signed in now
     */
    begin_sign_in(service: SecretaryService, is_switch: boolean): void {
        this.can_change_accounts();
        this.sign_in_token += 1;
        const token = this.sign_in_token;
        delete this.map_account_problems[service];
        const known = this.host.settings().map_accounts[service];
        const previous: SecretaryAccount | undefined = is_switch ? known ?? { name: "", email: "", state: "signedIn", checked_at: new Date(this.clock.now()) } : undefined;
        this.sign_in = {
            service,
            stage: "starting",
            message: "",
            previous: previous === undefined ? undefined : { name: previous.name, email: previous.email },
            is_previous_still_signed_in: false,
        };
        this.host.changed();
        this.running = this.run_sign_in(service, previous, token).catch((err: unknown) => console.error(err));
    }

    /** Stop watching the sign-in and close its card. */
    dismiss_sign_in(): void {
        this.sign_in_token += 1;
        this.sign_in = undefined;
        this.host.changed();
    }

    /** Bring the sign-in page to the front, opening it again when the user closed it. */
    async show_sign_in(): Promise<void> {
        const sign_in = this.sign_in;
        if (sign_in === undefined || sign_in.stage !== "waiting") {
            await this.browser.bring_forward(this.profile);
            return;
        }
        if (this.sign_in_page_id !== undefined) {
            try {
                await this.browser.focus(this.sign_in_page_id);
                return;
            } catch (err: unknown) {
                if (!(err instanceof RollRookError)) {
                    throw err;
                }
            }
        }
        await this.host.launch_browser();
        this.sign_in_page_id = await this.browser.open(SecretaryServices.MAP_SIGN_IN_URLS[sign_in.service], { profile: this.profile, is_background: false });
    }

    /**
     * Sign the secretary out of a service, in its own browser only.
     *
     * @param service - the service
     */
    async sign_out(service: SecretaryService): Promise<void> {
        this.can_change_accounts();
        if (this.set_signing_out.has(service)) {
            return;
        }
        this.set_signing_out.add(service);
        delete this.map_account_problems[service];
        this.host.changed();
        let page_id: string | undefined = undefined;
        try {
            await this.host.launch_browser();
            page_id = await this.browser.open(MeetingRunner.BLANK_URL, { profile: this.profile, is_background: true });
            if (!await this.sign_out_session(service, page_id)) {
                throw new MeetingError(`${SecretaryServices.MAP_TITLES[service]} kept the secretary's browser signed in; try again`);
            }
            this.host.settings().map_accounts[service] = { name: "", email: "", state: "signedOut", checked_at: new Date(this.clock.now()) };
            await this.host.write_settings();
        } catch (err: unknown) {
            if (!(err instanceof MeetingError || err instanceof RollRookError)) {
                throw err;
            }
            this.map_account_problems[service] = err.message;
        } finally {
            if (page_id !== undefined) {
                await this.close_quietly(page_id);
            }
            this.set_signing_out.delete(service);
            this.host.changed();
        }
    }

    /**
     * Open the page where the service's account name is changed.
     *
     * @param service - the service
     */
    async open_name_page(service: SecretaryService): Promise<void> {
        await this.host.launch_browser();
        await this.browser.open(SecretaryServices.MAP_NAME_URLS[service], { profile: this.profile, is_background: false });
    }

    private async cookies(): Promise<BrowserCookie[]> {
        return this.browser.cookies({
            profile: this.profile,
            list_domains: SecretaryServices.LIST_SERVICES.flatMap((service: SecretaryService) => [...SecretaryServices.MAP_SIGN_OUT_DOMAINS[service]]),
        });
    }

    private async all_cookies(): Promise<BrowserCookie[]> {
        return this.browser.cookies({ profile: this.profile });
    }

    private can_change_accounts(): void {
        if (this.host.is_in_meeting()) {
            throw new MeetingError(`${Secretary.display_name(this.host.settings())} is in a meeting; change its accounts once it leaves`);
        }
    }

    /** @returns whether the browser is no longer signed in to the service */
    private async sign_out_session(service: SecretaryService, page_id: string): Promise<boolean> {
        const list_doomed = SecretaryServices.cookies_to_sign_out(service, await this.all_cookies());
        await this.browser.delete_cookies(list_doomed.map((cookie: BrowserCookie) => ({ name: cookie.name, domain: cookie.domain })), this.profile);
        if (SecretaryServices.state(service, await this.cookies()) !== "signedIn") {
            return true;
        }
        await this.browser.navigate(page_id, SecretaryServices.MAP_SIGN_OUT_URLS[service]);
        for (let check = 0; check < SecretaryAccounts.SIGN_OUT_CHECKS; check += 1) {
            await this.clock.pause(SecretaryAccounts.SIGN_IN_POLL_MS);
            if (SecretaryServices.state(service, await this.cookies()) !== "signedIn") {
                return true;
            }
        }
        return false;
    }

    private stage(token: number, change: Partial<SignInState>): boolean {
        if (token !== this.sign_in_token || this.sign_in === undefined) {
            return false;
        }
        this.sign_in = { ...this.sign_in, ...change };
        this.host.changed();
        return true;
    }

    private async run_sign_in(service: SecretaryService, previous: SecretaryAccount | undefined, token: number): Promise<void> {
        let page_id: string | undefined = undefined;
        try {
            await this.host.launch_browser();
            const rule = new SecretarySwitch(previous);
            const sign_in_url = SecretaryServices.MAP_SIGN_IN_URLS[service];
            if (previous === undefined) {
                page_id = await this.browser.open(sign_in_url, { profile: this.profile, is_background: false });
                this.sign_in_page_id = page_id;
            } else {
                this.stage(token, { stage: "signing_out" });
                page_id = await this.browser.open(MeetingRunner.BLANK_URL, { profile: this.profile, is_background: true });
                this.sign_in_page_id = page_id;
                if (await this.sign_out_session(service, page_id)) {
                    rule.observe("signedOut");
                }
                await this.browser.navigate(page_id, sign_in_url);
                await this.browser.focus(page_id);
            }
            if (!this.stage(token, { stage: "waiting" })) {
                return;
            }
            const deadline = this.clock.now() + SecretaryAccounts.SIGN_IN_LIMIT_MS;
            let polls_since_identity = SecretaryAccounts.IDENTITY_EVERY;
            while (this.clock.now() < deadline) {
                await this.clock.pause(SecretaryAccounts.SIGN_IN_POLL_MS);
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
                    if (polls_since_identity < SecretaryAccounts.IDENTITY_EVERY) {
                        continue;
                    }
                    polls_since_identity = 0;
                }
                const identity = await this.read_identity(service);
                if (!rule.accepts(identity)) {
                    this.stage(token, { is_previous_still_signed_in: true });
                    continue;
                }
                this.host.settings().map_accounts[service] = { name: identity.name, email: identity.email, state: "signedIn", checked_at: new Date(this.clock.now()) };
                await this.host.write_settings();
                this.stage(token, { stage: "succeeded" });
                await this.close_sign_in_page(token, page_id);
                page_id = undefined;
                await this.clock.pause(SecretaryAccounts.SUCCEEDED_LINGER_MS);
                if (token === this.sign_in_token) {
                    this.sign_in = undefined;
                    this.host.changed();
                }
                return;
            }
            this.stage(token, { stage: "failed", message: "The sign-in page waited too long. Try again when you are ready." });
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
            this.stage(token, { stage: "failed", message: err.message });
        } finally {
            await this.close_sign_in_page(token, page_id);
            if (this.sign_in === undefined || this.sign_in.stage === "failed") {
                await this.host.hide_browser();
            }
        }
    }

    /** Close a sign-in's page: the one shown now while the sign-in is the latest, else the one it opened. */
    private async close_sign_in_page(token: number, opened_id: string | undefined): Promise<void> {
        let page_id = opened_id;
        if (token === this.sign_in_token) {
            page_id = this.sign_in_page_id ?? opened_id;
            this.sign_in_page_id = undefined;
        }
        if (page_id !== undefined) {
            await this.close_quietly(page_id);
        }
    }

    /** Read the Google account's name and email when the browser is signed in but they are not known, and it runs. */
    private async name_unnamed_google(): Promise<void> {
        const account = this.host.settings().map_accounts.google;
        if (account === undefined || account.state !== "signedIn" || account.email !== "" || this.sign_in !== undefined) {
            return;
        }
        if (!(await this.browser.status(this.profile)).is_running) {
            return;
        }
        const identity = await this.read_identity("google");
        const current = this.host.settings().map_accounts.google;
        if (identity.email === "" || current === undefined || current.state !== "signedIn") {
            return;
        }
        this.host.settings().map_accounts.google = { ...current, name: identity.name, email: identity.email };
        this.host.save_settings_soon();
    }

    private async read_identity(service: SecretaryService): Promise<{ name: string; email: string }> {
        const unnamed = { name: "", email: "" };
        if (service !== "google") {
            return unnamed;
        }
        let page_id: string | undefined = undefined;
        try {
            page_id = await this.browser.open(SecretaryServices.GOOGLE_ACCOUNTS_URL, { profile: this.profile, is_background: true });
            let text = "";
            for (let attempt = 0; attempt < SecretaryAccounts.IDENTITY_TRIES && text === ""; attempt += 1) {
                await this.clock.pause(SecretaryAccounts.IDENTITY_PAUSE_MS);
                const value = await this.browser.evaluate(page_id, SecretaryAccounts.BODY_TEXT);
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
                await this.close_quietly(page_id);
            }
        }
    }

    private async close_quietly(page_id: string): Promise<void> {
        try {
            await this.browser.close(page_id);
        } catch (err: unknown) {
            if (!(err instanceof RollRookError)) {
                throw err;
            }
        }
    }
}
