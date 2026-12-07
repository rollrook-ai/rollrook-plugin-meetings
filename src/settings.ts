import "@rollrook-ai/sdk/theme.css";
import "./styles/base.css";
import "./styles/menu.css";
import "./styles/settings.css";
import { files, theme, ui } from "@rollrook-ai/sdk";
import manifest from "../rollrook-plugin.json";
import { CameraFrame } from "./meeting/camera-frame.js";
import type { FramePicture } from "./meeting/camera-frame.js";
import { MeetingStore } from "./meeting/meeting-store.js";
import type { MeetingsState, ReadyModel } from "./meeting/meetings-sync.js";
import type { JoinMode, MeetingRetention, SecretaryService } from "./meeting/secretary.js";
import { Secretary, SecretaryServices } from "./meeting/secretary.js";
import { MeetingsClient } from "./meetings-client.js";
import { Dom } from "./ui/dom.js";
import { Icons } from "./ui/icons.js";
import { Marks } from "./ui/marks.js";
import { Menu } from "./ui/menu.js";
import type { MenuEntry } from "./ui/menu.js";
import { PictureCropper } from "./ui/picture-cropper.js";
import { Segmented } from "./ui/segmented.js";
import { SignInCard } from "./ui/sign-in-card.js";

if (import.meta.env.DEV) {
    const { MockHost } = await import("@rollrook-ai/sdk/mock");
    MockHost.install({ manifest });
}

/**
 * The plugin's pane in RollRook's settings: the secretary's name and
 * picture, what its camera shows, whether it joins Google Meet and Zoom as
 * a guest or with an account, its Google and Zoom sign-ins, how long
 * meetings are kept, and the speech model meetings are transcribed with.
 */
class SettingsPane {
    static readonly SIGN_IN_MIN_HEIGHT = 330;

    private readonly client = new MeetingsClient();
    private readonly rows = Dom.element("div", "settings-rows");
    private readonly name_field = Dom.element("input", "name-field");
    private readonly picture_button = Dom.element("button", "picture-button");
    private readonly picture_mark = Marks.secretary("", undefined, 34);
    private readonly camera_cell = Dom.element("div", "camera-cell");
    private readonly camera_preview = Dom.element("div", "camera-preview");
    private readonly camera_canvas = Dom.element("canvas", "camera-canvas");
    private readonly camera_buttons = Dom.element("div", "camera-buttons");
    private readonly use_initials = Dom.element("button", "", "Use Initials");
    private readonly file_input = Dom.element("input");
    private readonly map_account_cells = new Map<SecretaryService, HTMLElement>();
    private readonly map_join_modes = new Map<SecretaryService, Segmented>();
    private readonly map_name_lines = new Map<SecretaryService, HTMLElement>();
    private readonly retention_button = Dom.element("button", "picker-button");
    private readonly model_button = Dom.element("button", "picker-button");
    private readonly sign_in = new SignInCard(this.client);
    private cropper: PictureCropper | undefined = undefined;
    private camera_key = "";
    private camera_version = 0;

    async start(): Promise<void> {
        theme.follow();
        document.body.append(this.rows, this.sign_in.element, this.file_input);
        this.build();
        this.client.listen(() => this.render());
        new ResizeObserver(() => this.fit()).observe(document.body);
        new ResizeObserver(() => this.fit()).observe(this.rows);
        await this.client.start();
        await this.client.send({ type: "refresh_accounts" });
    }

    private fit(): void {
        const height = Math.ceil(Math.max(this.rows.scrollHeight, this.sign_in.element.hidden ? 0 : SettingsPane.SIGN_IN_MIN_HEIGHT));
        ui.height(height).catch((err: unknown) => console.error(err));
    }

    private row(title: string, help: string, list_children: HTMLElement[], class_name = ""): HTMLElement {
        const row = Dom.element("div", `settings-row ${class_name}`.trim());
        const label = Dom.element("div", "settings-row-label", title);
        label.title = help;
        const value = Dom.element("div", "settings-row-value");
        value.append(...list_children);
        row.append(label, value);
        return row;
    }

