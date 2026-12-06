/** A rectangle in the frame, y pointing down. */
export interface FrameRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Where the parts of the secretary's camera frame go. */
export interface FrameLayout {
    frame: FrameRect;
    /** What every crop keeps: the centre square, inset. */
    safe_area: FrameRect;
    /** The disc holding the picture or the initials. */
    portrait: FrameRect;
    /** The footer's band. */
    band: FrameRect;
    /** RollRook's mark, in the band. */
    mark: FrameRect;
    /** The footer's words, in the band. */
    caption: FrameRect;
}

/** A picture to draw, with its size. */
export interface FramePicture {
    image: CanvasImageSource;
    width: number;
    height: number;
}

/**
 * RollRook's roll mark, two Rs, the second standing behind the first's
 * right with a gap cut around it: drawn from the same geometry as the app's
 * `BrandMark`, in a 93 × 100 box.
 */
export class RollMark {
    static readonly WIDTH = 93;
    static readonly HEIGHT = 100;
    static readonly FIRST_X = 4;
    static readonly SECOND_X = 36;
    static readonly GAP = 7;
    /** The second R's colour, the mark's own. */
    static readonly ACCENT = "rgb(227, 154, 45)";

    private static readonly BOWL_X = 28;
    private static readonly BOWL_Y = 31;
    private static readonly BOWL_RADIUS = 17;
    private static readonly COUNTER_RADIUS = 5.5;
    private static readonly LEG_SLOPE = 18.5 / 38;
    private static readonly FOOT_RIGHT_X = 53;
    private static readonly FOOT_LEFT_X = 38.5;
    private static readonly FOOT_Y = 86;
    private static readonly LEG_TOP_Y = 48;

    /**
     * One R as SVG path data, its stem's left edge at `x`: the stem, and the
     * bowl running on into the leg, its counter wound the other way.
     *
     * @param x - where its stem starts
     * @returns the path data
     */
    static glyph(x: number): string {
        const center_x = RollMark.BOWL_X + x;
        const center_y = RollMark.BOWL_Y;
        const joint = RollMark.leg_joint();
        const joint_x = joint.x + x;
        const foot_left_x = RollMark.FOOT_LEFT_X + x;
        const leg_top_x = RollMark.FOOT_LEFT_X - RollMark.LEG_SLOPE * (RollMark.FOOT_Y - RollMark.LEG_TOP_Y) + x;
        const sweep_degrees = (Math.atan2(joint.y - center_y, joint.x - RollMark.BOWL_X) + Math.PI / 2) * 180 / Math.PI;
        const is_large = sweep_degrees > 180 ? 1 : 0;
        const stem_right = 14 + x;
        return [
            `M${x} 14H${stem_right}V86H${x}Z`,
            `M${stem_right} 14H${center_x}`,
            `A${RollMark.BOWL_RADIUS} ${RollMark.BOWL_RADIUS} 0 ${is_large} 1 ${joint_x} ${joint.y}`,
            `L${RollMark.FOOT_RIGHT_X + x} ${RollMark.FOOT_Y}H${foot_left_x}L${leg_top_x} ${RollMark.LEG_TOP_Y}H${stem_right}Z`,
            `M${stem_right} 25.5V36.5H${center_x}`,
            `A${RollMark.COUNTER_RADIUS} ${RollMark.COUNTER_RADIUS} 0 0 0 ${center_x} 25.5Z`,
        ].join("");
    }

