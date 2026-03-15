/**
 * Structured logger for behemoth-researcher.
 * Wraps pino with a fixed service name and consistent JSON output.
 */

import pino from 'pino';

export const logger = pino({
  name: 'behemoth-researcher',
  level: process.env.LOG_LEVEL ?? 'info',
  timestamp: pino.stdTimeFunctions.isoTime,
  base: { service: 'behemoth-researcher' },
});

export default logger;
