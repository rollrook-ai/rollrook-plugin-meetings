import { Secretary } from "../meeting/secretary.js";
import { Dom } from "./dom.js";

/** The round marks and small motions the views share. */
export class Marks {
    /**
     * The secretary's round mark: its picture, or its initials on ink.
     *
     * @param initials - its initials
     * @param picture_url - its picture, or undefined without one
     * @param side - the mark's side in points
     * @returns the mark
     */
    static secretary(initials: string, picture_url: string | undefined, side: number): HTMLElement {
        const mark = Dom.element("span", "secretary-mark");
        mark.style.setProperty("--side", `${side}px`);
        Marks.fill_secretary(mark, initials, picture_url);
        return mark;
    }

    /**
     * Show a new picture or new initials in a secretary mark.
     *
     * @param mark - the mark
     * @param initials - the secretary's initials
     * @param picture_url - its picture, or undefined without one
     */
    static fill_secretary(mark: HTMLElement, initials: string, picture_url: string | undefined): void {
        const key = picture_url ?? `initials:${initials}`;
        if (mark.dataset["key"] === key) {
            return;
        }
        mark.dataset["key"] = key;
        if (picture_url === undefined) {
            mark.replaceChildren(Dom.element("span", "secretary-initials", initials));
            return;
        }
        const image = Dom.element("img", "secretary-picture");
        image.alt = "";
        image.draggable = false;
        image.src = picture_url;
        mark.replaceChildren(image);
    }

    /**
     * Someone in a meeting: their People photo when they are known, else their initials.
     *
     * @param name - their name
     * @param photo_url - their People photo, when known
     * @param side - the mark's side in points
     * @returns the mark
     */
    static participant(name: string, photo_url: string | undefined, side: number): HTMLElement {
        const mark = Dom.element("span", "participant-mark");
        mark.style.setProperty("--side", `${side}px`);
        if (photo_url === undefined) {
            mark.textContent = Secretary.initials_of(name);
        } else {
            const image = Dom.element("img");
            image.alt = "";
            image.draggable = false;
            image.src = photo_url;
            mark.append(image);
        }
        return mark;
    }

    /**
     * @returns three dots rising in turn, for work going on
     */
    static working_dots(): HTMLElement {
        const dots = Dom.element("span", "working-dots");
        dots.setAttribute("aria-hidden", "true");
        dots.append(Dom.element("span"), Dom.element("span"), Dom.element("span"));
        return dots;
    }

    /**
     * @returns a dot in a soft halo, marking the meeting the secretary is in
     */
    static live_pulse(): HTMLElement {
        const pulse = Dom.element("span", "live-pulse");
        pulse.setAttribute("aria-hidden", "true");
        return pulse;
    }
}
