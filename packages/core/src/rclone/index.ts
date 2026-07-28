/**
 * rclone integration — the typed rc client, the supervised `rclone rcd` process, and the pure
 * builders that turn vault definitions into `RCLONE_CONFIG_*` environment variables.
 *
 * Every fact this barrel's modules encode was verified against the real rclone v1.74.4 rather
 * than taken from documentation; the specifics are recorded in each file's header.
 */

export * from './types.js';
export * from './redact.js';
export * from './obscure.js';
export * from './env.js';
export * from './RcClient.js';
export * from './RcloneDaemon.js';
