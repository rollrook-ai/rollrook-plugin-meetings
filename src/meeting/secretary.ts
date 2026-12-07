import { Wire } from "@rollrook-ai/sdk";
import type { JsonObject } from "@rollrook-ai/sdk";
import { MeetingJson } from "./meeting-json.js";
import type { MeetingPlatform } from "./meeting-link.js";

/** An account the secretary signs in to in its own browser. */
export type SecretaryService = "google" | "zoom";

/** Whether the secretary's browser is signed in to a service; `expired` when Zoom remembers the account but its session ended. */
export type SecretarySignInState = "unknown" | "signedOut" | "signedIn" | "expired";

/** How the secretary joins a service's meetings: as a guest under its own name, or with the account signed in to its browser. */
export type JoinMode = "guest" | "account";

/** How long meetings are kept. */
export type MeetingRetention = "month" | "quarter" | "year" | "forever";

/** A cookie by its name and domain, never its value. */
export interface CookieName {
    name: string;
    domain: string;
}

/** The account the secretary's browser is signed in to on a service, as last read. */
export interface SecretaryAccount {
    name: string;
    email: string;
    state: SecretarySignInState;
    checked_at: Date;
}

/** The secretary's settings: its name, how it joins each service, its accounts as last read, the speech model and how long meetings are kept. */
export interface MeetingSettings {
    secretary_name: string;
    map_join_modes: Record<SecretaryService, JoinMode>;
    map_accounts: Partial<Record<SecretaryService, SecretaryAccount>>;
    /** A ready speech-to-text model's id, or undefined for RollRook's default. */
    transcription_model: string | undefined;
    retention: MeetingRetention;
}

/** The services the secretary signs in to: their pages and how their cookies tell whether it is signed in. */
export class SecretaryServices {
    static readonly LIST_SERVICES: readonly SecretaryService[] = ["google", "zoom"];

    static readonly LIST_STATES: readonly SecretarySignInState[] = ["unknown", "signedOut", "signedIn", "expired"];

    static readonly MAP_TITLES: Readonly<Record<SecretaryService, string>> = {
        google: "Google",
        zoom: "Zoom",
    };

    static readonly MAP_PLATFORMS: Readonly<Record<SecretaryService, MeetingPlatform>> = {
        google: "meet",
        zoom: "zoom",
    };

    /**
     * @param platform - a meeting service
     * @returns the account it is joined with
     */
    static of_platform(platform: MeetingPlatform): SecretaryService {
        return platform === "meet" ? "google" : "zoom";
    }

    static readonly MAP_SIGN_IN_URLS: Readonly<Record<SecretaryService, string>> = {
        google: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmyaccount.google.com%2F",
        zoom: "https://zoom.us/signin",
    };

    static readonly MAP_NAME_URLS: Readonly<Record<SecretaryService, string>> = {
        google: "https://myaccount.google.com/profile/name",
        zoom: "https://zoom.us/profile",
    };

    static readonly MAP_SIGN_OUT_URLS: Readonly<Record<SecretaryService, string>> = {
        google: "https://accounts.google.com/Logout",
        zoom: "https://zoom.us/logout",
    };

    static readonly MAP_COOKIE_DOMAINS: Readonly<Record<SecretaryService, string>> = {
        google: "google.com",
        zoom: "zoom.us",
    };

    static readonly MAP_SIGN_OUT_DOMAINS: Readonly<Record<SecretaryService, readonly string[]>> = {
        google: ["google.com", "youtube.com", "googleusercontent.com"],
        zoom: ["zoom.us", "zoom.com"],
    };

    /** Where Google lists the browser's signed-in accounts as JSON. */
    static readonly GOOGLE_ACCOUNTS_URL = "https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard";

    private static readonly SET_GOOGLE_SESSION: ReadonlySet<string> = new Set(["SID", "__Secure-1PSID", "__Secure-3PSID"]);
    private static readonly SET_ZOOM_SESSION: ReadonlySet<string> = new Set(["_zm_ssid"]);
    private static readonly SET_ZOOM_ACCOUNT: ReadonlySet<string> = new Set(["zm_aid", "zm_haid"]);
    private static readonly COUNTRY_SUFFIX_LABELS_MAX = 2;
    private static readonly COUNTRY_LABEL_LENGTH_MAX = 3;

    /**
     * @param cookie - a cookie
     * @param wanted - a domain
     * @returns whether the cookie belongs to the domain or one under it
     */
    static is_for(cookie: CookieName, wanted: string): boolean {
        const bare = cookie.domain.startsWith(".") ? cookie.domain.slice(1) : cookie.domain;
        return bare === wanted || bare.endsWith(`.${wanted}`);
    }

