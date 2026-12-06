import { Dom } from "./dom.js";

/**
 * Framing a picture for the secretary: the picture under a round window,
 * dragged to place and zoomed with a slider, cut to a square PNG.
 */
export class PictureCropper {
    static readonly WINDOW = 200;
    static readonly MARGIN = 36;
    static readonly ZOOM_MIN = 1;
    static readonly ZOOM_MAX = 5;
    static readonly ZOOM_STEP = 0.01;
    /** The side of the picture kept, in pixels. */
    static readonly OUTPUT_SIDE = 720;

    readonly element = Dom.element("div", "cropper");
    private readonly stage = Dom.element("div", "cropper-stage");
    private readonly image = Dom.element("img", "cropper-image");
    private readonly zoom_input = Dom.element("input", "cropper-zoom");
    private readonly bitmap: ImageBitmap;
    private zoom = 1;
    private offset_x = 0;
    private offset_y = 0;
    private drag: { pointer_id: number; x: number; y: number; offset_x: number; offset_y: number } | undefined = undefined;

    /**
     * @param bitmap - the picture to frame
     * @param url - the picture, to show
     * @param on_done - called with the framed PNG, or undefined when the user cancels
     */
    constructor(bitmap: ImageBitmap, url: string, on_done: (png: Uint8Array | undefined) => void) {
        this.bitmap = bitmap;
        const side = PictureCropper.WINDOW + 2 * PictureCropper.MARGIN;
        this.stage.style.width = `${side}px`;
        this.stage.style.height = `${side}px`;
        this.image.src = url;
        this.image.alt = "";
        this.image.draggable = false;
        const mask = Dom.element("div", "cropper-mask");
        this.stage.append(this.image, mask);
        this.stage.addEventListener("pointerdown", (event: PointerEvent) => {
            this.stage.setPointerCapture(event.pointerId);
            this.drag = { pointer_id: event.pointerId, x: event.clientX, y: event.clientY, offset_x: this.offset_x, offset_y: this.offset_y };
            this.stage.classList.add("is-dragging");
        });
        this.stage.addEventListener("pointermove", (event: PointerEvent) => {
            if (this.drag === undefined || this.drag.pointer_id !== event.pointerId) {
                return;
            }
            this.offset_x = this.drag.offset_x + event.clientX - this.drag.x;
            this.offset_y = this.drag.offset_y + event.clientY - this.drag.y;
            this.place();
        });
        const end = (): void => {
            this.drag = undefined;
            this.stage.classList.remove("is-dragging");
        };
        this.stage.addEventListener("pointerup", end);
        this.stage.addEventListener("pointercancel", end);
        this.stage.addEventListener("wheel", (event: WheelEvent) => {
            event.preventDefault();
            this.zoom_to(this.zoom * Math.exp(-event.deltaY / 400));
        }, { passive: false });
        this.zoom_input.type = "range";
        this.zoom_input.min = String(PictureCropper.ZOOM_MIN);
        this.zoom_input.max = String(PictureCropper.ZOOM_MAX);
        this.zoom_input.step = String(PictureCropper.ZOOM_STEP);
        this.zoom_input.value = "1";
        this.zoom_input.setAttribute("aria-label", "Zoom");
        this.zoom_input.addEventListener("input", () => this.zoom_to(Number(this.zoom_input.value)));
        const cancel = Dom.element("button", "", "Cancel");
        cancel.type = "button";
        cancel.addEventListener("click", () => on_done(undefined));
        const use = Dom.element("button", "rr-primary", "Use Picture");
        use.type = "button";
        use.addEventListener("click", () => {
            this.png().then(on_done).catch((err: unknown) => console.error(err));
        });
        const controls = Dom.element("div", "cropper-controls");
        controls.append(this.zoom_input, Dom.element("span", "rr-grow"), cancel, use);
        this.element.append(this.stage, controls);
        this.place();
    }

    /** The picture's scale that fills the window at zoom 1. */
    private get base_scale(): number {
        return PictureCropper.WINDOW / Math.min(this.bitmap.width, this.bitmap.height);
    }

    private zoom_to(zoom: number): void {
        this.zoom = Math.min(PictureCropper.ZOOM_MAX, Math.max(PictureCropper.ZOOM_MIN, zoom));
        this.zoom_input.value = String(this.zoom);
        this.place();
    }

    private place(): void {
        const scale = this.base_scale * this.zoom;
        const width = this.bitmap.width * scale;
        const height = this.bitmap.height * scale;
        const limit_x = (width - PictureCropper.WINDOW) / 2;
        const limit_y = (height - PictureCropper.WINDOW) / 2;
        this.offset_x = Math.min(limit_x, Math.max(-limit_x, this.offset_x));
        this.offset_y = Math.min(limit_y, Math.max(-limit_y, this.offset_y));
        const center = PictureCropper.MARGIN + PictureCropper.WINDOW / 2;
        this.image.style.width = `${width}px`;
        this.image.style.height = `${height}px`;
        this.image.style.transform = `translate(${center - width / 2 + this.offset_x}px, ${center - height / 2 + this.offset_y}px)`;
    }

    private async png(): Promise<Uint8Array> {
        const scale = this.base_scale * this.zoom;
        const source_side = PictureCropper.WINDOW / scale;
        const source_x = this.bitmap.width / 2 - this.offset_x / scale - source_side / 2;
        const source_y = this.bitmap.height / 2 - this.offset_y / scale - source_side / 2;
        const canvas = document.createElement("canvas");
        canvas.width = PictureCropper.OUTPUT_SIDE;
        canvas.height = PictureCropper.OUTPUT_SIDE;
        const context = canvas.getContext("2d");
        if (context === null) {
            throw new Error("the browser cannot draw a picture");
        }
        context.imageSmoothingQuality = "high";
        context.drawImage(
            /* image */ this.bitmap,
            /* sx */ source_x,
            /* sy */ source_y,
            /* sw */ source_side,
            /* sh */ source_side,
            /* dx */ 0,
            /* dy */ 0,
            /* dw */ PictureCropper.OUTPUT_SIDE,
            /* dh */ PictureCropper.OUTPUT_SIDE,
        );
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
        if (blob === null) {
            throw new Error("the browser cannot write a PNG");
        }
        return new Uint8Array(await blob.arrayBuffer());
    }
}
