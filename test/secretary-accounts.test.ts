import { RollRookError } from "@rollrook-ai/sdk";
import type { BrowserCookie, BrowserStatus, JsonValue } from "@rollrook-ai/sdk";
import { describe, expect, test } from "vitest";
import { MeetingError } from "../src/meeting/meeting-error.js";
import { SecretaryAccounts } from "../src/meeting/secretary-accounts.js";
import type { MeetingClock } from "../src/meeting/meeting-page.js";
import type { SecretaryAccountsHost, SecretaryBrowser } from "../src/meeting/secretary-accounts.js";
import type { MeetingSettings } from "../src/meeting/secretary.js";
import { Secretary, SecretaryServices } from "../src/meeting/secretary.js";

const PROFILE = "default";

/** A page the fake browser holds: its address and whether it was opened in front. */
interface FakePage {
    url: string;
    is_front: boolean;
}

/**
 * The secretary's browser as the bridge answers it: cookies across every
 * domain, filtered by `list_domains` as RollRook does, pages by id, and a
 * hook run on each cookie read so a test can sign the user in partway.
 */
class FakeBrowser implements SecretaryBrowser {
    list_cookies: BrowserCookie[] = [];
    readonly map_pages = new Map<string, FakePage>();
    readonly list_closed: string[] = [];
    readonly list_focused: string[] = [];
    list_google_accounts: { name: string; email: string }[] = [];
    is_running = false;
    is_deleting = true;
    reads = 0;
    on_read: (reads: number) => void = () => undefined;
    private next_page = 0;

    async status(): Promise<BrowserStatus> {
        return { is_installed: true, is_running: this.is_running, is_hidden: false };
    }

    async open(url: string, options: { profile?: string; is_background?: boolean } = {}): Promise<string> {
        this.next_page += 1;
        const page_id = `page-${this.next_page}`;
        this.map_pages.set(page_id, { url, is_front: options.is_background !== true });
        return page_id;
    }

    async navigate(page_id: string, url: string): Promise<void> {
        this.page(page_id).url = url;
    }

    async focus(page_id: string): Promise<void> {
        this.page(page_id).is_front = true;
        this.list_focused.push(page_id);
    }

    async bring_forward(): Promise<void> {
        this.list_focused.push("browser");
    }

    async close(page_id: string): Promise<void> {
        this.page(page_id);
        this.map_pages.delete(page_id);
        this.list_closed.push(page_id);
    }

    async evaluate(page_id: string): Promise<JsonValue> {
        if (this.page(page_id).url !== SecretaryServices.GOOGLE_ACCOUNTS_URL) {
            return "";
        }
        return JSON.stringify(["gaia.l.a.r", this.list_google_accounts.map((account) => ["gaia.l.a", 1, account.name, account.email])]);
    }

    async cookies(options: { profile?: string; list_domains?: string[] } = {}): Promise<BrowserCookie[]> {
        this.reads += 1;
        this.on_read(this.reads);
        const list_domains = options.list_domains;
        if (list_domains === undefined) {
            return [...this.list_cookies];
        }
        return this.list_cookies.filter((cookie: BrowserCookie) => list_domains.some((domain: string) => SecretaryServices.is_for(cookie, domain)));
    }

    async delete_cookies(list_cookies: readonly { name: string; domain: string }[]): Promise<void> {
        if (!this.is_deleting) {
            return;
        }
        this.list_cookies = this.list_cookies.filter((cookie: BrowserCookie) =>
            !list_cookies.some((doomed) => doomed.name === cookie.name && doomed.domain === cookie.domain));
    }

    /** The open pages' addresses. */
    get list_urls(): string[] {
        return [...this.map_pages.values()].map((page: FakePage) => page.url);
    }

    sign_in(list_names: string[], domain: string): void {
        for (const name of list_names) {
            this.list_cookies.push({ name, domain, is_session: false });
        }
    }

    private page(page_id: string): FakePage {
        const page = this.map_pages.get(page_id);
        if (page === undefined) {
            throw new RollRookError("invalid", `no open page ${page_id}`, "browser.page");
        }
        return page;
    }
}

