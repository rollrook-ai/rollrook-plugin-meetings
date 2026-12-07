import { describe, expect, test } from "vitest";
import type { CalendarEvent } from "@rollrook-ai/sdk";
import { MeetingJson } from "../src/meeting/meeting-json.js";
import { MeetingLink } from "../src/meeting/meeting-link.js";
import { MeetingRecords } from "../src/meeting/meeting-record.js";
import { MeetingRunner } from "../src/meeting/meeting-runner.js";
import { ScheduledJoins } from "../src/meeting/scheduled-join.js";
import type { SecretaryAccount } from "../src/meeting/secretary.js";
import { Secretary, SecretaryServices, SecretarySwitch } from "../src/meeting/secretary.js";

function link(text: string): MeetingLink {
    const parsed = MeetingLink.parse(text);
    if (parsed === undefined) {
        throw new Error(`${text} is not a link`);
    }
    return parsed;
}

function event(change: Partial<CalendarEvent>): CalendarEvent {
    return {
        id: "e1",
        title: "Launch review",
        start: "2026-12-06T15:00:00+08:00",
        end: "2026-12-06T16:00:00+08:00",
        is_all_day: false,
        calendar: "Work",
        calendar_color: "#336699",
        location: "",
        notes: "Join with Google Meet: https://meet.google.com/abc-defg-hij",
        url: "",
        organizer: "",
        list_attendees: [],
        is_recurring: false,
        ...change,
    } as CalendarEvent;
}

function account(name: string, email: string): SecretaryAccount {
    return { name, email, state: "signedIn", checked_at: new Date(0) };
}

describe("meeting links", () => {
    test("a Meet link is read with or without its scheme", () => {
        const meet = link("meet.google.com/abc-defg-hij?authuser=1");
        expect(meet.platform).toBe("meet");
        expect(meet.code).toBe("abc-defg-hij");
        expect(meet.key).toBe("meet-abc-defg-hij");
        expect(meet.join_url).toBe("https://meet.google.com/abc-defg-hij?authuser=1");
        expect(MeetingLink.parse("https://meet.google.com/landing")).toBeUndefined();
        expect(MeetingLink.parse("https://example.com/abc-defg-hij")).toBeUndefined();
    });

    test("a Zoom invite opens the web client keeping its passcode", () => {
        const zoom = link("https://us02web.zoom.us/j/81234567890?pwd=Secret.1&from=addon");
        expect(zoom.platform).toBe("zoom");
        expect(zoom.code).toBe("81234567890");
        expect(zoom.join_url).toBe("https://app.zoom.us/wc/join/81234567890?pwd=Secret.1");
        const web_client = link("https://app.zoom.us/wc/join/81234567890");
        expect(web_client.join_url).toBe(web_client.url);
        expect(web_client.key).toBe(zoom.key);
        expect(MeetingLink.parse("https://zoom.us/pricing")).toBeUndefined();
        expect(MeetingLink.parse("https://notzoom.us/j/81234567890")).toBeUndefined();
    });

    test("Zoom's web client gets the secretary's name in its address; Meet's link stays as it is", () => {
        const zoom = link("https://us02web.zoom.us/j/81234567890?pwd=Secret.1");
        expect(zoom.join_url_named("Ada Lovelace")).toBe("https://app.zoom.us/wc/join/81234567890?pwd=Secret.1&uname=Ada+Lovelace");
        expect(zoom.join_url_named(" ")).toBe(zoom.join_url);
        const meet = link("https://meet.google.com/abc-defg-hij");
        expect(meet.join_url_named("Ada")).toBe(meet.join_url);
        const desktop_only = link("https://zoom.us/my/81234567890");
        expect(desktop_only.join_url_named("Ada")).toBe(desktop_only.join_url);
    });

    test("joinable links are found in text, each meeting once", () => {
        const text = [
            "Join: https://meet.google.com/abc-defg-hij. Or dial in.",
            "Backup (https://us02web.zoom.us/j/81234567890?pwd=x), again https://meet.google.com/abc-defg-hij",
            "Agenda: https://example.com/doc",
        ].join("\n");
        expect(MeetingLink.joinable(text).map((found: MeetingLink) => found.key)).toEqual(["meet-abc-defg-hij", "zoom-81234567890"]);
    });

    test("a link round-trips through its JSON", () => {
        const zoom = link("https://us02web.zoom.us/j/81234567890?pwd=x");
        const decoded = MeetingLink.decode(JSON.parse(JSON.stringify(zoom.encode())));
        expect(decoded.key).toBe(zoom.key);
        expect(decoded.join_url).toBe(zoom.join_url);
    });
});