    /**
     * @param service - a service
     * @param list_cookies - the browser's cookies
     * @returns whether it is signed in to the service
     */
    static state(service: SecretaryService, list_cookies: readonly CookieName[]): SecretarySignInState {
        const domain = SecretaryServices.MAP_COOKIE_DOMAINS[service];
        const set_names = new Set(list_cookies.filter((cookie: CookieName) => SecretaryServices.is_for(cookie, domain)).map((cookie: CookieName) => cookie.name));
        const has_any = (set_wanted: ReadonlySet<string>): boolean => [...set_wanted].some((name: string) => set_names.has(name));
        if (service === "google") {
            return has_any(SecretaryServices.SET_GOOGLE_SESSION) ? "signedIn" : "signedOut";
        }
        if (has_any(SecretaryServices.SET_ZOOM_SESSION)) {
            return "signedIn";
        }
        return has_any(SecretaryServices.SET_ZOOM_ACCOUNT) ? "expired" : "signedOut";
    }

    /**
     * The cookies whose removal signs the secretary out of a service and of
     * nothing else: its own domains and, for Google, its country domains.
     *
     * @param service - a service
     * @param list_cookies - the browser's cookies
     * @returns those to delete
     */
    static cookies_to_sign_out<Cookie extends CookieName>(service: SecretaryService, list_cookies: readonly Cookie[]): Cookie[] {
        return list_cookies.filter((cookie: Cookie) =>
            SecretaryServices.MAP_SIGN_OUT_DOMAINS[service].some((domain: string) => SecretaryServices.is_for(cookie, domain))
            || (service === "google" && SecretaryServices.is_google_country_domain(cookie.domain)));
    }

    /**
     * Google's account list names its first account; the JSON is
     * `["gaia.l.a.r", [["gaia.l.a", 1, name, email, …], …]]`.
     *
     * @param text - the list page's text
     * @returns the first account's name and email, or undefined when there is none
     */
    static google_first_account(text: string): { name: string; email: string } | undefined {
        let raw: unknown;
        try {
            raw = JSON.parse(text);
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                return undefined;
            }
            throw err;
        }
        const list_accounts = Array.isArray(raw) ? raw[1] : undefined;
        if (!Array.isArray(list_accounts)) {
            return undefined;
        }
        for (const account of list_accounts) {
            if (Array.isArray(account) && typeof account[3] === "string" && account[3].includes("@")) {
                return { name: typeof account[2] === "string" ? account[2] : "", email: account[3] };
            }
        }
        return undefined;
    }

    private static is_google_country_domain(domain: string): boolean {
        const list_labels = domain.split(".").filter((label: string) => label !== "").map((label: string) => label.toLowerCase());
        const google_index = list_labels.lastIndexOf("google");
        if (google_index < 0) {
            return false;
        }
        const list_suffix = list_labels.slice(google_index + 1);
        return list_suffix.length > 0
            && list_suffix.length <= SecretaryServices.COUNTRY_SUFFIX_LABELS_MAX
            && list_suffix.every((label: string) => label.length <= SecretaryServices.COUNTRY_LABEL_LENGTH_MAX && /^\p{L}+$/u.test(label));
    }
}

/**
 * Switching a service's account: until the browser has been seen signed
 * out, a signed-in browser is still the old account unless it names a
 * different email.
 */
export class SecretarySwitch {
    readonly previous_email: string;
    readonly is_switch: boolean;
    private has_seen_signed_out = false;

    /**
     * @param previous - the account being switched from, or undefined for a first sign-in
     */
    constructor(previous: SecretaryAccount | undefined) {
        this.previous_email = SecretarySwitch.folded(previous?.email ?? "");
        this.is_switch = previous !== undefined;
    }

    /**
     * @param state - the browser's latest sign-in state
     */
    observe(state: SecretarySignInState): void {
        if (state !== "signedIn") {
            this.has_seen_signed_out = true;
        }
    }

    /**
     * @param identity - the account the browser is signed in as
     * @returns whether it is the new account
     */
    accepts(identity: { email: string }): boolean {
        if (!this.is_switch || this.has_seen_signed_out) {
            return true;
        }
        const email = SecretarySwitch.folded(identity.email);
        return email !== "" && this.previous_email !== "" && email !== this.previous_email;
    }

    /** Whether the account must be read to tell the new from the old. */
    get needs_identity(): boolean {
        return this.is_switch && !this.has_seen_signed_out;
    }

    private static folded(email: string): string {
        return email.trim().toLowerCase();
    }
}

/** The secretary's settings: defaults, names, and their kept JSON (the native `settings.json` shape). */
export class Secretary {
    static readonly FALLBACK_NAME = "Secretary";

    static readonly NAME_LENGTH_MAX = 40;

    static readonly LIST_JOIN_MODES: readonly JoinMode[] = ["guest", "account"];