    private build(): void {
        this.file_input.type = "file";
        this.file_input.accept = "image/*";
        this.file_input.hidden = true;
        this.file_input.addEventListener("change", () => {
            const file = this.file_input.files?.[0];
            this.file_input.value = "";
            if (file !== undefined) {
                this.frame_picture(file).catch((err: unknown) => console.error(err));
            }
        });
        this.picture_button.type = "button";
        this.picture_button.append(this.picture_mark, Dom.icon(Icons.CAMERA, "picture-overlay"));
        this.picture_button.addEventListener("click", () => this.file_input.click());
        this.accept_drops(this.picture_button);
        this.name_field.type = "text";
        this.name_field.maxLength = Secretary.NAME_LENGTH_MAX;
        this.name_field.placeholder = Secretary.FALLBACK_NAME;
        this.name_field.spellcheck = false;
        this.name_field.setAttribute("aria-label", "Name");
        this.name_field.addEventListener("input", () => {
            this.client.send({ type: "rename", name: this.name_field.value }).catch((err: unknown) => console.error(err));
        });
        const name_cell = Dom.element("div", "name-cell");
        name_cell.append(this.picture_button, this.name_field);
        this.camera_canvas.width = CameraFrame.WIDTH;
        this.camera_canvas.height = CameraFrame.HEIGHT;
        this.camera_preview.append(this.camera_canvas);
        this.accept_drops(this.camera_preview);
        const choose = Dom.element("button", "", "Choose Picture…");
        choose.type = "button";
        choose.addEventListener("click", () => this.file_input.click());
        this.use_initials.type = "button";
        this.use_initials.addEventListener("click", () => {
            this.drop_picture().catch((err: unknown) => console.error(err));
        });
        this.camera_buttons.append(choose, this.use_initials);
        this.camera_cell.append(this.camera_preview, this.camera_buttons);
        this.retention_button.type = "button";
        this.retention_button.addEventListener("click", () => this.open_retention());
        this.model_button.type = "button";
        this.model_button.addEventListener("click", () => this.open_models());
        const open_models = Dom.element("button", "quiet-button", "Open Models…");
        open_models.type = "button";
        open_models.title = "Download or remove speech-to-text models in RollRook's settings";
        open_models.addEventListener("click", () => {
            ui.open_settings("models").catch((err: unknown) => console.error(err));
        });
        const list_rows = [
            this.row("Name", "What the secretary is called in meetings and in RollRook", [name_cell]),
            this.row("Camera", "What meetings see of the secretary", [this.camera_cell], "is-tall"),
        ];
        for (const service of SecretaryServices.LIST_SERVICES) {
            const title = SecretaryServices.MAP_TITLES[service];
            const join_modes = new Segmented({
                label: `How to join ${title} meetings`,
                list_choices: Secretary.LIST_JOIN_MODES.map((join_mode: JoinMode) => ({ key: join_mode, label: Secretary.MAP_JOIN_MODE_TITLES[join_mode] })),
                class_name: "segmented join-modes",
                on_select: (key: string) => {
                    const join_mode = Secretary.LIST_JOIN_MODES.find((candidate: JoinMode) => candidate === key);
                    if (join_mode !== undefined) {
                        this.client.send({ type: "join_mode", service, join_mode }).catch((err: unknown) => console.error(err));
                    }
                },
            });
            this.map_join_modes.set(service, join_modes);
            const name_line = Dom.element("div", "name-line");
            this.map_name_lines.set(service, name_line);
            const cell = Dom.element("div", "account-cell");
            this.map_account_cells.set(service, cell);
            const column = Dom.element("div", "join-column");
            column.append(join_modes.element, name_line, cell);
            const meetings = service === "google" ? "Google Meet" : "Zoom";
            list_rows.push(this.row(title, `How the secretary joins ${meetings} meetings, and the ${title} account it can join with`, [column], "account-row"));
        }
        list_rows.push(this.row("Keep Meetings", "Recordings and transcripts older than this are deleted", [this.retention_button]));
        list_rows.push(this.row("Transcription", "Speech is turned into text on this Mac, with a model RollRook keeps", [this.model_button, open_models]));
        this.rows.append(...list_rows);
    }

