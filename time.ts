/**
 * Wall-clock labels for the tool cards: the Ctrl+O `start → end` row and the collapsed
 * row's trailing duration.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const pad = (value: number) => String(value).padStart(2, "0");

function sameDay(left: Date, right: Date): boolean {
	return (
		left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate()
	);
}

function timeLabel(at: Date, seconds: boolean): string {
	const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
	return seconds ? `${time}:${pad(at.getSeconds())}` : time;
}

function dateTimeLabel(at: Date, seconds: boolean): string {
	return `${MONTHS[at.getMonth()]} ${at.getDate()} ${timeLabel(at, seconds)}`;
}

/** `14:32`, or `Nov 29 14:32` when the day is not today. `seconds` adds `:05`. */
export function clockLabel(at: Date, seconds = false): string {
	return sameDay(at, new Date()) ? timeLabel(at, seconds) : dateTimeLabel(at, seconds);
}

/**
 * A start → end pair. The end repeats the date only when the range crossed
 * into another day; the start follows the not-today rule on its own.
 */
export function clockRange(start: Date, end: Date, seconds: boolean): string {
	const endLabel = sameDay(start, end) ? timeLabel(end, seconds) : dateTimeLabel(end, seconds);
	return `${clockLabel(start, seconds)} → ${endLabel}`;
}

/**
 * An elapsed span: `7.5s` under ten seconds, `42s` under a minute, `2m 5s`
 * beyond. Seconds under a minute read like the thinking label: one decimal
 * below 10s. Negative spans (skewed clocks) clamp to zero.
 */
export function durationLabel(ms: number): string {
	const seconds = Math.max(0, ms) / 1000;
	if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
	const total = Math.round(seconds);
	const minutes = Math.floor(total / 60);
	return `${minutes}m ${total - minutes * 60}s`;
}
