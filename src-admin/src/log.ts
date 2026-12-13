/**
 * Turning what arrives over the socket into log lines.
 *
 * Replaces ioBroker.python's `log.ts` (MIT). That one takes apart stdout a Python process wrote and
 * js-controller re-logged under the host. The Lua engine is an ordinary Node.js adapter, so its lines
 * arrive as normal adapter log messages: `from` is the instance, the level is the real one, and the
 * text is `<instance> (<pid>) [script.lua.x] message`.
 */
import type { LogLine } from './types';

/** The tag the engine puts in front of every line it can attribute: `[script.lua.folder.name]`. */
const SCRIPT_TAG = /^\[(script\.[^\]\s]+)\] ?/;

/** A log message as the socket delivers it. */
export interface RawLog {
    message: string;
    from: string;
    ts: number;
    severity: string;
}

/** A log entry before the pane gives it its id. */
export type ParsedLog = Omit<LogLine, 'id'> & { continuation?: boolean };

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every log entry a socket message contributes; empty when it belongs to none of these instances. */
export function parseLog(raw: RawLog, instances: string[]): ParsedLog[] {
    const text = raw.message || '';
    if (!text || !instances.includes(raw.from)) {
        return [];
    }
    const body = text.replace(new RegExp(`^${escapeRegExp(raw.from)} \\(\\d+\\) `), '');
    const tag = SCRIPT_TAG.exec(body);
    return [
        {
            ts: raw.ts,
            severity: raw.severity || 'info',
            message: tag ? body.substring(tag[0].length) : body,
            script: tag ? tag[1] : undefined,
        },
    ];
}