    /**
     * Draw the mark as large as fits a rectangle, centred in it.
     *
     * @param context - a canvas context, y pointing down
     * @param rect - where it fits
     * @param ink - the first R's colour
     * @param accent - the second R's colour
     */
    static draw(context: CanvasRenderingContext2D, rect: FrameRect, ink: string, accent: string): void {
        const scale = Math.min(rect.width / RollMark.WIDTH, rect.height / RollMark.HEIGHT);
        const left = rect.x + rect.width / 2 - RollMark.WIDTH * scale / 2;
        const top = rect.y + rect.height / 2 - RollMark.HEIGHT * scale / 2;
        const layer = document.createElement("canvas");
        layer.width = Math.ceil(RollMark.WIDTH * scale) + 2;
        layer.height = Math.ceil(RollMark.HEIGHT * scale) + 2;
        const layer_context = layer.getContext("2d");
        if (layer_context === null) {
            return;
        }
        layer_context.scale(scale, scale);
        const first = new Path2D(RollMark.glyph(RollMark.FIRST_X));
        const second = new Path2D(RollMark.glyph(RollMark.SECOND_X));
        layer_context.fillStyle = ink;
        layer_context.fill(first, "nonzero");
        layer_context.globalCompositeOperation = "destination-out";
        layer_context.lineWidth = RollMark.GAP;
        layer_context.lineJoin = "round";
        layer_context.fill(second, "nonzero");
        layer_context.stroke(second);
        layer_context.globalCompositeOperation = "source-over";
        layer_context.fillStyle = accent;
        layer_context.fill(second, "nonzero");
        context.drawImage(layer, left, top);
    }

    /** Where the leg's outer edge, running up from the foot at its slope, meets the bowl. */
    private static leg_joint(): { x: number; y: number } {
        const slope = RollMark.LEG_SLOPE;
        const offset = RollMark.FOOT_RIGHT_X - slope * RollMark.FOOT_Y - RollMark.BOWL_X;
        const a = slope * slope + 1;
        const b = 2 * offset * slope - 2 * RollMark.BOWL_Y;
        const c = offset * offset + RollMark.BOWL_Y * RollMark.BOWL_Y - RollMark.BOWL_RADIUS * RollMark.BOWL_RADIUS;
        const y = (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a);
        return { x: RollMark.FOOT_RIGHT_X - slope * (RollMark.FOOT_Y - y), y };
    }
}

/**
 * The secretary's camera frame, 1280 × 720, as meetings are sent it: its
 * picture in a disc over a blurred, darkened copy, or its initials on an
 * ink disc, and under it a soft dark band with the roll mark and "Powered by
 * RollRook". Every part stays in the centre square inset by 8%, which the
 * crops meetings make of a 16:9 camera keep.
 */
export class CameraFrame {
    static readonly WIDTH = 1280;
    static readonly HEIGHT = 720;
    static readonly POWERED_TEXT = "Powered by ";
    static readonly BRAND_TEXT = "RollRook";
    static readonly SAFE_INSET_SHARE = 0.08;
    static readonly PORTRAIT_DIAMETER = 330;
    static readonly PORTRAIT_CENTER_Y = 296;
    static readonly BAND_HEIGHT = 88;
    static readonly BAND_BOTTOM_GAP = 4;
    static readonly BAND_PADDING = 34;
    static readonly MARK_HEIGHT = 44;
    static readonly MARK_GAP = 16;
    static readonly CAPTION_SIZE = 34;

    private static readonly FONT_FAMILY = `-apple-system, BlinkMacSystemFont, "SF Pro Display", "Helvetica Neue", sans-serif`;
    private static readonly INITIALS_SHARE = 0.38;
    private static readonly BLUR_RADIUS = 48;
    private static readonly BLUR_SIDE = 20;
    private static readonly GROUND_SATURATION = 0.55;
    private static readonly PICTURE_DIM = "rgba(0, 0, 0, 0.56)";
    private static readonly GROUND_TOP = "rgb(37, 36, 41)";
    private static readonly GROUND_BOTTOM = "rgb(20, 19, 23)";
    private static readonly GLOW = "rgba(255, 250, 242, 0.07)";
    private static readonly GLOW_CLEAR = "rgba(255, 250, 242, 0)";
    private static readonly GLOW_REACH = 1.1;
    private static readonly DISC = "rgb(60, 59, 65)";
    private static readonly DISC_RING = "rgba(255, 255, 255, 0.14)";
    private static readonly LETTERS = "rgb(255, 255, 255)";
    private static readonly WARM_WHITE = "rgb(246, 239, 227)";
    private static readonly WARM_WHITE_SOFT = "rgba(246, 239, 227, 0.78)";
    private static readonly BAND_FILL = "rgba(10, 9, 11, 0.46)";
    private static readonly BAND_EDGE = "rgba(255, 255, 255, 0.07)";