    private accept_drops(target: HTMLElement): void {
        target.addEventListener("dragover", (event: DragEvent) => {
            if (event.dataTransfer?.types.includes("Files") === true) {
                event.preventDefault();
                target.classList.add("is-drop-target");
            }
        });
        target.addEventListener("dragleave", () => target.classList.remove("is-drop-target"));
        target.addEventListener("drop", (event: DragEvent) => {
            event.preventDefault();
            target.classList.remove("is-drop-target");
            const file = event.dataTransfer?.files[0];
            if (file !== undefined && file.type.startsWith("image/")) {
                this.frame_picture(file).catch((err: unknown) => console.error(err));
            }
        });
    }

    private async frame_picture(file: File): Promise<void> {
        let bitmap: ImageBitmap;
        try {
            bitmap = await createImageBitmap(file);
        } catch (err: unknown) {
            if (!(err instanceof DOMException)) {
                throw err;
            }
            await ui.toast("That file is not a picture RollRook can read.");
            return;
        }
        const url = URL.createObjectURL(file);
        this.cropper?.element.remove();
        const cropper = new PictureCropper(bitmap, url, (png: Uint8Array | undefined) => {
            URL.revokeObjectURL(url);
            bitmap.close();
            this.cropper = undefined;
            cropper.element.remove();
            this.camera_cell.classList.remove("is-framing");
            if (png !== undefined) {
                this.save_picture(png).catch((err: unknown) => console.error(err));
            }
        });
        this.cropper = cropper;
        this.camera_cell.classList.add("is-framing");
        this.camera_cell.prepend(cropper.element);
    }

    private async save_picture(png: Uint8Array): Promise<void> {
        await files.write_bytes(MeetingStore.PICTURE_PATH, png);
        await this.client.send({ type: "picture_changed" });
    }

    private async drop_picture(): Promise<void> {
        await files.delete(MeetingStore.PICTURE_PATH);
        await this.client.send({ type: "picture_changed" });
    }

    private open_retention(): void {
        const state = this.client.state;
        if (state === undefined) {
            return;
        }
        Menu.open({ element: this.retention_button }, Secretary.LIST_RETENTIONS.map((retention: MeetingRetention): MenuEntry => ({
            kind: "item",
            label: Secretary.MAP_RETENTION_TITLES[retention],
            is_checked: state.settings.retention === retention,
            action: () => {
                this.client.send({ type: "retention", retention }).catch((err: unknown) => console.error(err));
            },
        })));
    }

    private open_models(): void {
        const state = this.client.state;
        if (state === undefined || state.list_models.length === 0) {
            return;
        }
        const chosen = SettingsPane.chosen_model(state);
        const fallback = state.list_models.find((model: ReadyModel) => model.is_default) ?? state.list_models[0];
        const list_entries: MenuEntry[] = [
            {
                kind: "item",
                label: fallback === undefined ? "Default" : `Default (${fallback.title})`,
                is_checked: chosen === undefined,
                action: () => {
                    this.client.send({ type: "model", model_id: undefined }).catch((err: unknown) => console.error(err));
                },
            },
            { kind: "separator" },
            ...state.list_models.map((model: ReadyModel): MenuEntry => ({
                kind: "item",
                label: model.title,
                is_checked: chosen?.id === model.id,
                action: () => {
                    this.client.send({ type: "model", model_id: model.id }).catch((err: unknown) => console.error(err));
                },
            })),
        ];
        Menu.open({ element: this.model_button }, list_entries);
    }

    private static chosen_model(state: MeetingsState): ReadyModel | undefined {
        return state.list_models.find((model: ReadyModel) => model.id === state.settings.transcription_model);
    }

    private static picker_label(button: HTMLButtonElement, text: string): void {
        button.replaceChildren(Dom.element("span", "picker-label", text), Dom.icon(Icons.CHEVRONS_UP_DOWN, "picker-chevron"));
    }