/** Time that moves only when the accounts pause. */
class FakeClock implements MeetingClock {
    time = Date.UTC(2026, 11, 6, 10, 0, 0);

    now(): number {
        return this.time;
    }

    async pause(milliseconds: number): Promise<void> {
        this.time += milliseconds;
        await Promise.resolve();
    }
}

class FakeHost implements SecretaryAccountsHost {
    current: MeetingSettings = Secretary.initial();
    in_meeting = false;
    launches = 0;
    hides = 0;
    writes = 0;
    launch_failure: RollRookError | undefined = undefined;

    settings(): MeetingSettings {
        return this.current;
    }

    is_in_meeting(): boolean {
        return this.in_meeting;
    }

    async launch_browser(): Promise<void> {
        if (this.launch_failure !== undefined) {
            throw this.launch_failure;
        }
        this.launches += 1;
    }

    async hide_browser(): Promise<void> {
        this.hides += 1;
    }

    async write_settings(): Promise<void> {
        this.writes += 1;
    }

    save_settings_soon(): void {
        this.writes += 1;
    }

    changed(): void {
        return;
    }
}

function setup(): { browser: FakeBrowser; host: FakeHost; accounts: SecretaryAccounts } {
    const browser = new FakeBrowser();
    const host = new FakeHost();
    const accounts = new SecretaryAccounts({ host, browser, profile: PROFILE, clock: new FakeClock() });
    return { browser, host, accounts };
}

/** Let the sign-in run until it waits on the cookies. */
async function settle(): Promise<void> {
    for (let turn = 0; turn < 20; turn += 1) {
        await Promise.resolve();
    }
}

