import type { JsonObject, JsonValue } from "@rollrook-ai/sdk";

/**
 * Reads values out of the recorder's JSON records, each read giving
 * undefined where the value is missing or of another kind, as the Swift
 * port's optional accessors did.
 */
export class JsonRead {
    /**
     * @param value - any JSON
     * @returns the value as an object, or undefined
     */
    static record(value: unknown): JsonObject | undefined {
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
            return value as JsonObject;
        }
        return undefined;
    }

    /**
     * @param value - any JSON
     * @returns the value as an array, or undefined
     */
    static array(value: unknown): JsonValue[] | undefined {
        return Array.isArray(value) ? (value as JsonValue[]) : undefined;
    }

    /**
     * @param value - any JSON
     * @returns the value as a finite number, or undefined
     */
    static number(value: unknown): number | undefined {
        return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    }

    /**
     * @param value - any JSON
     * @returns the value as a string, or undefined
     */
    static string(value: unknown): string | undefined {
        return typeof value === "string" ? value : undefined;
    }

    /**
     * @param value - any JSON
     * @returns the value as a boolean, or undefined
     */
    static boolean(value: unknown): boolean | undefined {
        return typeof value === "boolean" ? value : undefined;
    }

    /**
     * A field of a value that may be an object.
     *
     * @param value - any JSON
     * @param key - the field
     * @returns the field's value, or undefined
     */
    static field(value: unknown, key: string): JsonValue | undefined {
        return JsonRead.record(value)?.[key];
    }

    /**
     * Read JSON-lines text: one object per line; a line that does not parse
     * as an object is skipped.
     *
     * @param text - the file's text
     * @returns the records, in order
     */
    static lines(text: string): JsonObject[] {
        const list_records: JsonObject[] = [];
        for (const line of text.split("\n")) {
            if (line.length === 0) {
                continue;
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(line);
            } catch (err: unknown) {
                if (err instanceof SyntaxError) {
                    continue;
                }
                throw err;
            }
            const record = JsonRead.record(parsed);
            if (record !== undefined) {
                list_records.push(record);
            }
        }
        return list_records;
    }
}
