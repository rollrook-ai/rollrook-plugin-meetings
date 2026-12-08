import { system } from "@rollrook-ai/sdk";
import { Dom } from "./dom.js";

/**
 * Minutes or notes written in Markdown, drawn as the page's own text:
 * headings, paragraphs, bulleted, numbered and task lists, quotes, rules
 * and code blocks, with bold, italic, code and links inside lines. Every
 * piece is set as text, never as markup, so pasted minutes cannot run
 * anything.
 */
export class MarkdownView {
    private static readonly HEADING = /^(#{1,6})\s+(.*)$/;
    private static readonly BULLET = /^\s*[-*+•]\s+(.*)$/;
    private static readonly NUMBERED = /^\s*(\d+)[.)]\s+(.*)$/;
    private static readonly TASK = /^\[([ xX])\]\s+(.*)$/;
    private static readonly QUOTE = /^>\s?(.*)$/;
    private static readonly RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
    private static readonly FENCE = /^\s*```/;
    private static readonly INLINE = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*\s][^*]*\*|_[^_\s][^_]*_|\[[^\]]+\]\([^)\s]+\))/g;
    private static readonly LINK = /^\[([^\]]+)\]\(([^)\s]+)\)$/;
    private static readonly SAFE_LINK = /^https?:\/\//i;

    /**
     * @param text - Markdown or plain text
     * @returns its blocks, in a `markdown` element
     */
    static render(text: string): HTMLElement {
        const root = Dom.element("div", "markdown");
        const list_lines = text.replace(/\r\n?/g, "\n").split("\n");
        let paragraph: string[] = [];
        let list: HTMLElement | undefined = undefined;
        let quote: HTMLElement | undefined = undefined;
        const end_paragraph = (): void => {
            if (paragraph.length > 0) {
                const element = Dom.element("p", "md-paragraph");
                paragraph.forEach((line: string, offset: number) => {
                    if (offset > 0) {
                        element.append(document.createElement("br"));
                    }
                    MarkdownView.inline(element, line);
                });
                root.append(element);
                paragraph = [];
            }
        };
        const end_blocks = (): void => {
            end_paragraph();
            list = undefined;
            quote = undefined;
        };
        for (let line_index = 0; line_index < list_lines.length; line_index += 1) {
            const line = list_lines[line_index] ?? "";
            if (MarkdownView.FENCE.test(line)) {
                end_blocks();
                const list_code: string[] = [];
                line_index += 1;
                while (line_index < list_lines.length && !MarkdownView.FENCE.test(list_lines[line_index] ?? "")) {
                    list_code.push(list_lines[line_index] ?? "");
                    line_index += 1;
                }
                root.append(Dom.element("pre", "md-code", list_code.join("\n")));
                continue;
            }
            if (line.trim() === "") {
                end_blocks();
                continue;
            }
            const heading = MarkdownView.HEADING.exec(line);
            if (heading !== null) {
                end_blocks();
                const level = Math.min(3, heading[1]?.length ?? 1);
                const element = Dom.element("div", `md-heading md-heading-${level}`);
                MarkdownView.inline(element, heading[2] ?? "");
                root.append(element);
                continue;
            }
            if (MarkdownView.RULE.test(line)) {
                end_blocks();
                root.append(Dom.element("hr", "md-rule"));
                continue;
            }
            const bullet = MarkdownView.BULLET.exec(line);
            const numbered = bullet === null ? MarkdownView.NUMBERED.exec(line) : null;
            if (bullet !== null || numbered !== null) {
                end_paragraph();
                quote = undefined;
                const tag = bullet !== null ? "ul" : "ol";
                if (list === undefined || list.tagName.toLowerCase() !== tag) {
                    list = Dom.element(tag, "md-list");
                    if (numbered !== null && numbered[1] !== "1") {
                        list.setAttribute("start", numbered[1] ?? "1");
                    }
                    root.append(list);
                }
                const content = (bullet !== null ? bullet[1] : numbered?.[2]) ?? "";
                const item = Dom.element("li", "md-item");
                const task = MarkdownView.TASK.exec(content);
                if (task !== null) {
                    item.classList.add("is-task");
                    const box = Dom.element("span", `md-check${task[1] === " " ? "" : " is-done"}`);
                    box.setAttribute("aria-hidden", "true");
                    item.append(box);
                    MarkdownView.inline(item, task[2] ?? "");
                } else {
                    MarkdownView.inline(item, content);
                }
                list.append(item);
                continue;
            }
            const quoted = MarkdownView.QUOTE.exec(line);
            if (quoted !== null) {
                end_paragraph();
                list = undefined;
                if (quote === undefined) {
                    quote = Dom.element("blockquote", "md-quote");
                    root.append(quote);
                } else {
                    quote.append(document.createElement("br"));
                }
                MarkdownView.inline(quote, quoted[1] ?? "");
                continue;
            }
            list = undefined;
            quote = undefined;
            paragraph.push(line.trim());
        }
        end_paragraph();
        return root;
    }

    private static inline(parent: HTMLElement, text: string): void {
        let last = 0;
        for (const match of text.matchAll(MarkdownView.INLINE)) {
            const start = match.index ?? 0;
            if (start > last) {
                parent.append(text.slice(last, start));
            }
            parent.append(MarkdownView.span(match[0]));
            last = start + match[0].length;
        }
        if (last < text.length) {
            parent.append(text.slice(last));
        }
    }

    private static span(token: string): Node {
        if (token.startsWith("**") || token.startsWith("__")) {
            return Dom.element("strong", "", token.slice(2, -2));
        }
        if (token.startsWith("`")) {
            return Dom.element("code", "md-inline-code", token.slice(1, -1));
        }
        const link = MarkdownView.LINK.exec(token);
        if (link !== null) {
            const href = link[2] ?? "";
            if (!MarkdownView.SAFE_LINK.test(href)) {
                return document.createTextNode(link[1] ?? "");
            }
            const anchor = Dom.element("a", "md-link", link[1] ?? "");
            anchor.href = href;
            anchor.title = href;
            anchor.addEventListener("click", (event: MouseEvent) => {
                event.preventDefault();
                system.open_url(href).catch((err: unknown) => console.error(err));
            });
            return anchor;
        }
        return Dom.element("em", "", token.slice(1, -1));
    }
}
