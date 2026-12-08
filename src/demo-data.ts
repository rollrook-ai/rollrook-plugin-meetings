import { calendar, files, storage } from "@rollrook-ai/sdk";
import type { CalendarEvent, JsonObject } from "@rollrook-ai/sdk";
import type { MeetingSpeaker } from "./processing/meeting-attribution.js";
import { MeetingSummary } from "./processing/meeting-summary.js";
import { MeetingTranscript } from "./processing/meeting-transcript.js";
import type { TranscriptLine } from "./processing/meeting-transcript.js";
import { MeetingJson } from "./meeting/meeting-json.js";
import { MeetingLink } from "./meeting/meeting-link.js";
import type { MeetingPhase, MeetingRecord } from "./meeting/meeting-record.js";
import { MeetingRecords } from "./meeting/meeting-record.js";
import { MeetingRunner } from "./meeting/meeting-runner.js";
import { MeetingStore } from "./meeting/meeting-store.js";
import type { MeetingsWorker } from "./meeting/meetings-worker.js";
import { Secretary } from "./meeting/secretary.js";

/**
 * Made-up meetings for the dev server, the tests and the README's
 * screenshots: four past meetings, one with its transcript, minutes and
 * notes, one a guest was refused, and one added by hand with pasted
 * minutes, written into the mock host's data folder; calendar events with
 * meeting links nobody sent the secretary to (a daily Zoom review on an
 * Exchange calendar, a Google Meet sync on a Google calendar, a Teams
 * call); and, when asked, a live meeting with people speaking in turn, or
 * one the secretary is still getting into.
 */
export class DemoData {
    /** The `localStorage` key that asks for a live meeting in the demo: `1` in the call, else the phase it is in. */
    static readonly LIVE_KEY = "meetings-demo-live";
    static readonly SEEDED_KEY = "demo_seeded";
    static readonly DAY_MS = 86_400_000;
    static readonly MINUTE_MS = 60_000;
    static readonly SPEAK_EVERY_MS = 120;
    static readonly TURN_MS = 2600;
    static readonly LIST_PEOPLE = ["Mia Chen", "Leo Park", "Sam Wu"];
    static readonly MANUAL_ID = "manual-demo-budget";
    static readonly REVIEW_NOTES = [
        "Follow up with **Leo** on the protocol surface before Friday.",
        "",
        "- [x] Share the model folder layout",
        "- [ ] Ask Sam how the low-power notice should read",
    ].join("\n");
    static readonly PASTED_MINUTES = [
        "# Q1 budget call",
        "",
        "Attendees: Mia Chen, Noah Kim, Priya Shah",
        "",
        "## Decisions",
        "",
        "- Hosting moves to the shared cluster from **January 15**.",
        "- Travel stays at last quarter's level; offsites need sign-off.",
        "",
        "## Action items",
        "",
        "1. Noah drafts the hosting migration plan.",
        "2. Priya sends the revised forecast by `Dec 12`.",
        "",
        "> Revisit the hiring line once the forecast is in.",
    ].join("\n");
    static readonly MANUAL_NOTES = "Ask Priya whether the forecast includes the **support contract** renewal.";
    /** The daily review's id: Exchange gives every occurrence of a recurring event the same one. */
    static readonly REVIEW_EVENT_ID = "59BD3BC2-3713-4402-A5C5-626703F991CF:D9CD9601-5C12-4422-99A5-C94468EC1DCC";
    static readonly REVIEW_EVENT_LINK = "https://us06web.zoom.us/j/84512345678?pwd=bWFyc2tlcm5lbA";
    static readonly SYNC_EVENT_ID = "A7436E85-A897-4BFF-A6C9-89AD90782B29:4p7surv8o80ak5phi4j74jab2l@google.com";
    static readonly SYNC_EVENT_LINK = "https://meet.google.com/qzv-mpjk-tre";
    static readonly TEAMS_EVENT_ID = "C1F0A4D2-8E7B-4C55-9D0E-3B1A6F2E9C47:040000008200E00074C5B7101A82E008";
    static readonly TEAMS_EVENT_LINK = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_NzQ4ZGM2YTct%40thread.v2/0?context=%7b%7d";
    /** How many days back the daily review recurs, today among them. */
    static readonly REVIEW_DAYS = 3;

