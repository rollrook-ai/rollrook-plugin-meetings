import type { JsonObject } from "@rollrook-ai/sdk";
import { JsonRead } from "./json-read.js";
import { LanguageChoice } from "./meeting-transcript.js";
import type { MeetingTranscript } from "./meeting-transcript.js";
import { ProcessingError } from "./processing-error.js";

/** A question the meeting took up: what was discussed and where it landed. */
export interface SummaryTopic {
    question: string;
    discussion: string;
    conclusion: string;
}

/** Something someone took on. */
export interface SummaryAction {
    owner: string;
    item: string;
    due: string | undefined;
}

/**
 * The minutes Raven writes from a meeting's transcript, kept as
 * `summary.json` in its folder, in the JSON shape RollRook's native meetings
 * wrote: `overview`, `questions`, `happened`, `conclusions`, `actions`,
 * `written_at`.
 */
export class MeetingSummary {
    static readonly FILE_NAME = "summary.json";
    /** The most transcript characters one prompt carries; a longer meeting is cut evenly from the middle. */
    static readonly PROMPT_TRANSCRIPT_LIMIT = 120_000;

    /**
     * @param overview - two or three sentences on what the meeting was and what came of it
     * @param list_topics - the questions it took up
     * @param list_events - what happened, in order
     * @param list_conclusions - the decisions and conclusions reached
     * @param list_actions - what someone took on
     * @param written_at - when the minutes were written, ISO 8601
     */
    constructor(
        public overview: string,
        public list_topics: SummaryTopic[],
        public list_events: string[],
        public list_conclusions: string[],
        public list_actions: SummaryAction[],
        public written_at: string,
    ) {}

    /** Whether there is more than the overview: questions, events, conclusions or actions. */
    get has_structure(): boolean {
        return this.list_topics.length > 0
            || this.list_events.length > 0
            || this.list_conclusions.length > 0
            || this.list_actions.length > 0;
    }

    /**
     * The prompt that asks for a meeting's minutes as JSON.
     *
     * @param title - the meeting's title
     * @param date - when it was held, as the user reads it
     * @param transcript - its transcript
     * @returns the prompt
     */
    static prompt(title: string, date: string, transcript: MeetingTranscript): string {
        const list_lines = transcript.plain_lines();
        const list_counts = list_lines.map((line) => MeetingSummary.character_count(line));
        let count = list_counts.reduce((total, line_count) => total + line_count, 0) + Math.max(0, list_lines.length - 1);
        while (count > MeetingSummary.PROMPT_TRANSCRIPT_LIMIT && list_lines.length > 2) {
            const middle = Math.trunc(list_lines.length / 2);
            count -= (list_counts[middle] ?? 0) + 1;
            list_lines.splice(middle, 1);
            list_counts.splice(middle, 1);
        }
        const text = list_lines.join("\n");
        const chinese_count = transcript.list_lines.filter((line) => line.language === LanguageChoice.CHINESE).length;
        const language = chinese_count * 2 >= transcript.list_lines.length ? "Simplified Chinese" : "English";
        return [
            `You write the minutes of a meeting from its transcript. The meeting is "${title}", held ${date}. Speakers are named as the meeting showed them; "Speaker N" is someone it could not name.`,
            "",
            "Answer with one JSON object and nothing else, no code fence:",
            "{\"overview\": \"two or three sentences: what the meeting was for and what came of it\",",
            " \"questions\": [{\"question\": \"a question or topic the meeting took up\", \"discussion\": \"what was said about it, by whom\", \"conclusion\": \"where it landed, or that it stayed open\"}],",
            " \"happened\": [\"what happened, in order, one short sentence each\"],",
            " \"conclusions\": [\"each decision or conclusion reached\"],",
            " \"actions\": [{\"owner\": \"who\", \"item\": \"what they will do\", \"due\": \"when, if said, else null\"}]}",
            "",
            `Write in ${language}. Keep every name, product and technical term as spoken. Use only what the transcript says; leave a list empty rather than guess. Be brief: a short meeting gets a short summary.`,
            "",
            "Transcript:",
            text,
        ].join("\n");
    }

