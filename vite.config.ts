import fs from "node:fs";
import path from "node:path";
import { RollRookVite } from "@rollrook-ai/plugin-cli/vite";
import { defineConfig } from "vite";
import type { Plugin } from "vite";

/** Copies the README and its screenshots into the build, so the package the market reads carries them. */
class ReadmeAssets {
    static readonly LIST_FILES = ["README.md", "LICENSE"];

    static readonly SCREENSHOT_DIR = "screenshots";

    /**
     * @returns the Vite plugin emitting the files
     */
    static plugin(): Plugin {
        return {
            name: "meetings-readme-assets",
            apply: "build",
            generateBundle() {
                for (const name of ReadmeAssets.LIST_FILES) {
                    if (fs.existsSync(name)) {
                        this.emitFile({ type: "asset", fileName: name, source: fs.readFileSync(name) });
                    }
                }
                if (fs.existsSync(ReadmeAssets.SCREENSHOT_DIR)) {
                    for (const name of fs.readdirSync(ReadmeAssets.SCREENSHOT_DIR)) {
                        const file_path = path.join(ReadmeAssets.SCREENSHOT_DIR, name);
                        if (fs.statSync(file_path).isFile()) {
                            this.emitFile({ type: "asset", fileName: `${ReadmeAssets.SCREENSHOT_DIR}/${name}`, source: fs.readFileSync(file_path) });
                        }
                    }
                }
            },
        };
    }
}

export default defineConfig({
    base: "./",
    build: {
        target: "es2022",
    },
    plugins: [RollRookVite.plugin(), ReadmeAssets.plugin()],
});