    /**
     * @param now - the demo's moment
     */
    static async seed(now: Date): Promise<void> {
        if (await storage.get(DemoData.SEEDED_KEY) === true) {
            return;
        }
        const settings = Secretary.initial();
        settings.secretary_name = "Ada";
        await MeetingStore.write_settings(settings);
        const list_meetings = DemoData.meetings(now);
        for (const record of list_meetings) {
            await MeetingStore.save(record);
        }
        const first = list_meetings[0];
        if (first !== undefined) {
            await files.write(MeetingStore.path(first.id, MeetingTranscript.FILE_NAME), MeetingJson.encode(DemoData.transcript(first).to_json()));
            await MeetingStore.write_summary(first.id, DemoData.summary(now));
            await MeetingStore.write_notes(first.id, DemoData.REVIEW_NOTES);
        }
        await MeetingStore.write_pasted_minutes(DemoData.MANUAL_ID, DemoData.PASTED_MINUTES);
        await MeetingStore.write_notes(DemoData.MANUAL_ID, DemoData.MANUAL_NOTES);
        await storage.set(DemoData.SEEDED_KEY, true);
    }

    /**
     * Calendar events with meeting links the secretary was not sent to, as
     * the Mac's calendars give them: "Mars Kernel Opt Review", a daily Zoom
     * review 8:30 to 9:30 on an Exchange calendar, today and the days
     * before; "Simulator Sync", a Google Meet 10:30 to 11:30 today on a
     * Google calendar; and a Teams call yesterday afternoon.
     *
     * @param now - the moment the events are placed around
     * @returns the events, by start
     */
    static calendar_events(now: Date): CalendarEvent[] {
        const at = (day_offset: number, hour: number, minute: number): string => {
            const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + day_offset, hour, minute);
            return date.toISOString();
        };
        const list_events: CalendarEvent[] = [];
        for (let day_offset = 1 - DemoData.REVIEW_DAYS; day_offset <= 0; day_offset += 1) {
            list_events.push({
                id: DemoData.REVIEW_EVENT_ID,
                title: "Mars Kernel Opt Review",
                start: at(day_offset, 8, 30),
                end: at(day_offset, 9, 30),
                is_all_day: false,
                calendar: "Calendar",
                calendar_color: "#1d6fd6",
                location: "Zoom",
                notes: `Join Zoom Meeting\n${DemoData.REVIEW_EVENT_LINK}\nMeeting ID: 845 1234 5678`,
                url: "",
                organizer: "Wei Zhang",
                list_attendees: [
                    { name: "Wei Zhang", address: "wei.zhang@example.com", status: "accepted" },
                    { name: "Lena Ortiz", address: "lena.ortiz@example.com", status: "accepted" },
                    { name: "", address: "kernel-team@example.com", status: "unknown" },
                ],
                is_recurring: true,
            });
        }
        list_events.push(
            {
                id: DemoData.TEAMS_EVENT_ID,
                title: "Vendor check-in",
                start: at(-1, 16, 0),
                end: at(-1, 16, 30),
                is_all_day: false,
                calendar: "Calendar",
                calendar_color: "#1d6fd6",
                location: "Microsoft Teams Meeting",
                notes: `Join the meeting now ${DemoData.TEAMS_EVENT_LINK}`,
                url: "",
                organizer: "Omar Haddad",
                list_attendees: [{ name: "Omar Haddad", address: "omar@example.net", status: "accepted" }],
                is_recurring: false,
            },
            {
                id: DemoData.SYNC_EVENT_ID,
                title: "Simulator Sync",
                start: at(0, 10, 30),
                end: at(0, 11, 30),
                is_all_day: false,
                calendar: "Work",
                calendar_color: "#0b8043",
                location: "",
                notes: `Join with Google Meet: ${DemoData.SYNC_EVENT_LINK}`,
                url: DemoData.SYNC_EVENT_LINK,
                organizer: "Ravi Menon",
                list_attendees: [
                    { name: "Ravi Menon", address: "ravi.menon@example.com", status: "accepted" },
                    { name: "Ana Silva", address: "ana.silva@example.com", status: "tentative" },
                ],
                is_recurring: false,
            },
        );
        return list_events.sort((first: CalendarEvent, second: CalendarEvent) => first.start.localeCompare(second.start));
    }

    /**
     * The mock host's calendar with the demo's events among its own.
     *
     * @param start - the span's start
     * @param end - the span's end
     * @returns the events that overlap the span, by start
     */
    static async read_events(start: Date, end: Date): Promise<CalendarEvent[]> {
        const list_demo = DemoData.calendar_events(new Date()).filter((event: CalendarEvent) =>
            new Date(event.end).getTime() > start.getTime() && new Date(event.start).getTime() < end.getTime());
        return [...await calendar.events(start, end), ...list_demo]
            .sort((first: CalendarEvent, second: CalendarEvent) => new Date(first.start).getTime() - new Date(second.start).getTime());
    }

    /**
     * Show a live meeting with someone speaking, when the screenshots ask for one.
     *
     * @param worker - the background view's model
     * @param now - the demo's moment
     */
    static live(worker: MeetingsWorker, now: Date): void {
        const asked = localStorage.getItem(DemoData.LIVE_KEY);
        const phase = asked === "1" ? "in_call" : MeetingRecords.LIST_PHASES.find((candidate: MeetingPhase) => candidate === asked);
        if (phase === undefined) {
            return;
        }
        const link = DemoData.link("https://meet.google.com/abc-defg-hij");
        const record = MeetingRecords.start({
            link,
            title: "Design review: plugin bridge",
            event_id: undefined,
            requester: "calendar",
            secretary_name: "Ada",
            started_at: new Date(now.getTime() - 31 * DemoData.MINUTE_MS - 40_000),
        });
        record.phase = phase;
        record.join_mode = "guest";
        if (phase !== "in_call") {
            record.started_at = new Date(now.getTime() - 2 * DemoData.MINUTE_MS);
            worker.show_live(record);
            return;
        }
        record.joined_at = new Date(now.getTime() - 31 * DemoData.MINUTE_MS);
        worker.show_live(record);
        worker.hear({
            type: "tiles",
            list_tiles: [
                { id: "s", name: "Ada", is_self: true },
                ...DemoData.LIST_PEOPLE.map((name: string, index: number) => ({ id: `t${index}`, name })),
            ],
        });
        let tick = 0;
        setInterval(() => {
            tick += 1;
            const speaker = DemoData.LIST_PEOPLE[1] ?? "";
            const level = 0.12 + 0.1 * Math.abs(Math.sin(tick / 3));
            worker.hear({ type: "pcm", track: "a1", offset: tick * 3200, bytes: 3200, level });
            worker.hear({ type: "speaking", list_speaking: [speaker] });
        }, DemoData.SPEAK_EVERY_MS);
    }

    private static link(text: string): MeetingLink {
        const link = MeetingLink.parse(text);
        if (link === undefined) {
            throw new Error(`${text} is not a meeting link`);
        }
        return link;
    }

    private static meetings(now: Date): MeetingRecord[] {
        const day = (days: number, minutes: number): Date => new Date(now.getTime() - days * DemoData.DAY_MS - minutes * DemoData.MINUTE_MS);
        const review = MeetingRecords.start({
            link: DemoData.link("https://meet.google.com/abc-defg-hij"),
            title: "Design review: plugin bridge",
            event_id: undefined,
            requester: "user",
            secretary_name: "Ada",
            started_at: day(1, 0),
        });
        review.phase = "ended";
        review.joined_at = new Date(review.started_at.getTime() + 20_000);
        review.ended_at = new Date(review.joined_at.getTime() + 31 * DemoData.MINUTE_MS);
        review.outcome = "the call ended";
        review.transcript_state = "done";
        review.summary_state = "done";
        review.list_participants = [...DemoData.LIST_PEOPLE];
        const sync = MeetingRecords.start({
            link: DemoData.link("https://us02web.zoom.us/j/81234567890?pwd=x"),
            title: "Weekly sync",
            event_id: undefined,
            requester: "calendar",
            secretary_name: "Ada",
            started_at: day(2, 0),
        });
        sync.phase = "ended";
        sync.joined_at = new Date(sync.started_at.getTime() + 30_000);
        sync.ended_at = new Date(sync.joined_at.getTime() + 38 * DemoData.MINUTE_MS);
        sync.outcome = "the call ended";
        sync.transcript_state = "waiting";
        sync.list_participants = ["Mia Chen", "Noah Kim"];
        const call = MeetingRecords.start({
            link: DemoData.link("https://meet.google.com/xyz-abcd-efg"),
            title: "Customer call",
            event_id: undefined,
            requester: "agent",
            secretary_name: "Ada",
            started_at: day(3, 0),
        });
        call.phase = "failed";
        call.join_mode = "guest";
        call.ended_at = new Date(call.started_at.getTime() + 20_000);
        call.refusal = "guests_refused";
        call.outcome = MeetingRunner.refusal_reason("guests_refused", "Ada");
        review.notes_updated_at = new Date(review.ended_at.getTime() + 10 * DemoData.MINUTE_MS);
        const budget = MeetingRecords.manual({
            id: DemoData.MANUAL_ID,
            index: undefined,
            title: "Q1 budget call",
            started_at: day(0, 150),
            ended_at: day(0, 105),
            list_attendees: ["Mia Chen", "Noah Kim", "Priya Shah"],
        });
        budget.minutes_pasted_at = day(0, 90);
        budget.notes_updated_at = day(0, 80);
        return [review, sync, call, budget];
    }

    private static transcript(record: MeetingRecord): MeetingTranscript {
        const origin = (record.joined_at ?? record.started_at).getTime();
        const list_said: [string, number, number, string, string][] = [
            ["Mia Chen", 4, 14, "Let's go over the bridge calls the meetings plugin needs before we cut the native code.", "en"],
            ["Leo Park", 20, 31, "The browser has to stay apart from the user's Chrome. I'd keep the protocol inside the app and give plugins a narrow surface.", "en"],
            ["Mia Chen", 43, 52, "Agreed. And models move to a shared folder so every plugin uses the same downloads.", "en"],
            ["Sam Wu", 58, 66, "我们需要在低电量模式下暂停推理，并给出清楚的提示。", "zh"],
            ["Leo Park", 84, 96, "Then the plugin waits on the policy event and retries; nothing is lost while it is paused.", "en"],
            ["Sam Wu", 101, 108, "Cookies stay by name only. The plugin never sees their values.", "en"],
        ];
        const map_keys = new Map<string, string>();
        const map_speakers: Record<string, MeetingSpeaker> = {};
        const list_lines: TranscriptLine[] = list_said.map(([name, start, end, text, language]) => {
            let key = map_keys.get(name);
            if (key === undefined) {
                key = `t${map_keys.size}`;
                map_keys.set(name, key);
                map_speakers[key] = { name, is_named: true, is_inferred: false, map_votes: { [name]: 1 } };
            }
            return {
                speaker: key,
                name,
                start,
                end,
                start_epoch_ms: origin + start * 1000,
                end_epoch_ms: origin + end * 1000,
                text,
                language,
                language_reason: undefined,
                track: key,
            };
        });
        const map_report: JsonObject = {};
        return new MeetingTranscript("tracks", undefined, origin, map_speakers, list_lines, map_report);
    }

    private static summary(now: Date): MeetingSummary {
        return new MeetingSummary(
            "The team agreed on the generic browser and model APIs the meetings plugin needs, and on moving local models into one shared folder.",
            [
                {
                    question: "How do plugins drive a browser?",
                    discussion: "Keep the protocol in the app; expose open, evaluate, bindings and cookies by name.",
                    conclusion: "A narrow browser API per plugin profile.",
                },
                {
                    question: "Where do speech models live?",
                    discussion: "Per plugin wastes disk; a shared registry by kind.",
                    conclusion: "One models folder with a Settings pane.",
                },
            ],
            ["Mia set out the calls the plugin needs.", "Leo argued for keeping the protocol inside the app.", "Sam raised pausing models in Low Power Mode."],
            ["Plugins get a browser of their own, driven only through RollRook.", "Models are shared across plugins."],
            [
                { owner: "Leo Park", item: "Write the browser section of the protocol", due: "Friday" },
                { owner: "Sam Wu", item: "Add the inference policy to Settings", due: undefined },
            ],
            MeetingSummary.timestamp(now),
        );
    }
}