    /**
     * Lay the frame out around a caption of a width.
     *
     * @param caption_width - how wide the footer's words are drawn
     * @returns the layout
     */
    static layout(caption_width: number): FrameLayout {
        const width = CameraFrame.WIDTH;
        const height = CameraFrame.HEIGHT;
        const square_side = Math.min(width, height);
        const inset = square_side * CameraFrame.SAFE_INSET_SHARE;
        const safe_area = {
            x: (width - square_side) / 2 + inset,
            y: (height - square_side) / 2 + inset,
            width: square_side - inset * 2,
            height: square_side - inset * 2,
        };
        const diameter = CameraFrame.PORTRAIT_DIAMETER;
        const portrait = {
            x: width / 2 - diameter / 2,
            y: CameraFrame.PORTRAIT_CENTER_Y - diameter / 2,
            width: diameter,
            height: diameter,
        };
        const mark_width = CameraFrame.MARK_HEIGHT * RollMark.WIDTH / RollMark.HEIGHT;
        const band_width = CameraFrame.BAND_PADDING * 2 + mark_width + CameraFrame.MARK_GAP + caption_width;
        const band = {
            x: width / 2 - band_width / 2,
            y: safe_area.y + safe_area.height - CameraFrame.BAND_BOTTOM_GAP - CameraFrame.BAND_HEIGHT,
            width: band_width,
            height: CameraFrame.BAND_HEIGHT,
        };
        const mark = {
            x: band.x + CameraFrame.BAND_PADDING,
            y: band.y + band.height / 2 - CameraFrame.MARK_HEIGHT / 2,
            width: mark_width,
            height: CameraFrame.MARK_HEIGHT,
        };
        const caption = {
            x: mark.x + mark.width + CameraFrame.MARK_GAP,
            y: band.y + band.height / 2 - CameraFrame.CAPTION_SIZE / 2,
            width: caption_width,
            height: CameraFrame.CAPTION_SIZE,
        };
        return {
            frame: { x: 0, y: 0, width, height },
            safe_area,
            portrait,
            band,
            mark,
            caption,
        };
    }

    /**
     * Draw the frame on a canvas, sizing it to the frame.
     *
     * @param canvas - the canvas
     * @param initials - the secretary's initials, drawn when it has no picture
     * @param picture - the picture the user chose, square
     */
    static draw(canvas: HTMLCanvasElement, initials: string, picture: FramePicture | undefined): void {
        canvas.width = CameraFrame.WIDTH;
        canvas.height = CameraFrame.HEIGHT;
        const context = canvas.getContext("2d");
        if (context === null) {
            return;
        }
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        const layout = CameraFrame.layout(Math.ceil(CameraFrame.caption_width(context)));
        if (picture === undefined) {
            CameraFrame.draw_ink_ground(context, layout);
            CameraFrame.draw_initials(context, layout, initials);
        } else {
            CameraFrame.draw_blurred_ground(context, layout, picture);
            CameraFrame.draw_portrait(context, layout, picture);
        }
        CameraFrame.draw_footer(context, layout);
    }

    /**
     * @param canvas - a drawn canvas
     * @returns its picture as PNG bytes
     */
    static async png(canvas: HTMLCanvasElement): Promise<Uint8Array> {
        const blob = await new Promise<Blob | null>((resolve: (blob: Blob | null) => void) => canvas.toBlob(resolve, "image/png"));
        if (blob === null) {
            throw new Error("the camera frame could not be encoded");
        }
        return new Uint8Array(await blob.arrayBuffer());
    }

    private static font(weight: number, size: number): string {
        return `${weight} ${size}px ${CameraFrame.FONT_FAMILY}`;
    }