    private render(): void {
        const state = this.client.state;
        if (state === undefined) {
            return;
        }
        const settings = state.settings;
        const name = Secretary.display_name(settings);
        const initials = Secretary.initials(settings);
        const picture_url = this.client.picture_url;
        if (document.activeElement !== this.name_field) {
            this.name_field.value = settings.secretary_name;
        }
        Marks.fill_secretary(this.picture_mark, initials, picture_url);
        this.picture_button.title = picture_url === undefined ? `Choose a picture for ${name}, or drop one here` : "Choose another picture, or drop one here";
        this.camera_preview.title = `What the meeting sees: ${name}'s camera. Drop a picture here to use it`;
        this.use_initials.hidden = picture_url === undefined;
        this.use_initials.title = `Show ${initials} on ${name}'s camera instead of the picture`;
        this.render_camera(initials, picture_url).catch((err: unknown) => console.error(err));
        for (const service of SecretaryServices.LIST_SERVICES) {
            this.render_join_mode(service, state);
            const cell = this.map_account_cells.get(service);
            if (cell !== undefined) {
                this.render_account(cell, service, state);
            }
        }
        SettingsPane.picker_label(this.retention_button, Secretary.MAP_RETENTION_TITLES[settings.retention]);
        const chosen = SettingsPane.chosen_model(state);
        const has_models = state.list_models.length > 0;
        SettingsPane.picker_label(this.model_button, !has_models ? "No model downloaded" : chosen === undefined ? "Default" : chosen.title);
        this.model_button.disabled = !has_models;
        this.sign_in.render();
        this.fit();
    }