    /**
     * Read the minutes from a model's answer: the JSON object in it, fenced
     * or not.
     *
     * @param answer - the answer's text
     * @param written_at - when it was written, ISO 8601
     * @returns the minutes, undefined when the answer holds no such object
     */
    static parse(answer: string, written_at: string): MeetingSummary | undefined {
        const start = answer.indexOf("{");
        const end = answer.lastIndexOf("}");
        if (start < 0 || end < 0 || start >= end) {
            return undefined;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(answer.slice(start, end + 1));
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                return undefined;
            }
            throw err;
        }
        const map_answer = JsonRead.record(parsed);
        if (map_answer === undefined) {
            return undefined;
        }
        const summary = MeetingSummary.from_record(map_answer, written_at);
        return summary.overview.length === 0 && summary.list_topics.length === 0 ? undefined : summary;
    }

    /**
     * The time now as the minutes keep it: ISO 8601 to the second, in UTC.
     *
     * @param date - the moment
     * @returns e.g. `2026-12-06T10:00:00Z`
     */
    static timestamp(date: Date): string {
        return date.toISOString().replace(/\.\d{3}Z$/, "Z");
    }

    /**
     * The minutes as `summary.json` holds them.
     *
     * @returns the JSON
     */
    to_json(): JsonObject {
        return {
            overview: this.overview,
            questions: this.list_topics.map((topic) => ({
                question: topic.question,
                discussion: topic.discussion,
                conclusion: topic.conclusion,
            })),
            happened: [...this.list_events],
            conclusions: [...this.list_conclusions],
            actions: this.list_actions.map((action) => {
                const map_action: JsonObject = {
                    owner: action.owner,
                    item: action.item,
                };
                if (action.due !== undefined) {
                    map_action["due"] = action.due;
                }
                return map_action;
            }),
            written_at: this.written_at,
        };
    }

    /**
     * Read the minutes from `summary.json`.
     *
     * @param value - the parsed file
     * @returns the minutes
     * @throws ProcessingError when it is not minutes
     */
    static from_json(value: unknown): MeetingSummary {
        const record = JsonRead.record(value);
        if (record === undefined || JsonRead.string(record["overview"]) === undefined) {
            throw new ProcessingError("summary.json is not a meeting's minutes");
        }
        return MeetingSummary.from_record(record, JsonRead.string(record["written_at"]) ?? "");
    }

    private static from_record(map_answer: JsonObject, written_at: string): MeetingSummary {
        const list_topics: SummaryTopic[] = [];
        for (const topic of JsonRead.array(map_answer["questions"]) ?? []) {
            const question = JsonRead.string(JsonRead.field(topic, "question"));
            if (question === undefined) {
                continue;
            }
            list_topics.push({
                question,
                discussion: JsonRead.string(JsonRead.field(topic, "discussion")) ?? "",
                conclusion: JsonRead.string(JsonRead.field(topic, "conclusion")) ?? "",
            });
        }
        const list_actions: SummaryAction[] = [];
        for (const action of JsonRead.array(map_answer["actions"]) ?? []) {
            const item = JsonRead.string(JsonRead.field(action, "item"));
            if (item === undefined) {
                continue;
            }
            list_actions.push({
                owner: JsonRead.string(JsonRead.field(action, "owner")) ?? "",
                item,
                due: JsonRead.string(JsonRead.field(action, "due")),
            });
        }
        return new MeetingSummary(
            JsonRead.string(map_answer["overview"]) ?? "",
            list_topics,
            MeetingSummary.strings(map_answer["happened"]),
            MeetingSummary.strings(map_answer["conclusions"]),
            list_actions,
            written_at,
        );
    }

    private static strings(value: unknown): string[] {
        const list_strings: string[] = [];
        for (const item of JsonRead.array(value) ?? []) {
            if (typeof item === "string") {
                list_strings.push(item);
            }
        }
        return list_strings;
    }

    private static character_count(text: string): number {
        let count = 0;
        for (const _character of text) {
            count += 1;
        }
        return count;
    }
}

