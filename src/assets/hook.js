// Injected at document start into every frame of the meeting tab (window.__attendee_config is prepended).
// Records every remote audio track as 16 kHz mono PCM tagged by track id, samples each audio receiver's
// contributing and synchronization sources, optionally reads per-frame metadata through an
// RTCRtpScriptTransform, taps Web Audio output (for clients that do not play through WebRTC tracks), and
// observes the DOM for participant tiles, speaking indicators, captions and the roster.
(() => {
    if (window.__attendee_hook) {
        return;
    }
    const CONFIG = window.__attendee_config || {};
    const BINDING = "__attendee_emit";
    const SOURCE_POLL_MS = CONFIG.source_poll_ms || 50;
    const DOM_POLL_MS = CONFIG.dom_poll_ms || 250;
    const DOM_FULL_EVERY = 40;
    const TARGET_RATE = 16000;
    const CHUNK_FRAMES = 1600;
    const MAX_TILE_ELEMENTS = 300;
    const FRAME_ID = Math.random().toString(36).slice(2, 8);
    const IS_TOP = window === window.top;
    const NativePeerConnection = window.RTCPeerConnection;
    const set_peer_connections = new Set();
    const map_recorders = new Map();
    let peer_connection_count = 0;
    let output_tap_count = 0;
    let audio_context;
    let worklet_ready;

    const WORKLET_SOURCE = `
class AttendeeTap extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.ratio = sampleRate / ${TARGET_RATE};
        this.buffer = new Float32Array(${CHUNK_FRAMES});
        this.filled = 0;
        this.first_frame = -1;
        this.position = 0;
        this.input_frames = 0;
    }
    push(value, frame) {
        if (this.filled === 0) this.first_frame = frame;
        this.buffer[this.filled++] = value;
        if (this.filled === this.buffer.length) {
            this.port.postMessage({ pcm: this.buffer, first_frame: this.first_frame });
            this.buffer = new Float32Array(${CHUNK_FRAMES});
            this.filled = 0;
        }
    }
    process(inputs) {
        const input = inputs[0];
        const length = input && input[0] ? input[0].length : 128;
        for (let i = 0; i < length; i++) {
            let value = 0;
            if (input && input.length) {
                for (let c = 0; c < input.length; c++) value += input[c][i];
                value /= input.length;
            }
            if (this.ratio === 1) {
                this.push(value, currentFrame + i);
            } else {
                this.acc = (this.acc || 0) + value;
                this.acc_count = (this.acc_count || 0) + 1;
                while (this.position <= this.input_frames + i) {
                    this.push(this.acc / (this.acc_count || 1), Math.round((currentFrame + i) / this.ratio));
                    this.acc = 0;
                    this.acc_count = 0;
                    this.position += this.ratio;
                }
            }
        }
        this.input_frames += length;
        return true;
    }
}
registerProcessor("attendee-tap", AttendeeTap);`;

    const emit = (type, payload) => {
        const binding = window[BINDING];
        if (typeof binding !== "function") {
            return;
        }
        try {
            binding(JSON.stringify({ type, frame: FRAME_ID, now: performance.now(), wall: Date.now(), origin: performance.timeOrigin, ...payload }));
        } catch (err) {
            // A payload that cannot be serialized is dropped.
        }
    };

    const worklet_url = () => URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "text/javascript" }));

    const ensure_context = async () => {
        if (!audio_context) {
            audio_context = new AudioContext({ sampleRate: TARGET_RATE });
            audio_context.__attendee_own = true;
            worklet_ready = audio_context.audioWorklet.addModule(worklet_url());
            emit("context", { sample_rate: audio_context.sampleRate, state: audio_context.state });
        }
        await worklet_ready;
        if (audio_context.state !== "running") {
            await audio_context.resume().catch(() => {});
        }
        return audio_context;
    };

    const to_base64 = (float_samples) => {
        const int_samples = new Int16Array(float_samples.length);
        for (let i = 0; i < float_samples.length; i++) {
            const sample = Math.max(-1, Math.min(1, float_samples[i]));
            int_samples[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        }
        const bytes = new Uint8Array(int_samples.buffer);
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(binary);
    };

    const attach_tap = (context, source_node, key, extra) => {
        const node = new AudioWorkletNode(context, "attendee-tap", { channelCount: 1, channelCountMode: "explicit" });
        node.port.onmessage = (event) => {
            const stamp = context.getOutputTimestamp();
            emit("pcm", {
                track: key,
                first_frame: event.data.first_frame,
                context_time: stamp.contextTime,
                performance_time: stamp.performanceTime,
                context_rate: context.sampleRate,
                pcm: to_base64(event.data.pcm),
                ...extra,
            });
        };
        source_node.connect(node);
        return node;
    };

    const record_track = async (pc_id, track, mid) => {
        if (map_recorders.has(track.id)) {
            return;
        }
        map_recorders.set(track.id, null);
        const context = await ensure_context();
        const stream = new MediaStream([track]);
        const sink = new Audio();
        sink.__attendee_sink = true;
        sink.muted = true;
        sink.srcObject = stream;
        sink.play().catch(() => {});
        const source = context.createMediaStreamSource(stream);
        const node = attach_tap(context, source, track.id, { pc: pc_id, mid });
        map_recorders.set(track.id, { source, node, sink });
        emit("recording", { pc: pc_id, track: track.id, mid });
        track.addEventListener("ended", () => {
            source.disconnect();
            node.disconnect();
            map_recorders.delete(track.id);
            emit("track_ended", { pc: pc_id, track: track.id });
        });
    };

    const FRAME_WORKER_SOURCE = `
let count = 0;
let last_key = "";
onrtctransform = (event) => {
    const { readable, writable } = event.transformer;
    const track = event.transformer.options.track;
    postMessage({ track, started: true });
    readable.pipeThrough(new TransformStream({
        transform(frame, controller) {
            try {
                const meta = frame.getMetadata();
                const key = (meta.contributingSources || []).join(",");
                if (key !== last_key || count % 50 === 0) {
                    postMessage({ track, ssrc: meta.synchronizationSource, csrc: meta.contributingSources, rtp: meta.rtpTimestamp, seq: meta.sequenceNumber, receive: meta.receiveTime, count });
                    last_key = key;
                }
            } catch (err) {
                if (count < 3) postMessage({ track, error: String(err) });
            }
            count++;
            controller.enqueue(frame);
        }
    })).pipeTo(writable);
};`;

    const install_frame_transform = (pc, receiver, track_id) => {
        const mode = CONFIG.frame_meta || "auto";
        if (mode === "off" || typeof RTCRtpScriptTransform !== "function") {
            emit("frame_meta", { track: track_id, installed: false, reason: mode === "off" ? "off" : "unsupported" });
            return;
        }
        const install = () => {
            if (mode === "auto") {
                if (pc.__attendee_insertable) {
                    emit("frame_meta", { track: track_id, installed: false, reason: "page uses encodedInsertableStreams" });
                    return;
                }
                if (receiver.transform || receiver.__attendee_page_streams) {
                    emit("frame_meta", { track: track_id, installed: false, reason: "page already transforms this receiver" });
                    return;
                }
            }
            try {
                const worker = new Worker(URL.createObjectURL(new Blob([FRAME_WORKER_SOURCE], { type: "text/javascript" })));
                worker.onmessage = (message) => emit(message.data.started ? "frame_meta_started" : "frame_meta_sample", message.data);
                worker.onerror = (error) => emit("error", { where: "frame_meta_worker", message: String(error.message || error) });
                const transform = new RTCRtpScriptTransform(worker, { track: track_id });
                receiver.__attendee_transform = transform;
                receiver.transform = transform;
                emit("frame_meta", { track: track_id, installed: true });
            } catch (err) {
                emit("frame_meta", { track: track_id, installed: false, reason: String(err) });
            }
        };
        // A receiver transform set after the track event's own task never sees a frame (Chrome 158).
        install();
    };

    // Encoded audio the page reads itself (Meet decodes its own audio after createEncodedStreams, so the
    // receiver's track stays silent): record each frame's sources and size, and decode the Opus payload per
    // synchronization source into 16 kHz PCM placed by RTP timestamp. Frames pass on untouched.
    const ENCODED_FLUSH_MS = 250;
    const OPUS_RATE = 48000;
    const map_decoders = new Map();
    const DECODER_RESTARTS = 50;
    const make_decoder = (entry, ssrc) => {
        try {
            entry.decoder = new AudioDecoder({
                output: (audio) => {
                    // Chrome's decoder renumbers output timestamps contiguously, so DTX and loss gaps would
                    // vanish; each output belongs to the oldest pending input, which carries its RTP position.
                    const pending = entry.list_pending.shift();
                    try {
                        if (!pending) {
                            return;
                        }
                        const frames = audio.numberOfFrames;
                        const samples = new Float32Array(frames);
                        audio.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
                        const out = downsample(entry, samples, audio.sampleRate, pending.rtp_offset);
                        emit("pcm", {
                            track: `enc-${ssrc}`,
                            first_frame: Math.round(pending.rtp_offset * TARGET_RATE / OPUS_RATE),
                            context_time: Math.round(pending.rtp_offset * TARGET_RATE / OPUS_RATE) / TARGET_RATE,
                            performance_time: pending.arrival,
                            context_rate: TARGET_RATE,
                            encoded: true,
                            rtp: pending.rtp,
                            pcm: to_base64(out),
                        });
                    } finally {
                        audio.close();
                    }
                },
                error: (err) => {
                    // A decoder closes itself on any error; the next frame starts a fresh one.
                    const pending = entry.list_pending[0] || null;
                    entry.decoder = null;
                    entry.list_pending = [];
                    entry.next_offset = null;
                    entry.restarts++;
                    if (entry.restarts <= 10 || entry.restarts % 100 === 0) {
                        emit("error", { where: "encoded_decode", ssrc, message: String(err), restarts: entry.restarts, frame: pending && { rtp: pending.rtp, bytes: pending.bytes, toc: pending.toc } });
                    }
                },
            });
            entry.decoder.configure({ codec: "opus", sampleRate: OPUS_RATE, numberOfChannels: 1 });
        } catch (err) {
            entry.decoder = null;
            entry.failed = true;
            emit("error", { where: "encoded_decoder_create", ssrc, message: String(err) });
        }
    };
    const decoder_for = (ssrc) => {
        if (map_decoders.has(ssrc)) {
            const known = map_decoders.get(ssrc);
            if (!known.decoder && !known.failed && known.restarts <= DECODER_RESTARTS) {
                make_decoder(known, ssrc);
            }
            return known;
        }
        const entry = { decoder: null, rtp_base: null, list_pending: [], history: new Float32Array(0), failed: false, restarts: 0 };
        map_decoders.set(ssrc, entry);
        if (typeof AudioDecoder !== "function" || CONFIG.encoded_decode === false) {
            entry.failed = true;
            return entry;
        }
        make_decoder(entry, ssrc);
        return entry;
    };
    // Low-pass (windowed sinc at 7.2 kHz) then keep every third sample: 48 kHz Opus output to 16 kHz.
    const FIR_TAPS = 48;
    const FIR = (() => {
        const list_taps = new Float32Array(FIR_TAPS + 1);
        const cutoff = 7200 / OPUS_RATE;
        let sum = 0;
        for (let i = 0; i <= FIR_TAPS; i++) {
            const n = i - FIR_TAPS / 2;
            const sinc = n === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * n) / (Math.PI * n);
            const window_value = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / FIR_TAPS);
            list_taps[i] = sinc * window_value;
            sum += list_taps[i];
        }
        for (let i = 0; i <= FIR_TAPS; i++) list_taps[i] /= sum;
        return list_taps;
    })();
    const downsample = (entry, samples, rate, rtp_offset) => {
        const step = Math.round(rate / TARGET_RATE);
        const is_contiguous = entry.next_offset === rtp_offset;
        entry.next_offset = rtp_offset + samples.length * OPUS_RATE / rate;
        const history = is_contiguous ? entry.history : new Float32Array(FIR_TAPS);
        const joined = new Float32Array(history.length + samples.length);
        joined.set(history);
        joined.set(samples, history.length);
        const out = new Float32Array(Math.floor(samples.length / step));
        for (let i = 0; i < out.length; i++) {
            const center = history.length + i * step;
            let acc = 0;
            for (let k = 0; k <= FIR_TAPS; k++) {
                const index = center - FIR_TAPS + k;
                acc += (index >= 0 && index < joined.length ? joined[index] : 0) * FIR[k];
            }
            out[i] = acc;
        }
        entry.history = joined.slice(joined.length - FIR_TAPS);
        return out;
    };

    const tap_encoded_streams = (track_id, streams) => {
        let list_batch = [];
        let is_described = false;
        let written = 0;
        let observed = 0;
        const flush = () => {
            if (list_batch.length) {
                emit("encoded_frames", { track: track_id, observed, written, list_frames: list_batch });
                list_batch = [];
            }
        };
        const timer = setInterval(flush, ENCODED_FLUSH_MS);
        const observe = (frame) => {
            observed++;
            const meta = frame.getMetadata();
            const bytes = frame.data.byteLength;
            if (!is_described) {
                is_described = true;
                emit("encoded_meta", { track: track_id, list_keys: Object.keys(meta), meta: JSON.parse(JSON.stringify(meta)), bytes });
            }
            list_batch.push([Date.now(), meta.synchronizationSource, meta.contributingSources || [], bytes, meta.audioLevel === undefined ? null : meta.audioLevel, meta.rtpTimestamp]);
            const ssrc = meta.synchronizationSource;
            const entry = decoder_for(ssrc);
            if (entry.failed || !entry.decoder || entry.decoder.state !== "configured") {
                return;
            }
            if (entry.rtp_base === null) {
                entry.rtp_base = meta.rtpTimestamp;
            }
            const offset = (meta.rtpTimestamp - entry.rtp_base + 0x100000000) % 0x100000000;
            const timestamp = Math.round(offset * 1e6 / OPUS_RATE);
            const data = new Uint8Array(frame.data).slice();
            entry.list_pending.push({ rtp_offset: offset, rtp: meta.rtpTimestamp, arrival: performance.now(), bytes: data.length, toc: data.length ? data[0] : null });
            entry.decoder.decode(new EncodedAudioChunk({ type: "key", timestamp, data }));
        };
        const readable = streams.readable.pipeThrough(new TransformStream({
            transform(frame, controller) {
                try {
                    observe(frame);
                } catch (err) {
                    if (observed < 3) emit("error", { where: "encoded_observe", message: String(err) });
                }
                controller.enqueue(frame);
            },
            flush() {
                clearInterval(timer);
                flush();
            },
        }));
        const counter = new TransformStream({
            transform(frame, controller) {
                written++;
                controller.enqueue(frame);
            },
        });
        counter.readable.pipeTo(streams.writable).catch((err) => emit("error", { where: "encoded_writeback", message: String(err) }));
        emit("encoded_tap", { track: track_id });
        return { readable, writable: counter.writable };
    };

    // Watch for the page's own use of encoded transforms, so ours never fights it.
    const receiver_proto = window.RTCRtpReceiver && window.RTCRtpReceiver.prototype;
    if (receiver_proto) {
        const native_streams = receiver_proto.createEncodedStreams;
        if (native_streams) {
            receiver_proto.createEncodedStreams = function (...list_args) {
                this.__attendee_page_streams = true;
                emit("page_transform", { kind: "createEncodedStreams", track: this.track && this.track.id });
                if (this.__attendee_transform) {
                    try {
                        this.transform = null;
                    } catch (err) {}
                }
                const streams = native_streams.apply(this, list_args);
                if (CONFIG.encoded_tap === false || !this.track || this.track.kind !== "audio") {
                    return streams;
                }
                try {
                    return tap_encoded_streams(this.track.id, streams);
                } catch (err) {
                    emit("error", { where: "tap_encoded_streams", message: String(err) });
                    return streams;
                }
            };
        }
        const descriptor = Object.getOwnPropertyDescriptor(receiver_proto, "transform");
        if (descriptor && descriptor.set) {
            Object.defineProperty(receiver_proto, "transform", {
                configurable: true,
                enumerable: descriptor.enumerable,
                get() {
                    return descriptor.get.call(this);
                },
                set(value) {
                    if (value && this.__attendee_transform !== value) {
                        emit("page_transform", { kind: "transform", track: this.track && this.track.id });
                    }
                    descriptor.set.call(this, value);
                },
            });
        }
    }

    const poll_sources = () => {
        for (const pc of set_peer_connections) {
            if (pc.connectionState === "closed") {
                set_peer_connections.delete(pc);
                emit("pc_closed", { pc: pc.__attendee_id });
                continue;
            }
            const list_samples = [];
            for (const receiver of pc.getReceivers()) {
                if (!receiver.track || receiver.track.kind !== "audio") {
                    continue;
                }
                list_samples.push({
                    track: receiver.track.id,
                    csrc: receiver.getContributingSources(),
                    ssrc: receiver.getSynchronizationSources(),
                });
            }
            if (list_samples.length > 0) {
                emit("sources", { pc: pc.__attendee_id, list_samples });
            }
        }
    };

    const sdp_summary = (sdp) => (sdp || "").split(/\r?\n/).filter((line) => /^(m=|a=extmap|a=mid|a=msid|a=ssrc:\d+ msid|a=rtpmap:\d+ opus)/.test(line));

    if (NativePeerConnection) {
        class AttendeePeerConnection extends NativePeerConnection {
            constructor(...list_args) {
                super(...list_args);
                this.__attendee_id = `${FRAME_ID}-${++peer_connection_count}`;
                this.__attendee_insertable = Boolean(list_args[0] && list_args[0].encodedInsertableStreams);
                set_peer_connections.add(this);
                let config = null;
                try {
                    config = list_args[0] ? JSON.parse(JSON.stringify({ ...list_args[0], iceServers: undefined, certificates: undefined })) : null;
                } catch (err) {}
                emit("pc_created", { pc: this.__attendee_id, config });
                this.addEventListener("track", (event) => {
                    const mid = event.transceiver ? event.transceiver.mid : null;
                    emit("track", { pc: this.__attendee_id, track: event.track.id, kind: event.track.kind, mid, list_streams: event.streams.map((stream) => stream.id) });
                    if (event.track.kind === "audio") {
                        record_track(this.__attendee_id, event.track, mid).catch((err) => emit("error", { where: "record_track", message: String(err) }));
                        install_frame_transform(this, event.receiver, event.track.id);
                    }
                });
                this.addEventListener("connectionstatechange", () => emit("pc_state", { pc: this.__attendee_id, state: this.connectionState }));
            }
            async setRemoteDescription(description) {
                try {
                    emit("remote_sdp", { pc: this.__attendee_id, sdp_type: description && description.type, list_lines: sdp_summary(description && description.sdp) });
                } catch (err) {}
                return super.setRemoteDescription(description);
            }
        }
        window.RTCPeerConnection = AttendeePeerConnection;
        if (window.webkitRTCPeerConnection) {
            window.webkitRTCPeerConnection = AttendeePeerConnection;
        }
        setInterval(poll_sources, SOURCE_POLL_MS);
    }

    // Media element tap: an audio MediaStream the page plays through <audio>/<video> is recorded too.
    const media_proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
    const media_descriptor = media_proto && Object.getOwnPropertyDescriptor(media_proto, "srcObject");
    if (media_descriptor && media_descriptor.set && CONFIG.element_tap !== false) {
        Object.defineProperty(media_proto, "srcObject", {
            configurable: true,
            enumerable: media_descriptor.enumerable,
            get() {
                return media_descriptor.get.call(this);
            },
            set(value) {
                media_descriptor.set.call(this, value);
                try {
                    if (!this.__attendee_sink && value instanceof MediaStream) {
                        for (const track of value instanceof MediaStream ? value.getAudioTracks() : []) {
                            if (!map_recorders.has(track.id)) {
                                record_track("element", track, null).catch((err) => emit("error", { where: "element_tap", message: String(err) }));
                            }
                        }
                    }
                } catch (err) {}
            },
        });
    }

    // Web Audio output tap: whatever a page context sends to its speakers is recorded too.
    if (CONFIG.output_tap && window.AudioNode) {
        const native_connect = AudioNode.prototype.connect;
        const map_context_taps = new Map();
        const tap_for = (context) => {
            if (!map_context_taps.has(context)) {
                const key = `out-${FRAME_ID}-${++output_tap_count}`;
                const entry = { key, ready: null, mixer: null };
                entry.mixer = context.createGain();
                entry.ready = context.audioWorklet.addModule(worklet_url()).then(() => {
                    const node = new AudioWorkletNode(context, "attendee-tap", { channelCount: 1, channelCountMode: "explicit" });
                    node.port.onmessage = (event) => {
                        const stamp = context.getOutputTimestamp();
                        emit("pcm", {
                            track: key,
                            first_frame: event.data.first_frame,
                            context_time: stamp.contextTime,
                            performance_time: stamp.performanceTime,
                            context_rate: TARGET_RATE,
                            output_tap: true,
                            pcm: to_base64(event.data.pcm),
                        });
                    };
                    native_connect.call(entry.mixer, node);
                    emit("output_tap", { track: key, sample_rate: context.sampleRate });
                }).catch((err) => emit("error", { where: "output_tap", message: String(err) }));
                map_context_taps.set(context, entry);
            }
            return map_context_taps.get(context);
        };
        AudioNode.prototype.connect = function (destination, ...list_rest) {
            const result = native_connect.call(this, destination, ...list_rest);
            try {
                if (destination instanceof AudioDestinationNode && !this.context.__attendee_own && !(this.context instanceof OfflineAudioContext)) {
                    native_connect.call(this, tap_for(this.context).mixer);
                }
            } catch (err) {
                emit("error", { where: "output_tap_connect", message: String(err) });
            }
            return result;
        };
    }

    // DOM observer: tiles (with class tokens, for finding the speaking indicator later), speaking names,
    // captions and roster. Selectors come from the runner's selectors.json.
    const DOM = CONFIG.dom || {};
    const first_matches = (root, list_selectors) => {
        for (const selector of list_selectors || []) {
            try {
                const list_found = Array.from(root.querySelectorAll(selector));
                if (list_found.length) {
                    return list_found;
                }
            } catch (err) {}
        }
        return [];
    };
    const clean = (text) => (text || "").replace(/\s+/g, " ").trim();
    const tile_tokens = (tile) => {
        const set_tokens = new Set();
        const list_elements = [tile, ...Array.from(tile.querySelectorAll("*")).slice(0, MAX_TILE_ELEMENTS)];
        for (const element of list_elements) {
            for (const token of element.classList || []) {
                set_tokens.add(token);
            }
            for (const name of element.getAttributeNames ? element.getAttributeNames() : []) {
                if (name.startsWith("data-") && name !== "data-participant-id" && element.getAttribute(name).length < 16) {
                    set_tokens.add(`${name}=${element.getAttribute(name)}`);
                }
            }
        }
        return set_tokens;
    };
    // Only the attendee's own tile carries controls such as "Backgrounds and effects".
    const is_self_tile = (tile) => (DOM.self_marker || []).some((selector) => {
        try {
            return Boolean(tile.querySelector(selector));
        } catch (err) {
            return false;
        }
    });
    const tile_name = (tile) => {
        const list_names = first_matches(tile, DOM.tile_name)
            .filter((element) => !/material|icon/i.test(element.className || ""))
            .map((element) => clean(element.innerText || element.textContent))
            .filter((text) => text && text.length < 60 && !/^[a-z]+(_[a-z]+)+$/.test(text));
        if (list_names.length) {
            return list_names[0];
        }
        return clean(tile.getAttribute("aria-label") || (tile.innerText || "").split("\n")[0]).slice(0, 60);
    };
    const tile_id = (tile, index) => {
        for (const attribute of DOM.tile_id_attrs || []) {
            if (tile.getAttribute(attribute)) {
                return tile.getAttribute(attribute);
            }
        }
        return `index-${index}`;
    };
    const map_tile_state = new Map();
    let dom_tick = 0;
    let last_speaking = "";
    let last_captions = "";
    let last_roster = "";
    const observe_dom = () => {
        if (!document.body) {
            return;
        }
        dom_tick++;
        const is_full = dom_tick % DOM_FULL_EVERY === 1;
        const list_tiles = first_matches(document, DOM.tile);
        const list_changes = [];
        const set_seen = new Set();
        list_tiles.forEach((tile, index) => {
            const id = tile_id(tile, index);
            set_seen.add(id);
            const set_tokens = tile_tokens(tile);
            const name = tile_name(tile);
            const previous = map_tile_state.get(id);
            if (is_full || !previous) {
                list_changes.push({ id, name, is_self: is_self_tile(tile), tokens: Array.from(set_tokens) });
            } else {
                const list_added = Array.from(set_tokens).filter((token) => !previous.set_tokens.has(token));
                const list_removed = Array.from(previous.set_tokens).filter((token) => !set_tokens.has(token));
                if (list_added.length || list_removed.length || previous.name !== name) {
                    list_changes.push({ id, name, add: list_added, remove: list_removed });
                }
            }
            map_tile_state.set(id, { set_tokens, name });
        });
        for (const id of Array.from(map_tile_state.keys())) {
            if (!set_seen.has(id)) {
                map_tile_state.delete(id);
                list_changes.push({ id, gone: true });
            }
        }
        if (list_changes.length) {
            emit("tiles", { full: is_full, list_tiles: list_changes });
        }
        const list_speaking = [];
        for (const tile of list_tiles) {
            if ((DOM.speaking || []).some((selector) => {
                try {
                    return tile.matches(selector) || tile.querySelector(selector);
                } catch (err) {
                    return false;
                }
            })) {
                list_speaking.push(tile_name(tile));
            }
        }
        const list_active = first_matches(document, DOM.active_speaker_name).map((element) => clean(element.innerText || element.textContent)).filter(Boolean);
        const speaking_key = JSON.stringify([list_speaking, list_active]);
        if (speaking_key !== last_speaking) {
            last_speaking = speaking_key;
            emit("speaking", { list_speaking, list_active });
        }
        const list_regions = first_matches(document, DOM.captions_region);
        if (list_regions.length) {
            const list_blocks = [];
            for (const region of list_regions) {
                const list_children = first_matches(region, DOM.caption_block);
                for (const block of list_children.length ? list_children : Array.from(region.children)) {
                    const list_lines = (block.innerText || "").split("\n").map(clean).filter(Boolean);
                    if (list_lines.length) {
                        list_blocks.push(list_lines);
                    }
                }
            }
            const captions_key = JSON.stringify(list_blocks);
            if (captions_key !== last_captions) {
                last_captions = captions_key;
                emit("captions", { list_blocks });
            }
        }
        const list_roster = first_matches(document, DOM.roster_name).map((element) => clean(element.innerText || element.textContent)).filter(Boolean);
        const roster_key = JSON.stringify(list_roster);
        if (list_roster.length && roster_key !== last_roster) {
            last_roster = roster_key;
            emit("roster", { list_roster });
        }
    };
    if (CONFIG.dom) {
        setInterval(() => {
            try {
                observe_dom();
            } catch (err) {
                emit("error", { where: "observe_dom", message: String(err) });
            }
        }, DOM_POLL_MS);
    }

    window.__attendee_hook = { set_peer_connections, map_recorders };
    emit("hook_installed", { href: location.href, is_top: IS_TOP });
})();
