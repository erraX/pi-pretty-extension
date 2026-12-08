/**
 * ANSI-aware width, truncation and wrapping for the card rows, matching
 * pi-tui's accounting on the glyphs the cards use: ASCII, box drawing, block
 * elements and geometric shapes are one cell, Nerd Font private-use glyphs
 * are one cell, CJK and astral planes (emoji) are two.
 */

export function visibleWidth(text: string): number {
	let width = 0;
	let index = 0;
	while (index < text.length) {
		const ansi = ansiLength(text, index);
		if (ansi > 0) {
			index += ansi;
			continue;
		}
		const code = text.codePointAt(index) ?? 0;
		width += charWidth(code);
		index += code > 0xffff ? 2 : 1;
	}
	return width;
}

/** Cut at `width` cells, copying escape sequences through without splitting one. */
export function truncateToWidth(text: string, width: number, ellipsis = "…", pad = false): string {
	const textWidth = visibleWidth(text);
	if (textWidth <= width) return pad ? text + " ".repeat(width - textWidth) : text;
	const ellipsisWidth = visibleWidth(ellipsis);
	const budget = Math.max(0, width - ellipsisWidth);
	let used = 0;
	let result = "";
	let index = 0;
	while (index < text.length) {
		const ansi = ansiLength(text, index);
		if (ansi > 0) {
			result += text.slice(index, index + ansi);
			index += ansi;
			continue;
		}
		const code = text.codePointAt(index) ?? 0;
		const size = charWidth(code);
		if (used + size > budget) break;
		result += String.fromCodePoint(code);
		used += size;
		index += code > 0xffff ? 2 : 1;
	}
	// A cut through painted segments leaves the last color open; close it.
	if (ellipsis && result.includes("\x1b[")) return `${result}\x1b[0m${ellipsis}\x1b[0m`;
	return result + ellipsis;
}

/** Wrap at `width` cells, preferring spaces, ANSI-aware. */
export function wrapTextWithAnsi(text: string, width: number): string[] {
	if (width <= 0) return [text];
	if (visibleWidth(text) <= width) return [text];
	const lines: string[] = [];
	let remaining = text;
	while (visibleWidth(remaining) > width) {
		let cut = cutPoint(remaining, width);
		// Prefer the last space inside the budget, but not one escape-adjacent.
		const window = remaining.slice(0, cut);
		const space = window.lastIndexOf(" ");
		if (space > 0 && visibleWidth(window.slice(0, space)) >= width / 3) {
			cut = space;
			lines.push(remaining.slice(0, cut));
			remaining = remaining.slice(cut + 1);
		} else {
			lines.push(remaining.slice(0, cut));
			remaining = remaining.slice(cut);
		}
	}
	if (remaining) lines.push(remaining);
	return lines;
}

/** UTF-16 offset at which `width` cells are consumed, copying escape sequences through. */
function cutPoint(text: string, width: number): number {
	let used = 0;
	let index = 0;
	while (index < text.length) {
		const ansi = ansiLength(text, index);
		if (ansi > 0) {
			index += ansi;
			continue;
		}
		const code = text.codePointAt(index) ?? 0;
		const size = charWidth(code);
		if (used + size > width) break;
		used += size;
		index += code > 0xffff ? 2 : 1;
	}
	return index;
}

/** Length of the CSI sequence starting at `index`, or 0 when none starts there. */
function ansiLength(text: string, index: number): number {
	if (text.charCodeAt(index) !== 0x1b || text.charCodeAt(index + 1) !== 0x5b) return 0;
	let end = index + 2;
	while (end < text.length) {
		const code = text.charCodeAt(end);
		if (code >= 0x40 && code <= 0x7e) return end - index + 1;
		end++;
	}
	return text.length - index;
}

export function charWidth(code: number): number {
	if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0;
	if (code >= 0x20 && code <= 0x7e) return 1;
	// Latin, punctuation: one cell, soft hyphen excepted.
	if (code >= 0xa0 && code <= 0x2ff) return code === 0xad ? 0 : 1;
	// Arrows, box drawing, block elements, geometric shapes: one cell.
	if (code >= 0x2010 && code <= 0x2bff) {
		if (code >= 0x2028 && code <= 0x202e) return 0;
		if (code >= 0x2060 && code <= 0x206f) return 0;
		if (code >= 0x20d0 && code <= 0x20ff) return 0;
		return 1;
	}
	// Combining marks join the previous glyph.
	if (code >= 0x0300 && code <= 0x036f) return 0;
	// Nerd Font icons live in the private use area and render single-width.
	if (code >= 0xe000 && code <= 0xf8ff) return 1;
	// CJK ideographs, kana and fullwidth forms: two cells.
	if (code >= 0x3040 && code <= 0x3096) return 2;
	if (code >= 0x30a0 && code <= 0x30ff) return 2;
	if (code >= 0x4e00 && code <= 0x9fff) return 2;
	if (code >= 0xff01 && code <= 0xff60) return 2;
	// Astral planes (emoji included) draw double-width.
	if (code > 0xffff) return 2;
	return 1;
}
