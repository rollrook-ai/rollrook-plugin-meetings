/**
 * Why a meeting could not be processed: a file that does not read as it
 * should, or a transcript or summary of the wrong shape.
 */
export class ProcessingError extends Error {
    /**
     * @param message - what went wrong
     * @param options - the cause, when there is one
     */
    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = "ProcessingError";
    }
}