    /** Draw the camera preview with the same code that writes the camera frame. */
    private async render_camera(initials: string, picture_url: string | undefined): Promise<void> {
        const key = `${initials}/${picture_url ?? ""}`;
        if (key === this.camera_key) {
            return;
        }
        this.camera_key = key;
        this.camera_version += 1;
        const version = this.camera_version;
        let picture: FramePicture | undefined = undefined;
        if (picture_url !== undefined) {
            const response = await fetch(picture_url);
            const bitmap = await createImageBitmap(await response.blob());
            picture = { image: bitmap, width: bitmap.width, height: bitmap.height };
        }
        if (version !== this.camera_version) {
            return;
        }
        CameraFrame.draw(this.camera_canvas, initials, picture);
        if (!Dom.is_reduced_motion()) {
            this.camera_canvas.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 260, easing: "ease-out" });
        }
    }

    /** The way the secretary joins a service, and the name the meeting shows, with a way to change the account's name where Meet shows it. */
    private render_join_mode(service: SecretaryService, state: MeetingsState): void {
        const join_modes = this.map_join_modes.get(service);
        const name_line = this.map_name_lines.get(service);
        if (join_modes === undefined || name_line === undefined) {
            return;
        }
        const settings = state.settings;
        const name = Secretary.display_name(settings);
        const join_mode = settings.map_join_modes[service];
        const account = settings.map_accounts[service];
        join_modes.show(join_mode);
        for (const choice of Secretary.LIST_JOIN_MODES) {
            join_modes.describe(choice, Secretary.join_mode_tip(service, choice, name));
        }
        const text = Secretary.name_line(service, join_mode, account, name);
        const list_children: HTMLElement[] = [Dom.element("span", "name-line-text", text)];
        if (Secretary.offers_name_change(service, join_mode, account, name)) {
            const is_live = state.live !== undefined;
            const change = Dom.element("button", "quiet-button", `Change Name on ${SecretaryServices.MAP_TITLES[service]}…`);
            change.type = "button";
            change.disabled = is_live;
            change.title = is_live
                ? `${name} is in a meeting; change its accounts once it leaves`
                : `Open the ${SecretaryServices.MAP_TITLES[service]} page where this account's name is changed, in ${name}'s browser`;
            change.addEventListener("click", () => {
                this.client.send({ type: "open_name_page", service }).catch((err: unknown) => console.error(err));
            });
            list_children.push(change);
        }
        const is_new_text = name_line.firstElementChild?.textContent !== text;
        name_line.replaceChildren(...list_children);
        if (is_new_text && name_line.isConnected && !Dom.is_reduced_motion()) {
            name_line.animate([{ opacity: 0.3 }, { opacity: 1 }], { duration: 220, easing: "ease-out" });
        }
    }

    private render_account(cell: HTMLElement, service: SecretaryService, state: MeetingsState): void {
        const settings = state.settings;
        const name = Secretary.display_name(settings);
        const account = settings.map_accounts[service];
        const sign_in_state = account?.state ?? "unknown";
        const is_live = state.live !== undefined;
        const is_signing_out = state.list_signing_out.includes(service);
        let status: string;
        switch (sign_in_state) {
            case "signedIn":
                status = account?.name !== undefined && account.name !== "" ? account.name : "Signed in";
                break;
            case "expired":
                status = "Signed out";
                break;
            case "signedOut":
                status = "Not signed in";
                break;
            default:
                status = state.is_reading_accounts ? "Checking…" : "Not signed in";
                break;
        }
        const line = Dom.element("div", "account-line");
        const dot = Dom.element("span", `account-dot is-${sign_in_state}`);
        const texts = Dom.element("div", "account-texts");
        texts.append(Dom.element("span", "account-status", status));
        if (sign_in_state === "signedIn" && account !== undefined && account.email !== "") {
            texts.append(Dom.element("span", "account-email", account.email));
        }
        line.append(dot, texts);
        line.title = sign_in_state === "signedIn"
            ? `${name}'s browser is signed in to ${SecretaryServices.MAP_TITLES[service]} as this account`
            : `${name}'s browser is not signed in to ${SecretaryServices.MAP_TITLES[service]}`;
        const actions = Dom.element("div", "account-actions");
        const busy = is_live ? `${name} is in a meeting; change its accounts once it leaves` : "";
        if (is_signing_out) {
            const progress = Dom.element("span", "account-progress");
            progress.append(Dom.element("span", "spinner"), Dom.element("span", "", "Signing out…"));
            actions.append(progress);
        } else if (sign_in_state === "signedIn") {
            const switch_button = Dom.element("button", "quiet-button", "Switch Account…");
            switch_button.type = "button";
            switch_button.disabled = is_live;
            switch_button.title = busy || `Sign this account out of ${name}'s browser, then sign in with another`;
            switch_button.addEventListener("click", () => {
                this.client.send({ type: "sign_in", service, is_switch: true }).catch((err: unknown) => console.error(err));
            });
            const sign_out = Dom.element("button", "quiet-button", "Sign Out");
            sign_out.type = "button";
            sign_out.disabled = is_live;
            sign_out.title = busy || `Sign this account out of ${name}'s browser only; your own Chrome stays signed in`;
            sign_out.addEventListener("click", () => {
                this.client.send({ type: "sign_out", service }).catch((err: unknown) => console.error(err));
            });
            actions.append(switch_button, sign_out);
        } else {
            const sign_in = Dom.element("button", "rr-primary", sign_in_state === "expired" ? "Sign In Again…" : "Sign In…");
            sign_in.type = "button";
            sign_in.disabled = is_live || !state.is_browser_installed;
            sign_in.title = busy || (state.is_browser_installed ? "" : "Google Chrome is not in Applications; the secretary signs in with a Chrome of its own");
            sign_in.addEventListener("click", () => {
                this.client.send({ type: "sign_in", service, is_switch: false }).catch((err: unknown) => console.error(err));
            });
            actions.append(sign_in);
        }
        const top = Dom.element("div", "account-top");
        top.append(line, actions);
        const list_children: HTMLElement[] = [top];
        const problem = state.map_account_problems[service];
        if (problem !== undefined) {
            const failure = Dom.element("div", "account-problem");
            failure.append(Dom.icon(Icons.WARNING, "warning-icon"), Dom.element("span", "", MeetingsClient.sentence(problem)));
            list_children.push(failure);
        }
        cell.replaceChildren(...list_children);
    }
}

new SettingsPane().start().catch((err: unknown) => console.error(err));