describe("meeting records", () => {
    test("a meeting is named by its key and local time and lists others once", () => {
        const meet = link("https://meet.google.com/abc-defg-hij");
        const start = new Date(1_796_500_000_000);
        expect(MeetingRecords.folder_name(meet, start)).toBe("meet-abc-defg-hij-20261206-034640");
        const record = MeetingRecords.start({
            link: meet,
            title: MeetingRecords.default_title(meet),
            event_id: undefined,
            requester: "user",
            secretary_name: "Ada",
            started_at: start,
        });
        expect(record.title).toBe("Google Meet abc-defg-hij");
        MeetingRecords.note_participant(record, "Grace");
        MeetingRecords.note_participant(record, " Grace ");
        MeetingRecords.note_participant(record, "ada");
        MeetingRecords.note_participant(record, "");
        expect(record.list_participants).toEqual(["Grace"]);
        expect(MeetingRecords.duration(record, start)).toBeUndefined();
        record.joined_at = new Date(start.getTime() + 10_000);
        record.ended_at = new Date(start.getTime() + 100_000);
        expect(MeetingRecords.duration(record, new Date(8.64e15))).toBe(90);
        expect(MeetingRecords.is_live("waiting")).toBe(true);
        expect(MeetingRecords.is_live("ended")).toBe(false);
    });

    test("a meeting keeps whether it joined as a guest; older ones say nothing", () => {
        const meet = link("https://meet.google.com/abc-defg-hij");
        const record = MeetingRecords.start({
            link: meet,
            title: "Standup",
            event_id: undefined,
            requester: "user",
            secretary_name: "Ada",
            join_mode: "guest",
            started_at: new Date(1_796_500_000_000),
        });
        record.refusal = "guests_refused";
        const decoded = MeetingRecords.decode(JSON.parse(JSON.stringify(MeetingRecords.encode(record))));
        expect(decoded.join_mode).toBe("guest");
        expect(decoded.refusal).toBe("guests_refused");
        expect(MeetingRecords.decode({ ...MeetingRecords.encode(record), join_mode: undefined }).join_mode).toBeUndefined();
    });

    test("a native meeting.json decodes and writes back the same", () => {
        const text = MeetingJson.encode({
            event_id: "E1",
            id: "meet-abc-defg-hij-20261130-085300",
            joined_at: "2026-11-30T00:53:20Z",
            link: { code: "abc-defg-hij", platform: "meet", url: "https://meet.google.com/abc-defg-hij" },
            outcome: "the call ended",
            participants: ["Mia Chen", "Leo Park"],
            phase: "ended",
            requester: "calendar",
            secretary_name: "Ada",
            started_at: "2026-11-30T00:53:00Z",
            ended_at: "2026-11-30T01:24:20Z",
            summary_state: "done",
            title: "Design review",
            transcript_state: "done",
        });
        const record = MeetingRecords.decode(JSON.parse(text));
        expect(record.phase).toBe("ended");
        expect(record.requester).toBe("calendar");
        expect(record.list_participants).toEqual(["Mia Chen", "Leo Park"]);
        expect(record.started_at.toISOString()).toBe("2026-11-30T00:53:00.000Z");
        expect(MeetingRecords.duration(record, new Date())).toBe(31 * 60);
        expect(MeetingJson.encode(MeetingRecords.encode(record))).toBe(text);
    });
});