    static readonly MAP_JOIN_MODE_TITLES: Readonly<Record<JoinMode, string>> = {
        guest: "Join as Guest",
        account: "Join with Account",
    };

    /**
     * The browser profile each way of joining runs in: guests in one that is
     * never signed in to Google or Zoom, accounts in the one they sign in to,
     * which holds the sign-ins carried over from the native app.
     */
    static readonly MAP_PROFILES: Readonly<Record<JoinMode, string>> = {
        guest: "guest",
        account: "default",
    };

    static readonly LIST_RETENTIONS: readonly MeetingRetention[] = ["month", "quarter", "year", "forever"];

    static readonly MAP_RETENTION_TITLES: Readonly<Record<MeetingRetention, string>> = {
        month: "30 days",
        quarter: "90 days",
        year: "A year",
        forever: "Always",
    };

    private static readonly DAY_MS = 86_400_000;

    private static readonly MAP_RETENTION_DAYS: Readonly<Record<MeetingRetention, number | undefined>> = {
        month: 30,
        quarter: 90,
        year: 365,
        forever: undefined,
    };

    /**
     * @returns settings with nothing set
     */
    static initial(): MeetingSettings {
        return {
            secretary_name: "",
            map_join_modes: { google: "guest", zoom: "guest" },
            map_accounts: {},
            transcription_model: undefined,
            retention: "quarter",
        };
    }

    /**
     * @param settings - the settings
     * @returns the secretary's name, or the fallback when it has none
     */
    static display_name(settings: MeetingSettings): string {
        const trimmed = settings.secretary_name.trim();
        return trimmed === "" ? Secretary.FALLBACK_NAME : trimmed;
    }

    /**
     * @param settings - the settings
     * @returns whether the user named it
     */
    static is_named(settings: MeetingSettings): boolean {
        return settings.secretary_name.trim() !== "";
    }

    /**
     * @param name - a name
     * @returns the first letters of its first two words, upper case
     */
    static initials_of(name: string): string {
        return name.split(/\s+/).filter((word: string) => word !== "").slice(0, 2).map((word: string) => [...word][0] ?? "").join("").toUpperCase();
    }

    /**
     * @param settings - the settings
     * @returns the secretary's initials
     */
    static initials(settings: MeetingSettings): string {
        return Secretary.initials_of(Secretary.display_name(settings));
    }

    /**
     * @param settings - the settings
     * @param platform - a meeting service
     * @returns how the secretary joins its meetings
     */
    static join_mode(settings: MeetingSettings, platform: MeetingPlatform): JoinMode {
        return settings.map_join_modes[SecretaryServices.of_platform(platform)];
    }

    /**
     * The name a service shows the secretary under: as a guest, the name it
     * types; with an account, on Meet the signed-in Google account's and on
     * Zoom the name it types on its join page.
     *
     * @param settings - the settings
     * @param platform - the service
     * @param mode - how it joins
     * @returns the name
     */
    static shown_name(settings: MeetingSettings, platform: MeetingPlatform, mode: JoinMode): string {
        const account = settings.map_accounts.google;
        if (mode === "account" && platform === "meet" && account !== undefined && account.state === "signedIn" && account.name !== "") {
            return account.name;
        }
        return Secretary.display_name(settings);
    }

    /**
     * @param account - a signed-in account
     * @param secretary_name - the secretary's name
     * @returns whether the account shows another name than the secretary's
     */
    static shows_another_name(account: SecretaryAccount, secretary_name: string): boolean {
        if (account.state !== "signedIn") {
            return false;
        }
        const fold = (text: string): string => text.split(/\s+/).filter((word: string) => word !== "").join(" ").toLowerCase();
        const shown = fold(account.name);
        return shown !== "" && shown !== fold(secretary_name);
    }

    /**
     * What the settings say a service shows the secretary as: a guest under
     * the name it types; with a signed-in account, Meet the account's own
     * name and Zoom the typed name where its join page asks for one; with no
     * account signed in yet, a guest still.
     *
     * @param service - the service
     * @param mode - how the secretary joins it
     * @param account - its account, as last read
     * @param secretary_name - the secretary's name
     * @returns the sentence
     */
    static name_line(service: SecretaryService, mode: JoinMode, account: SecretaryAccount | undefined, secretary_name: string): string {
        const is_signed_in = account !== undefined && account.state === "signedIn";
        if (mode === "account" && !is_signed_in) {
            const app = service === "google" ? "Meet" : "Zoom";
            return `No ${SecretaryServices.MAP_TITLES[service]} account is signed in yet, so ${app} shows ${secretary_name} as a guest.`;
        }
        if (service === "zoom") {
            return mode === "guest"
                ? `Zoom shows ${secretary_name}, typed on its join page.`
                : `Zoom shows ${secretary_name} where its join page asks for a name, else this account's name.`;
        }
        if (mode === "guest") {
            return `Meet shows ${secretary_name}. It asks to join, and someone in the meeting lets it in.`;
        }
        if (account === undefined || account.name === "") {
            return `Meet shows this Google account's name, not ${secretary_name}.`;
        }
        return Secretary.shows_another_name(account, secretary_name)
            ? `Meet shows this account's name, ${account.name}, not ${secretary_name}.`
            : `Meet shows this account's name, ${account.name}.`;
    }

