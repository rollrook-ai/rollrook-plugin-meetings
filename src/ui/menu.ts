import { Dom } from "./dom.js";
import { Icons } from "./icons.js";

/** One entry of a menu. */
export type MenuEntry =
    | {
        kind: "item";
        label: string;
        icon?: string;
        is_checked?: boolean;
        is_destructive?: boolean;
        action: () => void;
    }
    | { kind: "separator" };

/** Where a menu opens: under an element, or at the pointer. */
export type MenuAnchor = { element: HTMLElement } | { x: number; y: number };

/**
 * A menu drawn in the page as macOS draws one: a translucent rounded panel
 * of rows, opened under a button or at the pointer, closed by a choice, a
 * click elsewhere or Escape.
 */
export class Menu {
    static readonly MARGIN = 8;

    static readonly GAP = 4;

    static readonly CLOSE_MS = 120;

    private static current: Menu | undefined = undefined;

    private readonly panel: HTMLDivElement;
    private readonly on_pointer = (event: PointerEvent): void => {
        if (event.target instanceof Node && !this.panel.contains(event.target)) {
            this.close();
        }
    };
    private readonly on_key = (event: KeyboardEvent): void => this.key(event);

    private constructor(list_entries: MenuEntry[]) {
        this.panel = Dom.element("div", "menu");
        this.panel.setAttribute("role", "menu");
        for (const entry of list_entries) {
            this.panel.append(this.entry(entry));
        }
    }

    /**
     * Open a menu, closing any other.
     *
     * @param anchor - where it opens
     * @param list_entries - its entries
     */
    static open(anchor: MenuAnchor, list_entries: MenuEntry[]): void {
        Menu.current?.close();
        const menu = new Menu(list_entries);
        Menu.current = menu;
        menu.show(anchor);
    }

    /** Close the open menu, if any. */
    static close_all(): void {
        Menu.current?.close();
    }

    private show(anchor: MenuAnchor): void {
        document.body.append(this.panel);
        const width = this.panel.offsetWidth;
        const height = this.panel.offsetHeight;
        let left: number;
        let top: number;
        if ("element" in anchor) {
            const rect = anchor.element.getBoundingClientRect();
            left = rect.left;
            top = rect.bottom + Menu.GAP;
            if (top + height > window.innerHeight - Menu.MARGIN) {
                top = rect.top - Menu.GAP - height;
            }
            anchor.element.setAttribute("aria-expanded", "true");
            this.panel.dataset["anchor"] = "element";
        } else {
            left = anchor.x;
            top = anchor.y;
            if (top + height > window.innerHeight - Menu.MARGIN) {
                top = anchor.y - height;
            }
        }
        left = Math.max(Menu.MARGIN, Math.min(left, window.innerWidth - width - Menu.MARGIN));
        top = Math.max(Menu.MARGIN, top);
        this.panel.style.left = `${left}px`;
        this.panel.style.top = `${top}px`;
        requestAnimationFrame(() => this.panel.classList.add("is-open"));
        document.addEventListener("pointerdown", this.on_pointer, true);
        document.addEventListener("keydown", this.on_key, true);
        this.panel.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
    }

    private close(): void {
        if (Menu.current === this) {
            Menu.current = undefined;
        }
        document.removeEventListener("pointerdown", this.on_pointer, true);
        document.removeEventListener("keydown", this.on_key, true);
        document.querySelectorAll("[aria-expanded=true]").forEach((element: Element) => element.setAttribute("aria-expanded", "false"));
        const panel = this.panel;
        panel.classList.remove("is-open");
        panel.style.pointerEvents = "none";
        setTimeout(() => panel.remove(), Dom.is_reduced_motion() ? 0 : Menu.CLOSE_MS);
    }

    private key(event: KeyboardEvent): void {
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            this.close();
            return;
        }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
            return;
        }
        event.preventDefault();
        const list_items = [...this.panel.querySelectorAll<HTMLElement>("[role=menuitem]")];
        const index = list_items.findIndex((item: HTMLElement) => item === document.activeElement);
        const step = event.key === "ArrowDown" ? 1 : -1;
        list_items[(index + step + list_items.length) % list_items.length]?.focus();
    }

    private entry(entry: MenuEntry): HTMLElement {
        if (entry.kind === "separator") {
            const separator = Dom.element("div", "menu-separator");
            separator.setAttribute("role", "separator");
            return separator;
        }
        const item = Dom.element("button", "menu-item");
        item.type = "button";
        item.setAttribute("role", "menuitem");
        item.classList.toggle("is-destructive", entry.is_destructive === true);
        const mark = Dom.element("span", "menu-mark");
        if (entry.is_checked === true) {
            mark.innerHTML = Icons.CHECK;
        }
        item.append(mark);
        if (entry.icon !== undefined) {
            item.append(Dom.icon(entry.icon, "menu-icon"));
        }
        item.append(Dom.element("span", "menu-label", entry.label));
        item.addEventListener("click", () => {
            this.close();
            entry.action();
        });
        return item;
    }
}