describe("scheduled joins", () => {
    test("an event with a meeting link becomes an invitation, joined in its window", () => {
        const now = new Date("2026-12-06T12:00:00+08:00");
        const join = ScheduledJoins.of_event(event({}), now);
        expect(join?.link.key).toBe("meet-abc-defg-hij");
        expect(join?.title).toBe("Launch review");
        if (join === undefined) {
            return;
        }
        expect(ScheduledJoins.is_due(join, new Date("2026-12-06T14:59:00+08:00"))).toBe(false);
        expect(ScheduledJoins.is_due(join, new Date("2026-12-06T15:00:00+08:00"))).toBe(true);
        expect(ScheduledJoins.is_due(join, new Date("2026-12-06T15:29:00+08:00"))).toBe(true);
        expect(ScheduledJoins.is_past(join, new Date("2026-12-06T16:00:01+08:00"))).toBe(true);
        const decoded = ScheduledJoins.decode_list(JSON.parse(JSON.stringify([ScheduledJoins.encode(join)])));
        expect(decoded.map((known) => known.event_id)).toEqual(["e1"]);
    });

    test("events without a link, all day or over are not offered", () => {
        const now = new Date("2026-12-06T12:00:00+08:00");
        expect(ScheduledJoins.of_event(event({ notes: "No link here" }), now)).toBeUndefined();
        expect(ScheduledJoins.of_event(event({ is_all_day: true }), now)).toBeUndefined();
        const pending = ScheduledJoins.pending([
            ...[event({ id: "late", start: "2026-12-06T18:00:00+08:00", end: "2026-12-06T19:00:00+08:00" }), event({ id: "early" })]
                .map((item: CalendarEvent) => ScheduledJoins.of_event(item, now))
                .filter((join) => join !== undefined),
        ], now);
        expect(pending.map((join) => join.event_id)).toEqual(["early", "late"]);
    });
});

