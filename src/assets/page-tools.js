// What RollRook runs in the secretary's meeting tab to find its way: one object of functions, evaluated as
// `(<this file>).<name>(<arguments>)`. Controls are found by their accessible label, role and text across
// same-origin frames, with their centre in the tab's coordinates for a click inside that tab.
({
    default_css: "button, [role=button], a, input, textarea, [contenteditable=true], [role=menuitem], [role=checkbox], [role=switch], [role=link], [role=tab], [role=option]",

    documents() {
        const list_out = [];
        const visit = (doc, offset_x, offset_y) => {
            list_out.push({ doc, offset_x, offset_y });
            for (const frame of doc.querySelectorAll("iframe, frame")) {
                try {
                    const inner = frame.contentDocument;
                    if (inner) {
                        const rect = frame.getBoundingClientRect();
                        visit(inner, offset_x + rect.left + frame.clientLeft, offset_y + rect.top + frame.clientTop);
                    }
                } catch (err) {}
            }
        };
        visit(document, 0, 0);
        return list_out;
    },

    find(list_patterns, do_scroll) {
        for (const pattern of list_patterns) {
            const label_re = pattern.label ? new RegExp(pattern.label, "i") : null;
            const text_re = pattern.text ? new RegExp(pattern.text, "i") : null;
            for (const { doc, offset_x, offset_y } of this.documents()) {
                let list_elements = [];
                try {
                    list_elements = Array.from(doc.querySelectorAll(pattern.css || this.default_css));
                } catch (err) {
                    continue;
                }
                for (const element of list_elements) {
                    let rect = element.getBoundingClientRect();
                    const style = doc.defaultView.getComputedStyle(element);
                    if (rect.width <= 0 || rect.height <= 0 || style.visibility === "hidden" || style.display === "none") {
                        continue;
                    }
                    if (element.disabled || element.getAttribute("aria-disabled") === "true") {
                        continue;
                    }
                    const label = element.getAttribute("aria-label") || element.getAttribute("title") || element.getAttribute("placeholder") || "";
                    const text = (element.innerText || element.value || "").replace(/\s+/g, " ").trim();
                    const is_label = label_re ? label_re.test(label) : false;
                    const is_text = text_re ? text_re.test(text) : false;
                    if ((label_re || text_re) && !is_label && !is_text) {
                        continue;
                    }
                    if (do_scroll) {
                        element.scrollIntoView({ block: "nearest", inline: "nearest" });
                        rect = element.getBoundingClientRect();
                    }
                    const center_x = offset_x + rect.left + rect.width / 2;
                    const center_y = offset_y + rect.top + rect.height / 2;
                    if (center_x < 0 || center_y < 0 || center_x > window.innerWidth || center_y > window.innerHeight) {
                        continue;
                    }
                    window.__rollrook_found = element;
                    return {
                        label,
                        text: text.slice(0, 120),
                        value: element.value !== undefined ? String(element.value) : (element.isContentEditable ? element.innerText : ""),
                        x: center_x,
                        y: center_y,
                        pattern,
                    };
                }
            }
        }
        return null;
    },

    text() {
        return this.documents().map(({ doc }) => (doc.body ? doc.body.innerText : "")).join("\n");
    },

    count(css) {
        let total = 0;
        for (const { doc } of this.documents()) {
            for (const element of doc.querySelectorAll(css)) {
                const rect = element.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0) {
                    total++;
                }
            }
        }
        return total;
    },

    count_shown(css) {
        let total = 0;
        for (const { doc, offset_x, offset_y } of this.documents()) {
            for (const element of doc.querySelectorAll(css)) {
                const rect = element.getBoundingClientRect();
                const style = doc.defaultView.getComputedStyle(element);
                const left = offset_x + rect.left;
                const top = offset_y + rect.top;
                const is_on_screen = left < window.innerWidth && top < window.innerHeight && left + rect.width > 0 && top + rect.height > 0;
                if (rect.width > 0 && rect.height > 0 && is_on_screen && style.visibility !== "hidden" && style.display !== "none") {
                    total++;
                }
            }
        }
        return total;
    },

    focus_found() {
        const element = window.__rollrook_found;
        if (!element) {
            return false;
        }
        element.focus();
        if (element.select) {
            element.select();
        } else if (element.isContentEditable) {
            const range = element.ownerDocument.createRange();
            range.selectNodeContents(element);
            const selection = element.ownerDocument.defaultView.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
        }
        return element.ownerDocument.activeElement === element;
    },

    found_value() {
        const element = window.__rollrook_found;
        if (!element || element.ownerDocument.activeElement !== element) {
            return null;
        }
        return String(element.value !== undefined ? element.value : element.innerText);
    },
})