    private static caption_width(context: CanvasRenderingContext2D): number {
        context.font = CameraFrame.font(400, CameraFrame.CAPTION_SIZE);
        const powered = context.measureText(CameraFrame.POWERED_TEXT).width;
        context.font = CameraFrame.font(700, CameraFrame.CAPTION_SIZE);
        return powered + context.measureText(CameraFrame.BRAND_TEXT).width;
    }

    private static center(rect: FrameRect): { x: number; y: number } {
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }

    private static draw_ink_ground(context: CanvasRenderingContext2D, layout: FrameLayout): void {
        const gradient = context.createLinearGradient(0, 0, 0, layout.frame.height);
        gradient.addColorStop(0, CameraFrame.GROUND_TOP);
        gradient.addColorStop(1, CameraFrame.GROUND_BOTTOM);
        context.fillStyle = gradient;
        context.fillRect(0, 0, layout.frame.width, layout.frame.height);
        const center = CameraFrame.center(layout.portrait);
        const radius = layout.portrait.width / 2;
        const halo = context.createRadialGradient(center.x, center.y, radius, center.x, center.y, layout.portrait.width * CameraFrame.GLOW_REACH);
        halo.addColorStop(0, CameraFrame.GLOW);
        halo.addColorStop(1, CameraFrame.GLOW_CLEAR);
        context.fillStyle = halo;
        context.fillRect(0, 0, layout.frame.width, layout.frame.height);
    }

    private static draw_blurred_ground(context: CanvasRenderingContext2D, layout: FrameLayout, picture: FramePicture): void {
        const scale = Math.max(layout.frame.width / picture.width, layout.frame.height / picture.height);
        const shown_width = picture.width * scale;
        const shown_height = picture.height * scale;
        const left = layout.frame.width / 2 - shown_width / 2;
        const top = layout.frame.height / 2 - shown_height / 2;
        if ("filter" in context) {
            const bleed = CameraFrame.BLUR_RADIUS * 3;
            context.save();
            context.filter = `blur(${CameraFrame.BLUR_RADIUS}px) saturate(${CameraFrame.GROUND_SATURATION})`;
            context.drawImage(picture.image, left - bleed, top - bleed, shown_width + bleed * 2, shown_height + bleed * 2);
            context.restore();
        } else {
            CameraFrame.draw_coarse_blur(context, picture, { x: left, y: top, width: shown_width, height: shown_height });
        }
        context.fillStyle = CameraFrame.PICTURE_DIM;
        context.fillRect(0, 0, layout.frame.width, layout.frame.height);
    }

    /** A blur for engines without canvas filters: the picture shrunk, desaturated and stretched back. */
    private static draw_coarse_blur(context: CanvasRenderingContext2D, picture: FramePicture, rect: FrameRect): void {
        const small = document.createElement("canvas");
        const ratio = picture.width / picture.height;
        small.width = Math.max(1, Math.round(ratio >= 1 ? CameraFrame.BLUR_SIDE * ratio : CameraFrame.BLUR_SIDE));
        small.height = Math.max(1, Math.round(ratio >= 1 ? CameraFrame.BLUR_SIDE : CameraFrame.BLUR_SIDE / ratio));
        const small_context = small.getContext("2d", { willReadFrequently: true });
        if (small_context === null) {
            return;
        }
        small_context.imageSmoothingQuality = "high";
        small_context.drawImage(picture.image, 0, 0, small.width, small.height);
        CameraFrame.desaturate(small_context, small.width, small.height);
        context.drawImage(small, rect.x, rect.y, rect.width, rect.height);
    }

    private static desaturate(context: CanvasRenderingContext2D, width: number, height: number): void {
        const pixels = context.getImageData(0, 0, width, height);
        const data = pixels.data;
        for (let index = 0; index < data.length; index += 4) {
            const red = data[index] ?? 0;
            const green = data[index + 1] ?? 0;
            const blue = data[index + 2] ?? 0;
            const gray = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
            data[index] = gray + (red - gray) * CameraFrame.GROUND_SATURATION;
            data[index + 1] = gray + (green - gray) * CameraFrame.GROUND_SATURATION;
            data[index + 2] = gray + (blue - gray) * CameraFrame.GROUND_SATURATION;
        }
        context.putImageData(pixels, 0, 0);
    }