describe("the secretary", () => {
    test("it is named and falls back when unnamed", () => {
        const settings = Secretary.initial();
        expect(Secretary.display_name(settings)).toBe(Secretary.FALLBACK_NAME);
        expect(Secretary.is_named(settings)).toBe(false);
        settings.secretary_name = " Ada  Lovelace ";
        expect(Secretary.display_name(settings)).toBe("Ada  Lovelace");
        expect(Secretary.initials(settings)).toBe("AL");
        expect(Secretary.is_named(settings)).toBe(true);
    });

    test("it joins both services as a guest unless set to join with the account", () => {
        const settings = Secretary.initial();
        expect(settings.map_join_modes).toEqual({ google: "guest", zoom: "guest" });
        expect(Secretary.join_mode(settings, "meet")).toBe("guest");
        settings.map_join_modes.zoom = "account";
        expect(Secretary.join_mode(settings, "zoom")).toBe("account");
        expect(Secretary.join_mode(settings, "meet")).toBe("guest");
        expect(Secretary.MAP_PROFILES).toEqual({ guest: "guest", account: "default" });
        expect(Secretary.decode({ join_modes: { google: "account", zoom: "nonsense" } }).map_join_modes).toEqual({ google: "account", zoom: "guest" });
    });

    test("a guest shows the secretary's name; with an account Meet shows the account's and Zoom the secretary's", () => {
        const settings = Secretary.initial();
        settings.secretary_name = "Ada";
        expect(Secretary.shown_name(settings, "meet", "account")).toBe("Ada");
        settings.map_accounts.google = account("Ada Bot", "ada@example.com");
        expect(Secretary.shown_name(settings, "meet", "account")).toBe("Ada Bot");
        expect(Secretary.shown_name(settings, "meet", "guest")).toBe("Ada");
        expect(Secretary.shown_name(settings, "zoom", "account")).toBe("Ada");
        expect(Secretary.shows_another_name(settings.map_accounts.google, "Ada")).toBe(true);
        expect(Secretary.shows_another_name(settings.map_accounts.google, "ada  bot")).toBe(false);
    });

    test("the settings say plainly what name each service shows", () => {
        const signed_out: SecretaryAccount = { name: "", email: "", state: "signedOut", checked_at: new Date(0) };
        const bot = account("Ada Bot", "ada@example.com");
        expect(Secretary.name_line("google", "guest", bot, "Ada")).toBe("Meet shows Ada. It asks to join, and someone in the meeting lets it in.");
        expect(Secretary.name_line("zoom", "guest", undefined, "Ada")).toBe("Zoom shows Ada, typed on its join page.");
        expect(Secretary.name_line("google", "account", bot, "Ada")).toBe("Meet shows this account's name, Ada Bot, not Ada.");
        expect(Secretary.name_line("google", "account", account("Ada", ""), "Ada")).toBe("Meet shows this account's name, Ada.");
        expect(Secretary.name_line("google", "account", account("", ""), "Ada")).toBe("Meet shows this Google account's name, not Ada.");
        expect(Secretary.name_line("google", "account", signed_out, "Ada")).toBe("No Google account is signed in yet, so Meet shows Ada as a guest.");
        expect(Secretary.name_line("zoom", "account", undefined, "Ada")).toBe("No Zoom account is signed in yet, so Zoom shows Ada as a guest.");
        expect(Secretary.name_line("zoom", "account", account("", ""), "Ada")).toBe("Zoom shows Ada where its join page asks for a name, else this account's name.");
        expect(Secretary.offers_name_change("google", "account", bot, "Ada")).toBe(true);
        expect(Secretary.offers_name_change("google", "guest", bot, "Ada")).toBe(false);
        expect(Secretary.offers_name_change("google", "account", account("Ada", ""), "Ada")).toBe(false);
        expect(Secretary.offers_name_change("zoom", "account", bot, "Ada")).toBe(false);
        expect(Secretary.join_mode_tip("google", "guest", "Ada")).toContain("never signed in to Google");
    });

    test("the join page's name field is typed over unless it holds the secretary's name", () => {
        expect(MeetingRunner.needs_name("", "Ada")).toBe(true);
        expect(MeetingRunner.needs_name("Ada Lovelace", "Ada")).toBe(true);
        expect(MeetingRunner.needs_name(" Ada ", "Ada")).toBe(false);
    });

    test("settings round-trip with their accounts, in the native shape", () => {
        const settings = Secretary.initial();
        settings.secretary_name = "Ada";
        settings.retention = "year";
        settings.transcription_model = "whisper-base";
        settings.map_join_modes.google = "account";
        settings.map_accounts.google = { ...account("Ada Bot", "ada@example.com"), checked_at: new Date("2026-12-01T00:00:00Z") };
        const json = Secretary.encode(settings);
        expect(json).toMatchObject({ secretary_name: "Ada", retention: "year", join_modes: { google: "account", zoom: "guest" }, accounts: { google: { checkedAt: "2026-12-01T00:00:00Z" } } });
        expect(Secretary.decode(JSON.parse(JSON.stringify(json)))).toEqual(settings);
        expect(Secretary.decode({})).toEqual(Secretary.initial());
        expect(Secretary.decode("not settings")).toEqual(Secretary.initial());
    });

    test("retention expires only past its span", () => {
        const now = new Date("2026-12-06T00:00:00Z");
        const day = 86_400_000;
        expect(Secretary.is_expired("month", new Date(now.getTime() - 40 * day), now)).toBe(true);
        expect(Secretary.is_expired("month", new Date(now.getTime() - 20 * day), now)).toBe(false);
        expect(Secretary.is_expired("forever", new Date(0), now)).toBe(false);
    });
});

