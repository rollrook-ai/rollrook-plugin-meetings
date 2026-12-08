import { Dom } from "./dom.js";
import { MarkdownView } from "./markdown-view.js";

/**
 * The user's own notes on a meeting: one plain Markdown field, kept as the
 * user types, a moment after they pause, and at once when the field loses
 * the keyboard, the page hides or another meeting is shown. Away from the
 * keyboard the notes read as formatted text; a click edits them. Text read
 * from the data folder never replaces what the user is typing.
 */
export class NotesEditor {
    static readonly SAVE_DELAY_MS = 600;
    static readonly PLACEHOLDER = "Write notes in Markdown";

    readonly element = Dom.element("section", "detail-section notes-section");
    private readonly area = Dom.element("textarea", "notes-area");
    private readonly preview = Dom.element("div", "notes-preview");
    private meeting_id: string | undefined = undefined;
    private shown_text = "";
    private save_timer: ReturnType<typeof setTimeout> | undefined = undefined;
    private is_dirty = false;

    /**
     * @param save - keeps a meeting's notes
     */
    constructor(private readonly save: (meeting_id: string, text: string) => Promise<void>) {
        this.area.placeholder = NotesEditor.PLACEHOLDER;
        this.area.spellcheck = true;
        this.area.rows = 3;
        this.area.setAttribute("aria-label", "Notes");
        this.area.addEventListener("input", () => {
            this.is_dirty = true;
            Dom.fit(this.area);
            clearTimeout(this.save_timer);
            this.save_timer = setTimeout(() => this.flush(), NotesEditor.SAVE_DELAY_MS);
        });
        this.area.addEventListener("blur", () => {
            this.flush();
            this.render_preview();
        });
        this.preview.tabIndex = 0;
        this.preview.title = "Edit the notes";
        this.preview.addEventListener("click", (event: MouseEvent) => {
            if (!(event.target instanceof HTMLAnchorElement)) {
                this.begin_edit();
            }
        });
        this.preview.addEventListener("keydown", (event: KeyboardEvent) => {
            if (event.key === "Enter") {
                event.preventDefault();
                this.begin_edit();
            }
        });
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "hidden") {
                this.flush();
            }
        });
        window.addEventListener("pagehide", () => this.flush());
        const head = Dom.element("div", "notes-head");
        head.append(Dom.element("h2", "detail-section-title", "Notes"));
        this.element.append(head, this.preview, this.area);
    }

    /**
     * Show a meeting's notes, keeping what the user is typing.
     *
     * @param meeting_id - the meeting
     * @param text - its notes as kept, undefined while they are read
     */
    show(meeting_id: string, text: string | undefined): void {
        if (meeting_id !== this.meeting_id) {
            this.flush();
            this.meeting_id = meeting_id;
            this.is_dirty = false;
            this.shown_text = "";
            this.area.value = "";
        }
        this.area.disabled = text === undefined && !this.is_dirty;
        if (text !== undefined && !this.is_dirty && document.activeElement !== this.area && text !== this.shown_text) {
            this.shown_text = text;
            this.area.value = text;
        }
        if (document.activeElement !== this.area) {
            this.render_preview();
        }
        requestAnimationFrame(() => Dom.fit(this.area));
    }

    private begin_edit(): void {
        this.preview.hidden = true;
        this.area.hidden = false;
        Dom.fit(this.area);
        this.area.focus();
        this.area.setSelectionRange(this.area.value.length, this.area.value.length);
    }

    private render_preview(): void {
        const text = this.area.value;
        const is_preview = text.trim() !== "";
        this.preview.hidden = !is_preview;
        this.area.hidden = is_preview;
        if (is_preview) {
            this.preview.replaceChildren(MarkdownView.render(text));
        }
    }

    /** Keep what was typed now, rather than after the pause. */
    flush(): void {
        clearTimeout(this.save_timer);
        this.save_timer = undefined;
        const meeting_id = this.meeting_id;
        if (!this.is_dirty || meeting_id === undefined) {
            return;
        }
        this.is_dirty = false;
        const text = this.area.value;
        this.shown_text = text;
        this.save(meeting_id, text).catch((err: unknown) => console.error(err));
    }
}