    /**
     * @param service - the service
     * @param mode - how the secretary joins it
     * @param secretary_name - the secretary's name
     * @returns what joining that way means, said as a tooltip
     */
    static join_mode_tip(service: SecretaryService, mode: JoinMode, secretary_name: string): string {
        const title = SecretaryServices.MAP_TITLES[service];
        return mode === "guest"
            ? `${secretary_name} joins in a browser profile never signed in to ${title}, under its own name. Meetings that let in only signed-in accounts refuse it, and you can join those with the account.`
            : `${secretary_name} joins with the ${title} account signed in below.`;
    }

    /**
     * @param service - the service
     * @param mode - how the secretary joins it
     * @param account - its account, as last read
     * @param secretary_name - the secretary's name
     * @returns whether to offer to change the account's name, because Meet shows it instead of the secretary's
     */
    static offers_name_change(service: SecretaryService, mode: JoinMode, account: SecretaryAccount | undefined, secretary_name: string): boolean {
        return service === "google"
            && mode === "account"
            && account !== undefined
            && account.state === "signedIn"
            && (account.name === "" || Secretary.shows_another_name(account, secretary_name));
    }

    /**
     * @param retention - how long meetings are kept
     * @param ended_at - when a meeting ended
     * @param now - the moment
     * @returns whether the meeting is past keeping
     */
    static is_expired(retention: MeetingRetention, ended_at: Date, now: Date): boolean {
        const days = Secretary.MAP_RETENTION_DAYS[retention];
        return days !== undefined && now.getTime() - ended_at.getTime() > days * Secretary.DAY_MS;
    }

    /**
     * @param raw - kept settings, or the native `settings.json`
     * @returns the settings, defaults for what is missing
     */
    static decode(raw: unknown): MeetingSettings {
        const settings = Secretary.initial();
        if (!Wire.is_record(raw)) {
            return settings;
        }
        settings.secretary_name = MeetingJson.text(raw["secretary_name"]);
        const map_modes = raw["join_modes"];
        if (Wire.is_record(map_modes)) {
            for (const service of SecretaryServices.LIST_SERVICES) {
                settings.map_join_modes[service] = Secretary.LIST_JOIN_MODES.find((candidate: JoinMode) => candidate === map_modes[service]) ?? "guest";
            }
        }
        const map_raw = raw["accounts"];
        if (Wire.is_record(map_raw)) {
            for (const service of SecretaryServices.LIST_SERVICES) {
                const account = Secretary.account(map_raw[service]);
                if (account !== undefined) {
                    settings.map_accounts[service] = account;
                }
            }
        }
        settings.transcription_model = MeetingJson.optional_text(raw["transcription_model"]);
        settings.retention = Secretary.LIST_RETENTIONS.find((candidate: MeetingRetention) => candidate === raw["retention"]) ?? "quarter";
        return settings;
    }

    /**
     * @param settings - the settings
     * @returns them as kept, in the native `settings.json` shape
     */
    static encode(settings: MeetingSettings): JsonObject {
        const map_accounts: JsonObject = {};
        for (const service of SecretaryServices.LIST_SERVICES) {
            const account = settings.map_accounts[service];
            if (account !== undefined) {
                map_accounts[service] = {
                    name: account.name,
                    email: account.email,
                    state: account.state,
                    checkedAt: MeetingJson.date(account.checked_at),
                };
            }
        }
        const map_settings: JsonObject = {
            secretary_name: settings.secretary_name,
            join_modes: { ...settings.map_join_modes },
            accounts: map_accounts,
            retention: settings.retention,
        };
        if (settings.transcription_model !== undefined) {
            map_settings["transcription_model"] = settings.transcription_model;
        }
        return map_settings;
    }

    private static account(raw: unknown): SecretaryAccount | undefined {
        if (!Wire.is_record(raw)) {
            return undefined;
        }
        const state = SecretaryServices.LIST_STATES.find((candidate: SecretarySignInState) => candidate === raw["state"]);
        return {
            name: MeetingJson.text(raw["name"]),
            email: MeetingJson.text(raw["email"]),
            state: state ?? "unknown",
            checked_at: MeetingJson.read_date(raw["checkedAt"]) ?? new Date(0),
        };
    }
}