describe("the secretary's accounts", () => {
    test("Google is signed in with a session cookie on its domain", () => {
        expect(SecretaryServices.state("google", [{ domain: ".google.com", name: "SID" }])).toBe("signedIn");
        expect(SecretaryServices.state("google", [{ domain: ".google.com", name: "NID" }])).toBe("signedOut");
        expect(SecretaryServices.state("google", [{ domain: ".notgoogle.com", name: "SID" }])).toBe("signedOut");
    });

    test("Zoom without its session must sign in again", () => {
        const kept = { domain: ".zoom.us", name: "zm_aid" };
        const session = { domain: ".zoom.us", name: "_zm_ssid" };
        expect(SecretaryServices.state("zoom", [kept, session])).toBe("signedIn");
        expect(SecretaryServices.state("zoom", [kept])).toBe("expired");
        expect(SecretaryServices.state("zoom", [])).toBe("signedOut");
    });

    test("signing out deletes only the service's own cookies", () => {
        const list_cookies = [
            { domain: ".google.com", name: "SID" },
            { domain: "accounts.google.com", name: "__Host-GAPS" },
            { domain: ".youtube.com", name: "LOGIN_INFO" },
            { domain: ".google.com.hk", name: "NID" },
            { domain: ".google.co.uk", name: "SID" },
            { domain: ".zoom.us", name: "_zm_ssid" },
            { domain: "app.zoom.us", name: "zm_aid" },
            { domain: ".zoom.com", name: "zm_haid" },
            { domain: ".notgoogle.com", name: "SID" },
            { domain: "google.example.com", name: "SID" },
            { domain: ".github.com", name: "user_session" },
        ];
        const list_google = SecretaryServices.cookies_to_sign_out("google", list_cookies);
        expect(list_google.map((cookie) => cookie.domain)).toEqual([".google.com", "accounts.google.com", ".youtube.com", ".google.com.hk", ".google.co.uk"]);
        expect(SecretaryServices.cookies_to_sign_out("zoom", list_cookies).map((cookie) => cookie.domain)).toEqual([".zoom.us", "app.zoom.us", ".zoom.com"]);
        const list_after = list_cookies.filter((cookie) => !list_google.includes(cookie));
        expect(SecretaryServices.state("google", list_after)).toBe("signedOut");
        expect(SecretaryServices.state("zoom", list_after)).toBe("signedIn");
    });

    test("a switch never takes the old account for the new one", () => {
        const old = account("Ada", "Ada@Example.com");
        const same = { email: " ada@example.com" };
        const other = { email: "bo@example.com" };
        const unnamed = { email: "" };
        const rule = new SecretarySwitch(old);
        expect(rule.needs_identity).toBe(true);
        expect(rule.accepts(same)).toBe(false);
        expect(rule.accepts(unnamed)).toBe(false);
        expect(rule.accepts(other)).toBe(true);
        rule.observe("signedIn");
        expect(rule.accepts(same)).toBe(false);
        rule.observe("signedOut");
        expect(rule.needs_identity).toBe(false);
        expect(rule.accepts(same)).toBe(true);
        expect(rule.accepts(unnamed)).toBe(true);
        const zoom_rule = new SecretarySwitch(account("", ""));
        expect(zoom_rule.accepts(unnamed)).toBe(false);
        expect(zoom_rule.accepts(other)).toBe(false);
        const first = new SecretarySwitch(undefined);
        expect(first.needs_identity).toBe(false);
        expect(first.accepts(same)).toBe(true);
    });

    test("Google's account list names its first account", () => {
        const text = `["gaia.l.a.r",[["gaia.l.a",1,"Ada Bot","ada@example.com","https://lh3/photo",1,1,0,null,1,"123",null,null,null,null,1]]]`;
        expect(SecretaryServices.google_first_account(text)).toEqual({ name: "Ada Bot", email: "ada@example.com" });
        expect(SecretaryServices.google_first_account(`["gaia.l.a.r",[]]`)).toBeUndefined();
        expect(SecretaryServices.google_first_account("<html>")).toBeUndefined();
    });
});
