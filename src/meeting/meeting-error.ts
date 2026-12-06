/** A meeting the plugin could not join, read, keep or change, with why. */
export class MeetingError extends Error {
    /**
     * @param message - what went wrong, as the user or the assistant reads it
     * @param options - the cause, when there is one
     */
    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = "MeetingError";
    }
}
