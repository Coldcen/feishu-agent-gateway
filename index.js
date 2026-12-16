/**
 * Feishu channel for DeepSeek Harness & Standalone Multi-Agent Gateway.
 *
 * Thin runtime entry point that forwards to the compiled TypeScript output in `./dist/index.js`.
 *
 * @module dsh-plugin-feishu
 */

export { apply, Config, inject, name } from './dist/index.js';