describe("signing the secretary in", () => {
    test("opens the sign-in page in front, sees the cookies on other domains and names the account", async () => {
        const { browser, host, accounts } = setup();
        browser.list_google_accounts = [{ name: "Ada Secretary", email: "ada@example.com" }];
        browser.sign_in(["NID"], ".google.com");
        browser.on_read = (reads: number) => {
            if (reads === 3) {
                browser.sign_in(["__Host-GAPS"], "accounts.google.com");
                browser.sign_in(["__Secure-1PSID", "SID"], ".google.com");
            }
        };
        accounts.begin_sign_in("google", false);
        await settle();
        expect(host.launches).toBe(1);
        expect([...browser.map_pages.values()]).toEqual([{ url: SecretaryServices.MAP_SIGN_IN_URLS.google, is_front: true }]);
        expect(accounts.sign_in?.stage).toBe("waiting");
        expect(host.hides).toBe(0);
        await accounts.running;
        expect(host.current.map_accounts.google).toMatchObject({ name: "Ada Secretary", email: "ada@example.com", state: "signedIn" });
        expect(host.hides).toBe(1);
        expect(browser.list_urls).toEqual([]);
        expect(accounts.sign_in).toBeUndefined();
    });

    test("signs in to Zoom from its session cookie, with no name to read", async () => {
        const { browser, host, accounts } = setup();
        browser.sign_in(["SID"], ".google.com");
        browser.on_read = (reads: number) => {
            if (reads === 2) {
                browser.sign_in(["_zm_ssid", "zm_aid"], ".zoom.us");
            }
        };
        accounts.begin_sign_in("zoom", false);
        await accounts.running;
        expect(host.current.map_accounts.zoom).toMatchObject({ name: "", email: "", state: "signedIn" });
        expect(browser.list_urls).toEqual([]);
    });

    test("keeps watching after the page is closed, and Show Window opens it again in front", async () => {
        const { browser, accounts } = setup();
        accounts.begin_sign_in("zoom", false);
        await settle();
        const [first_id] = [...browser.map_pages.keys()];
        if (first_id === undefined) {
            throw new Error("no sign-in page");
        }
        await browser.close(first_id);
        await accounts.show_sign_in();
        expect([...browser.map_pages.values()]).toEqual([{ url: SecretaryServices.MAP_SIGN_IN_URLS.zoom, is_front: true }]);
        await accounts.show_sign_in();
        expect(browser.list_focused).toHaveLength(1);
        browser.sign_in(["_zm_ssid"], ".zoom.us");
        await accounts.running;
        expect(browser.list_urls).toEqual([]);
        expect(accounts.sign_in).toBeUndefined();
    });

    test("does not take the old account as the new one when switching", async () => {
        const { browser, host, accounts } = setup();
        host.current.map_accounts.google = { name: "Old", email: "old@example.com", state: "signedIn", checked_at: new Date(0) };
        browser.sign_in(["SID"], ".google.com");
        browser.is_deleting = false;
        browser.list_google_accounts = [{ name: "Old", email: "Old@Example.com" }];
        let has_switched = false;
        browser.on_read = () => {
            if (accounts.sign_in?.is_previous_still_signed_in === true && !has_switched) {
                has_switched = true;
                browser.list_google_accounts = [{ name: "New", email: "new@example.com" }];
            }
        };
        accounts.begin_sign_in("google", true);
        await settle();
        expect(accounts.sign_in?.previous).toEqual({ name: "Old", email: "old@example.com" });
        await accounts.running;
        expect(has_switched).toBe(true);
        expect(host.current.map_accounts.google).toMatchObject({ name: "New", email: "new@example.com", state: "signedIn" });
        expect(browser.list_focused).toContain("page-1");
    });

    test("stops watching and closes the page when dismissed", async () => {
        const { browser, host, accounts } = setup();
        accounts.begin_sign_in("google", false);
        await settle();
        accounts.dismiss_sign_in();
        browser.sign_in(["SID"], ".google.com");
        await accounts.running;
        expect(host.current.map_accounts.google).toBeUndefined();
        expect(host.hides).toBe(1);
        expect(browser.list_urls).toEqual([]);
    });

    test("tells why when the browser does not start", async () => {
        const { host, accounts } = setup();
        host.launch_failure = new RollRookError("failed", "the browser did not start", "browser.launch");
        accounts.begin_sign_in("google", false);
        await accounts.running;
        expect(accounts.sign_in).toMatchObject({ stage: "failed", message: "the browser did not start" });
    });

    test("gives up after the time limit and closes the page", async () => {
        const { browser, accounts } = setup();
        accounts.begin_sign_in("zoom", false);
        await accounts.running;
        expect(accounts.sign_in?.stage).toBe("failed");
        expect(browser.list_urls).toEqual([]);
    });

    test("refuses while the secretary is in a meeting", () => {
        const { host, accounts } = setup();
        host.in_meeting = true;
        expect(() => accounts.begin_sign_in("google", false)).toThrow(MeetingError);
    });
});

describe("checking the secretary's accounts", () => {
    test("shows accounts already signed in, without starting the browser", async () => {
        const { browser, host, accounts } = setup();
        browser.sign_in(["SID"], ".google.com");
        browser.sign_in(["_zm_ssid"], ".zoom.us");
        await accounts.refresh();
        expect(host.current.map_accounts.google?.state).toBe("signedIn");
        expect(host.current.map_accounts.zoom?.state).toBe("signedIn");
        expect(host.launches).toBe(0);
        expect(browser.map_pages.size).toBe(0);
    });

    test("names a signed-in Google account it has no email for while the browser runs", async () => {
        const { browser, host, accounts } = setup();
        browser.is_running = true;
        browser.sign_in(["__Secure-3PSID"], ".google.com");
        browser.list_google_accounts = [{ name: "Ada Secretary", email: "ada@example.com" }];
        await accounts.refresh();
        expect(host.current.map_accounts.google).toMatchObject({ name: "Ada Secretary", email: "ada@example.com", state: "signedIn" });
        expect(browser.list_urls).toEqual([]);
    });

    test("forgets the account once the browser is signed out", async () => {
        const { host, accounts } = setup();
        host.current.map_accounts.google = { name: "Ada", email: "ada@example.com", state: "signedIn", checked_at: new Date(0) };
        await accounts.refresh();
        expect(host.current.map_accounts.google).toMatchObject({ name: "", email: "", state: "signedOut" });
    });
});
