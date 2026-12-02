import { createTwoFilesPatch, diffLines, FILE_HEADERS_ONLY } from "diff";

export function detectLineEnding(content: string): "\r\n" | "\n" {
	const first = content.indexOf("\n");
	return first > 0 && content[first - 1] === "\r" ? "\r\n" : "\n";
}

export const normalizeToLF = (text: string): string => text.replace(/\r\n?/g, "\n");

export const restoreLineEndings = (text: string, ending: "\r\n" | "\n"): string =>
	ending === "\n" ? text : text.replace(/\n/g, ending);

export function stripBom(text: string): { bom: string; text: string } {
	return text.startsWith("\ufeff") ? { bom: "\ufeff", text: text.slice(1) } : { bom: "", text };
}

export function normalizeForFuzzyMatch(text: string): string {
	return text
		.normalize("NFKC")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/[\u2018-\u201b]/g, "'")
		.replace(/[\u201c-\u201f]/g, '"')
		.replace(/[\u2010-\u2015\u2212]/g, "-")
		.replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");
}

export interface Edit {
	oldText: string;
	newText: string;
}

export interface FuzzyMatchResult {
	found: boolean;
	index: number;
	matchLength: number;
	usedFuzzyMatch: boolean;
	contentForReplacement: string;
}

export interface AppliedEditsResult {
	baseContent: string;
	newContent: string;
}

export function fuzzyFindText(content: string, oldText: string): FuzzyMatchResult {
	let index = content.indexOf(oldText);
	if (index >= 0) {
		return { found: true, index, matchLength: oldText.length, usedFuzzyMatch: false, contentForReplacement: content };
	}
	const target = normalizeForFuzzyMatch(oldText);
	if (!target.length) {
		return { found: false, index: -1, matchLength: 0, usedFuzzyMatch: false, contentForReplacement: content };
	}
	const normalized = normalizeForFuzzyMatch(content);
	index = normalized.indexOf(target);
	return index < 0
		? { found: false, index: -1, matchLength: 0, usedFuzzyMatch: false, contentForReplacement: content }
		: { found: true, index, matchLength: target.length, usedFuzzyMatch: true, contentForReplacement: normalized };
}

function fuzzySourceColumn(line: string, column: number): number | undefined {
	const normalized = line.normalize("NFKC");
	if (normalized === line) return column;
	// Fuzzy substitutions keep the same width. Decomposition gives additive widths even when NFKC composes adjacent characters.
	const width = normalized.slice(0, column).normalize("NFKD").length;
	let sourceColumn = 0;
	let decomposedWidth = 0;
	for (const character of line) {
		if (decomposedWidth >= width) break;
		decomposedWidth += character.normalize("NFKD").length;
		sourceColumn += character.length;
	}
	if (decomposedWidth !== width) return undefined;
	// A cut can still be invalid if normalization moves combining marks across it.
	if (line.slice(0, sourceColumn).normalize("NFKC") + line.slice(sourceColumn).normalize("NFKC") !== normalized) {
		return undefined;
	}
	return sourceColumn;
}

function fuzzySourceOffset(
	content: string,
	normalized: string,
	offset: number,
	edge: "start" | "end",
): number | undefined {
	let sourceStart = 0;
	let normalizedStart = 0;
	let normalizedEnd = normalized.indexOf("\n");
	while (normalizedEnd !== -1 && normalizedEnd < offset) {
		sourceStart = content.indexOf("\n", sourceStart) + 1;
		normalizedStart = normalizedEnd + 1;
		normalizedEnd = normalized.indexOf("\n", normalizedStart);
	}
	const sourceEnd = content.indexOf("\n", sourceStart);
	// A match starting at a newline skips trimmed suffix space. A match ending there leaves that space alone.
	if (edge === "start" && offset === normalizedEnd) return sourceEnd;
	const column = fuzzySourceColumn(
		content.slice(sourceStart, sourceEnd === -1 ? content.length : sourceEnd),
		offset - normalizedStart,
	);
	return column === undefined ? undefined : sourceStart + column;
}

function countOccurrences(content: string, target: string, first: number): number {
	let count = 0;
	for (let at = first; at !== -1; at = content.indexOf(target, at + 1)) count++;
	return count;
}

export function applyEditsToNormalizedContent(content: string, edits: Edit[], path: string): AppliedEditsResult {
	return { baseContent: content, newContent: applyEditsToContent(content, edits, path) };
}

