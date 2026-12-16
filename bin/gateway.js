#!/usr/bin/env node
/**
 * Multi-Agent Gateway CLI entry point.
 *
 * Usage:
 *   node bin/gateway.js [start] [--bind] [--doctor] [--port <port>] [--config <path>]
 *
 * @module bin/gateway
 */

import { enableSystemCaCertificates } from '../dist/gateway/bootstrap.js';
import { startGatewayCli } from '../dist/gateway/server.js';

enableSystemCaCertificates();
await startGatewayCli(process.argv.slice(2));