    private static disc_path(layout: FrameLayout, inset: number): Path2D {
        const center = CameraFrame.center(layout.portrait);
        const path = new Path2D();
        path.arc(center.x, center.y, layout.portrait.width / 2 - inset, 0, Math.PI * 2);
        return path;
    }

    private static draw_portrait(context: CanvasRenderingContext2D, layout: FrameLayout, picture: FramePicture): void {
        context.save();
        context.clip(CameraFrame.disc_path(layout, 0));
        const portrait = layout.portrait;
        const scale = Math.max(portrait.width / picture.width, portrait.height / picture.height);
        const shown_width = picture.width * scale;
        const shown_height = picture.height * scale;
        context.drawImage(
            /* image */ picture.image,
            /* dx */ portrait.x + portrait.width / 2 - shown_width / 2,
            /* dy */ portrait.y + portrait.height / 2 - shown_height / 2,
            /* dw */ shown_width,
            /* dh */ shown_height,
        );
        context.restore();
        CameraFrame.stroke_ring(context, layout);
    }

    private static draw_initials(context: CanvasRenderingContext2D, layout: FrameLayout, initials: string): void {
        context.fillStyle = CameraFrame.DISC;
        context.fill(CameraFrame.disc_path(layout, 0));
        CameraFrame.stroke_ring(context, layout);
        context.font = CameraFrame.font(700, layout.portrait.width * CameraFrame.INITIALS_SHARE);
        context.fillStyle = CameraFrame.LETTERS;
        context.textAlign = "left";
        context.textBaseline = "alphabetic";
        const metrics = context.measureText(initials);
        const center = CameraFrame.center(layout.portrait);
        const glyph_width = metrics.actualBoundingBoxRight + metrics.actualBoundingBoxLeft;
        const glyph_height = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent;
        context.fillText(
            initials,
            center.x - glyph_width / 2 + metrics.actualBoundingBoxLeft,
            center.y + glyph_height / 2 - metrics.actualBoundingBoxDescent,
        );
    }

    private static stroke_ring(context: CanvasRenderingContext2D, layout: FrameLayout): void {
        context.strokeStyle = CameraFrame.DISC_RING;
        context.lineWidth = 2;
        context.stroke(CameraFrame.disc_path(layout, 1));
    }

    private static draw_footer(context: CanvasRenderingContext2D, layout: FrameLayout): void {
        const band = layout.band;
        const radius = band.height / 2;
        context.beginPath();
        context.roundRect(band.x, band.y, band.width, band.height, radius);
        context.fillStyle = CameraFrame.BAND_FILL;
        context.fill();
        context.beginPath();
        context.roundRect(band.x + 0.5, band.y + 0.5, band.width - 1, band.height - 1, radius - 0.5);
        context.strokeStyle = CameraFrame.BAND_EDGE;
        context.lineWidth = 1;
        context.stroke();
        RollMark.draw(context, layout.mark, CameraFrame.WARM_WHITE, RollMark.ACCENT);
        context.textAlign = "left";
        context.textBaseline = "alphabetic";
        context.font = CameraFrame.font(700, CameraFrame.CAPTION_SIZE);
        const metrics = context.measureText(`${CameraFrame.POWERED_TEXT}${CameraFrame.BRAND_TEXT}`);
        const baseline = band.y + band.height / 2 + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2;
        context.font = CameraFrame.font(400, CameraFrame.CAPTION_SIZE);
        context.fillStyle = CameraFrame.WARM_WHITE_SOFT;
        context.fillText(CameraFrame.POWERED_TEXT, layout.caption.x, baseline);
        const powered_width = context.measureText(CameraFrame.POWERED_TEXT).width;
        context.font = CameraFrame.font(700, CameraFrame.CAPTION_SIZE);
        context.fillStyle = CameraFrame.WARM_WHITE;
        context.fillText(CameraFrame.BRAND_TEXT, layout.caption.x + powered_width, baseline);
    }
}
