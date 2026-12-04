import { afterEach, describe, it, expect, vi } from 'vitest';
import { safePath, inside, protectedSpans, planRepair, convertMarkdown, reportText } from '../src/repair';
import { budget } from './time-scale';

const url = 'craftdocs://open?documentId=page';
const link = `[Page](${url})`;
const map = new Map([['page', 'Export/Page.repaired']]);
afterEach(() => vi.unstubAllGlobals());

describe('path protection', () => {
	for (const path of ['../Export', 'Export/../Other', '/Export', 'C:\\Export', '.obsidian', 'Export/.git', 'Export/./Note', 'Export\u0000']) it(`rejects ${JSON.stringify(path)}`, () => expect(() => safePath(path)).toThrow());
	it('normalizes slashes', () => expect(safePath(' Export\\Folder// ')).toBe('Export/Folder'));
	it('rejects overlapping output roots', () => {
		for (const output of ['Export', 'Export/Copies', 'Root']) expect(() => planRepair([], { folder: output === 'Root' ? 'Root/Export' : 'Export', pro: true, outputFolder: output })).toThrow('separate');
	});
});
describe('Markdown protection', () => {
	it('resolves Craft routes when URL.hostname is empty in Chromium 120', () => {
		vi.stubGlobal('URL', class OpaqueUrl {
			protocol = 'craftdocs:';
			hostname = '';
			pathname = '//open';
			hash = '';
			searchParams = new URLSearchParams('documentId=page');
		});
		expect(convertMarkdown(link, 'Export/Note.md', 'Export/Note.repaired.md', map).text).toBe('[[Export/Page.repaired|Page]]');
	});
	it('repairs links outside fenced code only', () => {
		const text = `${link}\n\n\`\`\`md\n${link}\n\`\`\`\n${link}`;
		const out = convertMarkdown(text, 'Export/Note.md', 'Export/Note.repaired.md', map);
		expect(out.text).toBe(`[[Export/Page.repaired|Page]]\n\n\`\`\`md\n${link}\n\`\`\`\n[[Export/Page.repaired|Page]]`);
		expect(out.changes).toHaveLength(2);
	});
	it('keeps unclosed fences intact', () => {
		const text = '```md\n'+link+'\n';
		expect(convertMarkdown(text, 'Export/Note.md', 'Export/Note.repaired.md', map).text).toBe(text);
	});
	it('keeps CRLF code fences intact', () => {
		const text = '```md\r\n'+link+'\r\n```\r\n';
		expect(convertMarkdown(text, 'Export/Note.md', 'Export/Note.repaired.md', map).text).toBe(text);
	});
	it('keeps CRLF around links', () => {
		expect(convertMarkdown(`Title\r\n${link}\r\n`, 'Export/Note.md', 'Export/Note.repaired.md', map).text).toBe('Title\r\n[[Export/Page.repaired|Page]]\r\n');
	});
	it('keeps an escaped Markdown link intact', () => {
		const text = '\\'+link;
		expect(convertMarkdown(text, 'Export/Note.md', 'Export/Note.repaired.md', map).text).toBe(text);
	});
	it('keeps an empty Markdown destination intact in Pro output', () => {
		expect(convertMarkdown('[]()', 'Export/Note.md', 'Copies/Note.md', map).text).toBe('[]()');
	});
	it('preserves unhandled reference and HTML syntax', () => {
		const text = `[Page][id]\n[id]: ${url}\n<a href="${url}">Page</a>`;
		expect(convertMarkdown(text, 'a', 'a', map).text).toBe(text);
	});
	it('reports missing urls without inventing links', () => {
		const plan = planRepair([{ path: 'Export/Page.md', text: link }], { folder: 'Export' });
		const report = reportText(plan, ['Export/Page.repaired.md'], ['disk failure']);
		expect(report).toContain(url);
		expect(report).toContain('disk failure');
		expect(report).toContain('Copies written: 1');
	});
	it('retains code in a large input', () => {
		const text = ('```md\n'+link+'\n```\n').repeat(2000);
		expect(convertMarkdown(text, 'Export/Page.md', 'Export/Page.repaired.md', map).text).toBe(text);
	}, budget(30000));
});
describe('defensive edge cases', () => {
	it('handles non-string and UTF-8 BOM inputs in safePath and inside', () => {
		expect(safePath(null as unknown as string, true)).toBe('');
		expect(() => safePath(undefined as unknown as string)).toThrow();
		expect(safePath('\uFEFFExport\\Sub')).toBe('Export/Sub');
		expect(inside('Export\\Sub\\Note.md', 'Export\\Sub\\')).toBe(true);
		expect(inside(null as unknown as string, 'Export')).toBe(false);
		expect(inside('Export/Note.md', '')).toBe(false);
	});
	it('protects UTF-8 BOM front matter and handles empty or non-string text', () => {
		expect(protectedSpans(null as unknown as string)).toEqual([]);
		expect(convertMarkdown(null as unknown as string, 'a.md', 'b.md', map)).toEqual({ text: '', changes: [], issues: [] });
		const bomFrontMatter = `\uFEFF---\r\nlink: "${url}"\r\n---\r\n${link}`;
		const out = convertMarkdown(bomFrontMatter, 'Export/Note.md', 'Export/Note.repaired.md', map);
		expect(out.text).toBe(`\uFEFF---\r\nlink: "${url}"\r\n---\r\n[[Export/Page.repaired|Page]]`);
		expect(out.changes).toHaveLength(1);
	});
	it('rebases relative links cleanly when source or destination is at vault root', () => {
		const out = convertMarkdown('![Pic](assets/pic.png)', 'Note.md', 'Copies/Note.md', map);
		expect(out.text).toBe('![Pic](../assets/pic.png)');
		const toRoot = convertMarkdown('![Pic](assets/pic.png)', 'Export/Note.md', 'Note.md', map);
		expect(toRoot.text).toBe('![Pic](Export/assets/pic.png)');
	});
	it('parses UTF-8 BOM info.json, normalizes Windows paths, and skips malformed entries', () => {
		const files = [
			null as unknown as { path: string; text: string },
			{ path: 'Export\\Page.textbundle\\info.json', text: '\uFEFF{"identifier":"page"}' },
			{ path: 'Export\\Page.textbundle\\text.md', text: link },
		];
		const plan = planRepair(files, { folder: 'Export' });
		expect(plan.issues).toEqual([]);
		expect(plan.copies).toHaveLength(1);
		expect(plan.copies[0]?.text).toBe('[[Export/Page.textbundle/text.repaired|Page]]');
	});
	it('handles non-array written and failures lists in reportText', () => {
		const plan = planRepair([], { folder: 'Export' });
		const report = reportText(plan, null as unknown as string[], null as unknown as string[]);
		expect(report).toContain('Copies written: 0');
	});
});
