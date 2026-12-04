import { normalizePath } from 'obsidian';

export const FREE_LIMIT = 10;
export interface SourceFile { path: string; text: string }
export interface RepairOptions {
	folder: string;
	pro?: boolean;
	outputFolder?: string;
	dateFolder?: string;
	dateFormat?: string;
	occupied?: string[];
	receipts?: Record<string, string>;
}
export interface Issue { source: string; url: string; reason: string }
export interface LinkChange { source: string; label: string; url: string; target: string }
export interface Copy { source: string; path: string; text: string }
export interface RepairPlan {
	folder: string;
	copies: Copy[];
	changes: LinkChange[];
	issues: Issue[];
	blocked: string[];
	skipped: string[];
}

/** Accept vault paths. Reject traversal before normalization. */
export function safePath(value: string, allowEmpty = false): string {
	const text = typeof value === 'string' ? value.replace(/^\uFEFF/, '') : '';
	if (!text.trim() && allowEmpty) return '';
	const raw = text.trim().replace(/\\/g, '/');
	if (!raw || raw.startsWith('/') || (raw.includes(':') || [...raw].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) || raw.split('/').some((s) => s === '..' || s === '.' || s.startsWith('.'))) throw new Error('Use a vault folder path without hidden folders or traversal.');
	return normalizePath(raw);
}
export function inside(path: string, folder: string): boolean {
	if (typeof path !== 'string' || typeof folder !== 'string' || !folder) return false;
	const normPath = path.replace(/\\/g, '/');
	const normFolder = folder.replace(/\\/g, '/').replace(/\/+$/, '');
	return normFolder.length > 0 && normPath.startsWith(`${normFolder}/`);
}
function parent(path: string): string {
	const norm = path.replace(/\\/g, '/');
	const idx = norm.lastIndexOf('/');
	return idx < 0 ? '' : norm.slice(0, idx);
}
function linkPath(path: string): boolean { return !/[[\]#|^\r\n]/.test(path); }
function issue(source: string, reason: string, url = ''): Issue { return { source, url, reason }; }

function dateTarget(value: string, folder: string, format: string): string | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return null;
	const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
	if (year < 1000 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
	const name = format === 'YYYY/MM/DD' ? `${match[1]}/${match[2]}/${match[3]}` : format === 'YYYY.MM.DD' ? value.replace(/-/g, '.') : value;
	return folder ? `${folder}/${name}` : name;
}

/** Rebase a simple relative Markdown resource without moving the resource file. */
function rebase(url: string, source: string, destination: string): string {
	const srcParent = parent(source);
	const dstParent = parent(destination);
	if (/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(url) || srcParent === dstParent) return url;
	const bits = srcParent ? srcParent.split('/') : [];
	for (const part of url.split('/')) {
		if (part === '..') { if (!bits.length) return url; bits.pop(); }
		else if (part !== '.') bits.push(part);
	}
	const from = dstParent ? dstParent.split('/') : [];
	while (from.length && bits.length && from[0] === bits[0]) { from.shift(); bits.shift(); }
	return [...from.map(() => '..'), ...bits].join('/');
}

/** Front matter, fenced code, code spans, HTML comments and %% comments, left to right. Links there stay as they are. */
export function protectedSpans(text: string): { index: number; text: string }[] {
	if (typeof text !== 'string' || !text) return [];
	// Front matter can only start the text, so it is read first, without the lookbehind (iOS before 16.4 has none).
	// Group 1 never matches here; it keeps the numbers of the groups that follow (\3 and \4).
	const frontMatter = /^\uFEFF?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[^\n]*(?:\n|$)/.exec(text);
	const protectedText = /((?!))|(^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\3[ \t\r]*(?:\n|$)|(?![\s\S])))|(`+)[^`]*?\4|<!--[\s\S]*?-->|%%[\s\S]*?%%/gm;
	const spans: { index: number; text: string }[] = frontMatter ? [{ index: 0, text: frontMatter[0] }] : [];
	protectedText.lastIndex = frontMatter ? frontMatter[0].length : 0;
	for (let match = protectedText.exec(text); match; match = protectedText.exec(text)) spans.push({ index: match.index, text: match[0] });
	return spans;
}

/** Supported inline links only. Protected text is retained byte for byte. */
export function convertMarkdown(text: string, source: string, destination: string, map: Map<string, string>, dateFolder = '', dateFormat = 'YYYY-MM-DD'): { text: string; changes: LinkChange[]; issues: Issue[] } {
	if (typeof text !== 'string' || !text) return { text: typeof text === 'string' ? text : '', changes: [], issues: [] };
	const idMap = map instanceof Map ? map : new Map<string, string>();
	const changes: LinkChange[] = [], issues: Issue[] = [];
	const replace = (part: string): string => part.replace(/(!?)\[((?:\\.|[^\]\\])*)\]\(\s*(<?)([^\s<>)]*)(>?)\s*\)/g, (whole: string, embed: string, label: string, left: string, url: string, right: string, offset: number) => {
		let escapeCount = 0;
		for (let at = offset - 1; at >= 0 && part[at] === '\\'; at--) escapeCount++;
		if (escapeCount % 2 || !url) return whole;
		if (left !== (right ? '<' : '')) return whole;
		if (!/^(craftdocs|day):\/\//i.test(url)) { const at = whole.lastIndexOf(url); return whole.slice(0, at) + rebase(url, source, destination) + whole.slice(at + url.length); }
		if (embed) { issues.push(issue(source, 'Craft image link is not supported', url)); return whole; }
		let target: string | null = null;
		let reason = 'Unsupported Craft URL';
		try {
			// Chromium 120 treats this custom scheme as opaque. Parse the Craft route before its query.
			const route = /^craftdocs:\/\/open(?:\?([^#]*))?(#.*)?$/i.exec(url);
			if (/^day:\/\//i.test(url)) {
				target = dateTarget(decodeURIComponent(url.slice(6)), dateFolder, dateFormat);
				reason = 'Invalid day date';
			} else if (route) {
				const params = new URLSearchParams(route[1] ?? '');
				const page = params.get('documentId') ?? params.get('id') ?? params.get('identifier');
				const block = params.get('blockId');
				if (route[2] || (block && (page ? block.toLowerCase() !== page.toLowerCase() : !idMap.has(block.toLowerCase())))) reason = 'Block link needs manual repair';
				else {
					const id = page ?? block;
					target = id ? idMap.get(id.toLowerCase()) ?? null : null;
					reason = id ? 'Missing or ambiguous page identifier' : 'No page identifier';
				}
			}
		} catch { reason = 'Invalid Craft URL'; }
		if (!target) { issues.push(issue(source, reason, url)); return whole; }
		if (!linkPath(target) || /[|[\]\r\n]/.test(label)) { issues.push(issue(source, 'Label or path cannot form a wikilink', url)); return whole; }
		changes.push({ source, label, url, target });
		return `[[${target}|${label}]]`;
	});
	let output = '', end = 0;
	for (const span of protectedSpans(text)) {
		output += replace(text.slice(end, span.index)) + span.text;
		end = span.index + span.text.length;
	}
	output += replace(text.slice(end));
	return { text: output, changes, issues };
}

export function planRepair(files: SourceFile[], options: RepairOptions): RepairPlan {
	const folder = safePath(options.folder);
	const outputFolder = options.pro ? safePath(options.outputFolder ?? '', true) : '';
	const dateFolder = options.pro ? safePath(options.dateFolder ?? '', true) : '';
	const dateFormat = options.pro && ['YYYY-MM-DD', 'YYYY.MM.DD', 'YYYY/MM/DD'].includes(options.dateFormat ?? '') ? options.dateFormat ?? 'YYYY-MM-DD' : 'YYYY-MM-DD';
	if (outputFolder && (outputFolder === folder || inside(outputFolder, folder) || inside(folder, outputFolder))) throw new Error('The output folder must be separate from the export folder.');
	const plan: RepairPlan = { folder, copies: [], changes: [], issues: [], blocked: [], skipped: [] };
	const normalizedFiles: SourceFile[] = (Array.isArray(files) ? files : [])
		.filter((f): f is SourceFile => Boolean(f) && typeof f.path === 'string' && typeof f.text === 'string')
		.map((f) => ({ path: f.path.replace(/\\/g, '/'), text: f.text }));
	const sources = normalizedFiles.filter((f) => inside(f.path, folder) && !f.path.split('/').some((s) => s.startsWith('.')) && !/\.repaired\.md$/i.test(f.path) && !/\/Craft repair report(?: \d+)?\.md$/i.test(f.path));
	const notes = sources.filter((f) => /\.md$/i.test(f.path)).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	const outputs = new Map<string, string>();
	const occupiedList = Array.isArray(options.occupied) ? options.occupied.filter((p): p is string => typeof p === 'string').map((p) => p.replace(/\\/g, '/')) : [];
	const occupied = new Set(occupiedList.map((p) => p.toLowerCase()));
	const used = new Set<string>();
	for (const note of notes) {
		const path = normalizePath(outputFolder ? `${outputFolder}/${note.path.slice(folder.length + 1)}` : note.path.replace(/\.md$/i, '.repaired.md'));
		if (!linkPath(path)) { plan.blocked.push(`Unsupported output path: ${path}`); continue; }
		if (used.has(path.toLowerCase())) plan.blocked.push(`Duplicate output path: ${path}`);
		used.add(path.toLowerCase());
		outputs.set(note.path, path);
		if (occupied.has(path.toLowerCase())) {
			if (options.receipts?.[note.path] === path && occupiedList.includes(path)) plan.skipped.push(note.path);
			else plan.blocked.push(`Output already exists: ${path}`);
		}
	}
	const map = new Map<string, string>();
	const duplicateIds = new Set<string>();
	for (const info of sources.filter((f) => /\/info\.json$/i.test(f.path)).sort((a, b) => a.path.localeCompare(b.path))) {
		let data: unknown;
		try { data = JSON.parse(info.text.replace(/^\uFEFF/, '')) as unknown; } catch { plan.issues.push(issue(info.path, 'Invalid info.json')); continue; }
		const identifier = data && typeof data === 'object' && !Array.isArray(data) && 'identifier' in data ? data.identifier : null;
		if (typeof identifier !== 'string' || !identifier.trim()) { plan.issues.push(issue(info.path, 'Missing identifier in info.json')); continue; }
		const siblings = notes.filter((n) => parent(n.path) === parent(info.path));
		const standard = siblings.find((n) => /\/text\.md$/i.test(n.path));
		const target = standard ?? (siblings.length === 1 ? siblings[0] : undefined);
		if (!target) { plan.issues.push(issue(info.path, 'No single Markdown note for identifier')); continue; }
		const path = outputs.get(target.path);
		if (!path) continue;
		const id = identifier.trim().toLowerCase();
		if (map.has(id) || duplicateIds.has(id)) { map.delete(id); duplicateIds.add(id); plan.issues.push(issue(info.path, 'Duplicate page identifier')); }
		else map.set(id, path.replace(/\.md$/i, ''));
	}
	for (const note of notes) {
		if (plan.skipped.includes(note.path)) continue;
		const path = outputs.get(note.path);
		if (!path) continue;
		const converted = convertMarkdown(note.text, note.path, path, map, dateFolder, dateFormat);
		plan.copies.push({ source: note.path, path, text: converted.text });
		plan.changes.push(...converted.changes);
		plan.issues.push(...converted.issues);
	}
	if (!options.pro && plan.copies.length > FREE_LIMIT) plan.blocked.push(`Free limit: ${plan.copies.length} notes exceeds ${FREE_LIMIT}. Select a smaller export folder or use Pro.`);
	return plan;
}

export function reportText(plan: RepairPlan, written: string[], failures: string[] = []): string {
	const line = (s: string) => JSON.stringify(s);
	const writtenList = Array.isArray(written) ? written : [];
	const failureList = Array.isArray(failures) ? failures : [];
	return ['# Craft repair report', '', `Export folder: ${line(plan.folder)}`, `Copies written: ${writtenList.length}`, `Links in plan: ${plan.changes.length}`, `Unresolved links and metadata issues: ${plan.issues.length}`, '', '## Written copies', ...writtenList.map((p) => `- ${line(p)}`), '', '## Unresolved links and metadata issues', ...plan.issues.map((i) => `- ${line(i.source)}; ${i.reason} ${line(i.url)}`), '', '## Skipped copies', ...plan.skipped.map((s) => `- ${line(s)}`), '', '## Blocked steps and write failures', ...[...plan.blocked, ...failureList].map((s) => `- ${line(s)}`), ''].join('\n');
}
