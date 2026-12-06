/**
 * A 16-bit mono WAV file of 16 kHz samples, as the speech models read.
 */
export class WaveFile {
    static readonly SAMPLE_RATE = 16_000;
    static readonly HEADER_BYTES = 44;
    private static readonly FULL_SCALE = 32_767;
    private static readonly FORMAT_CHUNK_BYTES = 16;
    private static readonly PCM_FORMAT = 1;
    private static readonly CHANNELS = 1;
    private static readonly BYTES_PER_SAMPLE = 2;
    private static readonly BITS_PER_SAMPLE = 16;

    /**
     * @param list_samples - samples from -1 to 1, clipped beyond
     * @returns the file's bytes
     */
    static bytes(list_samples: Float32Array): Uint8Array {
        const data_bytes = list_samples.length * WaveFile.BYTES_PER_SAMPLE;
        const bytes = new Uint8Array(WaveFile.HEADER_BYTES + data_bytes);
        const view = new DataView(bytes.buffer);
        WaveFile.ascii(view, 0, "RIFF");
        view.setUint32(4, 36 + data_bytes, true);
        WaveFile.ascii(view, 8, "WAVEfmt ");
        view.setUint32(16, WaveFile.FORMAT_CHUNK_BYTES, true);
        view.setUint16(20, WaveFile.PCM_FORMAT, true);
        view.setUint16(22, WaveFile.CHANNELS, true);
        view.setUint32(24, WaveFile.SAMPLE_RATE, true);
        view.setUint32(28, WaveFile.SAMPLE_RATE * WaveFile.BYTES_PER_SAMPLE, true);
        view.setUint16(32, WaveFile.BYTES_PER_SAMPLE, true);
        view.setUint16(34, WaveFile.BITS_PER_SAMPLE, true);
        WaveFile.ascii(view, 36, "data");
        view.setUint32(40, data_bytes, true);
        for (let index = 0; index < list_samples.length; index += 1) {
            const sample = Math.max(-1, Math.min(1, list_samples[index] ?? 0));
            view.setInt16(WaveFile.HEADER_BYTES + index * WaveFile.BYTES_PER_SAMPLE, Math.trunc(sample * WaveFile.FULL_SCALE), true);
        }
        return bytes;
    }

    private static ascii(view: DataView, offset: number, text: string): void {
        for (let index = 0; index < text.length; index += 1) {
            view.setUint8(offset + index, text.charCodeAt(index));
        }
    }
}
