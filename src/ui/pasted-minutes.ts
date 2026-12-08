import { Dom } from "./dom.js";
import { Icons } from "./icons.js";
import { MarkdownView } from "./markdown-view.js";
import { Menu } from "./menu.js";

/**
 * Minutes the user pasted from another tool, Markdown or plain text: shown
 * as text with where they came from, edited in place, replaced or taken
 * away. A meeting without them offers to paste some; one with the
 * assistant's minutes offers it from the meeting's menu instead.
 */
export class PastedMinutes {
    static readonly SOURCE_LABEL = "Pasted";
    static readonly PLACEHOLDER = "Paste the minutes here, in Markdown or plain text";

    readonly element = Dom.element("section", "detail-section pasted-minutes");
    private readonly area = Dom.element("textarea", "minutes-area");
    private meeting_id: string | undefined = undefined;
    private is_editing = false;
    private kept_text: string | undefined = undefined;
    private is_offered = false;

    /**
     * @param save - keeps a meeting's pasted minutes; empty text takes them away
     */
    constructor(private readonly save: (meeting_id: string, text: string) => Promise<void>) {
        this.area.placeholder = PastedMinutes.PLACEHOLDER;
        this.area.setAttribute("aria-label", "Minutes");
        this.area.rows = 8;
        this.area.addEventListener("input", () => Dom.fit(this.area));
        this.area.addEventListener("keydown", (event: KeyboardEvent) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                this.commit();
            } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                this.cancel();
            }
        });
    }

    /** Whether the user is editing the minutes now. */
    get editing(): boolean {
        return this.is_editing;
    }

    /**
     * Show a meeting's pasted minutes.
     *
     * @param meeting_id - the meeting
     * @param text - its pasted minutes, undefined when it has none
     * @param is_offered - whether to offer pasting when there are none
     */
    show(meeting_id: string, text: string | undefined, is_offered: boolean): void {
        if (meeting_id !== this.meeting_id) {
            this.meeting_id = meeting_id;
            this.is_editing = false;
        }
        this.kept_text = text;
        this.is_offered = is_offered;
        if (!this.is_editing) {
            this.render();
        }
    }

    /** Start editing: the minutes kept, or an empty field to paste into. */
    begin_edit(): void {
        this.is_editing = true;
        this.area.value = this.kept_text ?? "";
        this.render();
        requestAnimationFrame(() => {
            Dom.fit(this.area);
            this.area.focus();
        });
    }

    private commit(): void {
        const meeting_id = this.meeting_id;
        if (meeting_id === undefined) {
            return;
        }
        const text = this.area.value;
        this.kept_text = text.trim() === "" ? undefined : text;
        this.is_editing = false;
        this.render();
        this.save(meeting_id, text).catch((err: unknown) => console.error(err));
    }

    private cancel(): void {
        this.is_editing = false;
        this.render();
    }

    private remove(): void {
        const meeting_id = this.meeting_id;
        if (meeting_id === undefined) {
            return;
        }
        this.kept_text = undefined;
        this.render();
        this.save(meeting_id, "").catch((err: unknown) => console.error(err));
    }

    private render(): void {
        const head = Dom.element("div", "section-head");
        head.append(Dom.element("h2", "detail-section-title", "Minutes"));
        if (this.is_editing) {
            const cancel = Dom.element("button", "quiet-button", "Cancel");
            cancel.type = "button";
            cancel.addEventListener("click", () => this.cancel());
            const save = Dom.element("button", "rr-primary", "Save");
            save.type = "button";
            save.title = "Save the minutes (⌘↩)";
            save.addEventListener("click", () => this.commit());
            const actions = Dom.element("div", "minutes-edit-actions");
            actions.append(Dom.element("span", "rr-grow"), cancel, save);
            this.element.hidden = false;
            this.element.replaceChildren(head, this.area, actions);
            return;
        }
        const text = this.kept_text;
        if (text === undefined) {
            this.element.hidden = !this.is_offered;
            const paste = Dom.element("button", "paste-button");
            paste.type = "button";
            paste.title = "Paste minutes written elsewhere, in Markdown or plain text";
            paste.append(Dom.icon(Icons.PASTE, "paste-icon"), Dom.element("span", "", "Paste Minutes"));
            paste.addEventListener("click", () => this.begin_edit());
            this.element.replaceChildren(head, paste);
            return;
        }
        this.element.hidden = false;
        head.append(Dom.element("span", "source-pill", PastedMinutes.SOURCE_LABEL), Dom.element("span", "rr-grow"));
        const edit = Dom.icon_button(Icons.PENCIL, "Edit the minutes");
        edit.addEventListener("click", () => this.begin_edit());
        const more = Dom.icon_button(Icons.MORE, "More");
        more.addEventListener("click", () => {
            Menu.open({ element: more }, [
                { kind: "item", label: "Edit Minutes", icon: Icons.PENCIL, action: () => this.begin_edit() },
                { kind: "item", label: "Remove Minutes", icon: Icons.TRASH, is_destructive: true, action: () => this.remove() },
            ]);
        });
        head.append(edit, more);
        const body = MarkdownView.render(text);
        body.classList.add("pasted-body");
        this.element.replaceChildren(head, body);
    }
}
