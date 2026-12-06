import { Wire } from "@rollrook-ai/sdk";
import type { JsonObject, JsonValue } from "@rollrook-ai/sdk";
import { MeetingError } from "./meeting-error.js";

/**
 * The meeting files' JSON, as RollRook's native meetings wrote them: keys
 * sorted, dates ISO 8601 in UTC to the second, so folders moved over from
 * the app read the same and the plugin's own read back in either.
 */
export class MeetingJson {
    /**
     * @param date - a moment
     * @returns it as ISO 8601 in UTC, whole seconds, as Swift's encoder writes it
     */
    static date(date: Date): string {
        return date.toISOString().replace(/\.\d{3}Z$/, "Z");
    }

    /**
     * @param text - an ISO 8601 moment
     * @returns the moment, or undefined when the text is none
     */
    static read_date(text: unknown): Date | undefined {
        if (typeof text !== "string" || text === "") {
            return undefined;
        }
        const date = new Date(text);
        return Number.isNaN(date.getTime()) ? undefined : date;
    }

    /**
     * @param value - a JSON value
     * @returns it as text, keys sorted, two-space indented, with a closing newline
     */
    static encode(value: JsonValue): string {
        return `${JSON.stringify(MeetingJson.sorted(value), null, 2)}\n`;
    }

    /**
     * @param text - a file's text
     * @param what - what the file is, for the error
     * @returns the object it holds
     * @throws MeetingError when it is not a JSON object
     */
    static object(text: string, what: string): JsonObject {
        let raw: unknown;
        try {
            raw = JSON.parse(text);
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                throw new MeetingError(`${what} is not JSON: ${err.message}`, { cause: err });
            }
            throw err;
        }
        if (!Wire.is_record(raw) || !Wire.is_json(raw)) {
            throw new MeetingError(`${what} is not a JSON object`);
        }
        return raw as JsonObject;
    }

    /**
     * @param raw - a field's value
     * @returns it when it is a string, else the fallback
     */
    static text(raw: unknown, fallback = ""): string {
        return typeof raw === "string" ? raw : fallback;
    }

    /**
     * @param raw - a field's value
     * @returns it when it is a non-empty string
     */
    static optional_text(raw: unknown): string | undefined {
        return typeof raw === "string" && raw !== "" ? raw : undefined;
    }

    private static sorted(value: JsonValue): JsonValue {
        if (Array.isArray(value)) {
            return value.map((item: JsonValue) => MeetingJson.sorted(item));
        }
        if (value !== null && typeof value === "object") {
            const map_sorted: JsonObject = {};
            for (const key of Object.keys(value).sort()) {
                const item = value[key];
                if (item !== undefined) {
                    map_sorted[key] = MeetingJson.sorted(item);
                }
            }
            return map_sorted;
        }
        return value;
    }
}