export function applyEditsToContent(content: string, edits: Edit[], path: string): string {
	const source = normalizeToLF(content);
	const ending = detectLineEnding(content);
	const normalized = edits.map(({ oldText, newText }) => ({
		oldText: normalizeToLF(oldText),
		newText: restoreLineEndings(normalizeToLF(newText), ending),
	}));
	for (const [index, edit] of normalized.entries()) {
		if (edit.oldText.length === 0) {
			throw new Error(
				normalized.length === 1
					? `oldText must not be empty in ${path}.`
					: `edits[${index}].oldText must not be empty in ${path}.`,
			);
		}
		if (!edit.oldText.isWellFormed())
			throw new Error(`edits[${index}].oldText must be well-formed Unicode in ${path}.`);
		if (!edit.newText.isWellFormed())
			throw new Error(`edits[${index}].newText must be well-formed Unicode in ${path}.`);
	}
	const fuzzy = normalizeForFuzzyMatch(source);
	const matches = normalized
		.map((edit, index) => {
			const fuzzyTarget = normalizeForFuzzyMatch(edit.oldText);
			const searched = fuzzyTarget.length ? fuzzy : source;
			const target = fuzzyTarget || edit.oldText;
			const first = searched.indexOf(target);
			const exact = source.indexOf(edit.oldText);
			const count = Math.max(countOccurrences(searched, target, first), countOccurrences(source, edit.oldText, exact));
			if (count > 1) {
				throw new Error(
					normalized.length === 1
						? `Found ${count} occurrences of the text in ${path}. Provide more context.`
						: `Found ${count} occurrences of edits[${index}] in ${path}. Each oldText must be unique.`,
				);
			}
			let start: number | undefined;
			let end: number | undefined;
			if (exact !== -1) {
				start = exact;
				end = exact + edit.oldText.length;
			} else if (first !== -1) {
				start = fuzzySourceOffset(source, fuzzy, first, "start");
				end = fuzzySourceOffset(source, fuzzy, first + target.length, "end");
			}
			if (start === undefined || end === undefined) {
				throw new Error(
					normalized.length === 1
						? `Could not find the exact text in ${path}.`
						: `Could not find edits[${index}] in ${path}.`,
				);
			}
			return { index, start, end, newText: edit.newText };
		})
		.sort((a, b) => a.start - b.start);
	for (let index = 1; index < matches.length; index++) {
		const left = matches[index - 1]!;
		const right = matches[index]!;
		if (left.end > right.start) {
			throw new Error(`edits[${left.index}] and edits[${right.index}] overlap in ${path}.`);
		}
	}
	const crlfOffsets = Array.from(content.matchAll(/\r\n/g), (match, index) => match.index - index);
	let skipped = 0;
	const sourceOffset = (offset: number) => {
		while ((crlfOffsets[skipped] ?? Infinity) < offset) skipped++;
		return offset + skipped;
	};
	let previousEnd = 0;
	const parts: string[] = [];
	for (const { start, end, newText } of matches) {
		parts.push(content.slice(previousEnd, sourceOffset(start)), newText);
		previousEnd = sourceOffset(end);
	}
	const newContent = parts.join("") + content.slice(previousEnd);
	if (normalizeToLF(newContent) === source) {
		throw new Error(
			normalized.length === 1
				? `No changes made to ${path}. The replacement produced identical content.`
				: `No changes made to ${path}. The replacements produced identical content.`,
		);
	}
	return newContent;
}

export function generateUnifiedPatch(path: string, oldContent: string, newContent: string, contextLines = 4): string {
	return createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
		context: contextLines,
		headerOptions: FILE_HEADERS_ONLY,
	});
}

export function generateDiffString(
	oldContent: string,
	newContent: string,
	contextLines = 4,
): { diff: string; firstChangedLine: number | undefined } {
	const parts = diffLines(oldContent, newContent);
	const width = String(Math.max(oldContent.split("\n").length, newContent.split("\n").length)).length;
	const result: string[] = [];
	let oldLine = 1;
	let newLine = 1;
	let firstChangedLine: number | undefined;
	const ellipsis = () => result.push(` ${" ".repeat(width)} ...`);
	const context = (lines: readonly string[]) => {
		for (const line of lines) {
			result.push(` ${String(oldLine++).padStart(width, " ")} ${line}`);
			newLine++;
		}
	};
	for (const [index, part] of parts.entries()) {
		const lines = part.value.split("\n");
		if (lines.at(-1) === "") lines.pop();
		if (part.added || part.removed) {
			firstChangedLine ??= newLine;
			for (const line of lines) {
				result.push(
					`${part.added ? "+" : "-"}${String(part.added ? newLine++ : oldLine++).padStart(width, " ")} ${line}`,
				);
			}
			continue;
		}
		const before = !!(parts[index - 1]?.added || parts[index - 1]?.removed);
		const after = !!(parts[index + 1]?.added || parts[index + 1]?.removed);
		if (!before && !after) {
			oldLine += lines.length;
			newLine += lines.length;
			continue;
		}
		if (before && after && lines.length <= contextLines * 2) {
			context(lines);
			continue;
		}
		const leading = before ? lines.slice(0, contextLines) : [];
		const skipped = before
			? lines.length - leading.length - (after ? lines.slice(lines.length - contextLines).length : 0)
			: Math.max(0, lines.length - contextLines);
		const trailing = after ? lines.slice(before ? lines.length - contextLines : skipped) : [];
		context(leading);
		if ((before && after) || skipped > 0) {
			ellipsis();
			oldLine += skipped;
			newLine += skipped;
		}
		context(trailing);
	}
	return { diff: result.join("\n"), firstChangedLine };
}
