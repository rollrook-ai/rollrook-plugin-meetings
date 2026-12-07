import { Dom } from "./dom.js";

/** One choice of a segmented control. */
export type SegmentChoice = {
    key: string;
    label: string;
};

/**
 * A segmented control: a row of choices, one selected, the selection
 * sliding between them.
 */
export class Segmented {
    /** The control. */
    readonly element: HTMLElement;

    private readonly thumb = Dom.element("span", "segmented-thumb");
    private readonly map_buttons = new Map<string, HTMLButtonElement>();
    private selected_key: string | null = null;
    private has_placed = false;

    /**
     * @param options - its name for assistive technology, its choices, its
     * classes, and what a click on a choice does
     */
    constructor(options: {
        label: string;
        list_choices: readonly SegmentChoice[];
        class_name: string;
        on_select: (key: string) => void;
    }) {
        this.element = Dom.element("div", options.class_name);
        this.element.setAttribute("role", "radiogroup");
        this.element.setAttribute("aria-label", options.label);
        this.element.append(this.thumb);
        for (const choice of options.list_choices) {
            const button = Dom.element("button", "segment", choice.label);
            button.type = "button";
            button.setAttribute("role", "radio");
            button.addEventListener("click", () => options.on_select(choice.key));
            this.map_buttons.set(choice.key, button);
            this.element.append(button);
        }
        new ResizeObserver(() => this.place()).observe(this.element);
    }

    /**
     * Select a choice, sliding the selection to it.
     *
     * @param key - the choice's key
     */
    show(key: string): void {
        this.selected_key = key;
        for (const [candidate, button] of this.map_buttons) {
            button.setAttribute("aria-checked", String(candidate === key));
            button.classList.toggle("is-selected", candidate === key);
        }
        this.place();
    }

    /**
     * Say what a choice does, as its tooltip.
     *
     * @param key - the choice's key
     * @param text - what it does
     */
    describe(key: string, text: string): void {
        const button = this.map_buttons.get(key);
        if (button !== undefined) {
            button.title = text;
        }
    }

    private place(): void {
        const current = this.selected_key === null ? undefined : this.map_buttons.get(this.selected_key);
        if (current === undefined || current.offsetWidth === 0) {
            return;
        }
        this.thumb.classList.toggle("is-placed", this.has_placed);
        this.thumb.style.width = `${current.offsetWidth}px`;
        this.thumb.style.transform = `translateX(${current.offsetLeft}px)`;
        this.has_placed = true;
    }
}
