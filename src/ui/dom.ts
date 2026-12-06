/** Small builders for the views' elements. */
export class Dom {
    /**
     * @param tag - the element's tag
     * @param class_name - its classes
     * @param text - its text, set as text and never as markup
     * @returns the element
     */
    static element<K extends keyof HTMLElementTagNameMap>(tag: K, class_name = "", text?: string): HTMLElementTagNameMap[K] {
        const element = document.createElement(tag);
        if (class_name !== "") {
            element.className = class_name;
        }
        if (text !== undefined) {
            element.textContent = text;
        }
        return element;
    }

    /**
     * @param icon - an icon's markup from `Icons`
     * @param class_name - classes for the holder
     * @returns a span holding the icon
     */
    static icon(icon: string, class_name = "icon-holder"): HTMLSpanElement {
        const holder = Dom.element("span", class_name);
        holder.innerHTML = icon;
        return holder;
    }

    /**
     * A button holding an icon, named by its tooltip.
     *
     * @param icon - the icon's markup
     * @param label - what it does, for its tooltip and for assistive technology
     * @param class_name - its classes
     * @returns the button
     */
    static icon_button(icon: string, label: string, class_name = "icon-button"): HTMLButtonElement {
        const button = Dom.element("button", class_name);
        button.type = "button";
        button.title = label;
        button.setAttribute("aria-label", label);
        button.innerHTML = icon;
        return button;
    }

    /**
     * @param id - an element's id in the page
     * @returns the element
     * @throws Error when the page has none
     */
    static by_id(id: string): HTMLElement {
        const element = document.getElementById(id);
        if (element === null) {
            throw new Error(`the page has no #${id}`);
        }
        return element;
    }

    /**
     * Grow a text area to fit its text.
     *
     * @param area - the text area
     */
    static fit(area: HTMLTextAreaElement): void {
        area.style.height = "auto";
        area.style.height = `${area.scrollHeight}px`;
    }

    /**
     * @returns whether the user asked for less motion
     */
    static is_reduced_motion(): boolean {
        return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }
}
