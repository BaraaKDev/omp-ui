// Small Markdown-to-HTML renderer for model replies. Escape source text and link attributes
// separately, and limit links to http(s)/mailto so the result is safe for innerHTML.

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = text => text.replace(/[&<>"']/g, char => ESCAPES[char]);

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const SAFE_URL = /^(https?:\/\/|mailto:)/i;

function inline(source) {
	const stash = [];
	const keep = html => `\u0000${stash.push(html) - 1}\u0000`;
	const expand = text => text.replace(/\u0000(\d+)\u0000/g, (_, index) => stash[index]);
	const link = (url, label = url) => keep(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${expand(escapeHtml(label))}</a>`);

	// A label may contain stashed code. A destination must never consume a stash marker.
	// NUL delimits stash markers, so source text may not contain its own.
	const sourceText = source
		.replaceAll("\u0000", "")
		.replace(/(`+)(.+?)\1(?!`)/g, (_, _ticks, code) => keep(`<code>${escapeHtml(code.trim())}</code>`))
		.replace(/\[([^\]\n]+)\]\(([^)\s\u0000]+)\)/g, (match, label, url) => (SAFE_URL.test(url) ? link(url, label) : match))
		.replace(/<((?:https?:\/\/|mailto:)[^\s<>\u0000]+)>/gi, (_, url) => link(url))
		.replace(/(?<![\w"=/])https?:\/\/[^\s<>\u0000]*[^\s<>\u0000.,;:!?)\]}*_]/gi, url => link(url));
	const text = escapeHtml(sourceText)
		.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "<strong>$1</strong>")
		.replace(/(?<![\w_])__(?=\S)(.+?)(?<=\S)__(?![\w_])/g, "<strong>$1</strong>")
		.replace(/(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?!\*)/g, "<em>$1</em>")
		.replace(/(?<![\w_])_(?=\S)([^_\n]+?)(?<=\S)_(?![\w_])/g, "<em>$1</em>")
		.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "<del>$1</del>");
	return expand(text);
}

function codeBlock(code, language) {
	const label = language ? `<span class="code-lang">${escapeHtml(language)}</span>` : "";
	return `<pre class="code">${label}<button class="copy" type="button">Copy</button><code>${escapeHtml(code)}</code></pre>`;
}

const splitRow = line =>
	line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split(/(?<!\\)\|/)
		.map(cell => cell.trim().replace(/\\\|/g, "|"));

const isTableStart = (lines, at) =>
	lines[at].includes("|") && at + 1 < lines.length && lines[at + 1].includes("-") && TABLE_DIVIDER.test(lines[at + 1]) && lines[at + 1].includes("|");

const startsBlock = (lines, at) =>
	FENCE.test(lines[at]) ||
	HEADING.test(lines[at]) ||
	RULE.test(lines[at]) ||
	QUOTE.test(lines[at]) ||
	LIST_ITEM.test(lines[at]) ||
	isTableStart(lines, at);

/** Longest word a table cell keeps whole; it sets how narrow the cell's column may get. */
const CELL_WORD_MAX = 24;
/** One character of cell text as it appears in the HTML: an entity or a plain character. */
const HTML_CHAR = /&#?\w+;|[^&]/gu;

/**
 * A table's columns are never narrower than the longest word in them, so a single long word (a
 * URL, a deep path) would widen its column until the others are squeezed to a word per line.
 * Words longer than CELL_WORD_MAX get break points after each "/" or "\" and at least every
 * CELL_WORD_MAX characters; shorter ones stay whole. Only text between tags is touched.
 */
const breakLongWords = html =>
	html.replace(/(^|>)([^<]+)/g, (_, lead, text) =>
		lead +
		text.replace(/[^\s<]+/g, word => {
			const chars = word.match(HTML_CHAR);
			if (chars.length <= CELL_WORD_MAX) return word;
			let out = "";
			let run = 0;
			for (const char of chars) {
				out += char;
				run++;
				if (char === "/" || char === "\\" || run === CELL_WORD_MAX) {
					out += "<wbr>";
					run = 0;
				}
			}
			return out;
		}),
	);

const cellHtml = source => breakLongWords(inline(source));

function table(lines, start) {
	const head = splitRow(lines[start]);
	const align = splitRow(lines[start + 1]).map(cell =>
		cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "",
	);
	const cellAttr = column => (align[column] ? ` style="text-align:${align[column]}"` : "");
	let at = start + 2;
	const rows = [];
	while (at < lines.length && lines[at].trim() && lines[at].includes("|")) rows.push(splitRow(lines[at++]));
	const headHtml = head.map((cell, column) => `<th${cellAttr(column)}>${cellHtml(cell)}</th>`).join("");
	const bodyHtml = rows
		.map(row => `<tr>${head.map((_, column) => `<td${cellAttr(column)}>${cellHtml(row[column] ?? "")}</td>`).join("")}</tr>`)
		.join("");
	return [`<div class="table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`, at];
}

function list(lines, start) {
	const first = lines[start].match(LIST_ITEM);
	const indent = first[1].length;
	const ordered = /\d/.test(first[2]);
	const items = [];
	let at = start;
	while (at < lines.length) {
		const line = lines[at];
		const match = line.match(LIST_ITEM);
		if (match && match[1].length <= indent + 1 && match[1].length >= indent && /\d/.test(match[2]) === ordered) {
			items.push({ column: line.length - match[3].length, lines: [match[3]] });
			at++;
			continue;
		}
		const depth = line.length - line.trimStart().length;
		if (!line.trim()) {
			// A blank line stays in the list only when indented content or another item follows it.
			let next = at + 1;
			while (next < lines.length && !lines[next].trim()) next++;
			if (next >= lines.length) break;
			const nextDepth = lines[next].length - lines[next].trimStart().length;
			const nextItem = lines[next].match(LIST_ITEM);
			const continues = nextDepth > indent || (nextItem && nextItem[1].length === indent && /\d/.test(nextItem[2]) === ordered);
			if (!continues) break;
			// Consume the whole blank stretch without scanning ahead again for each line.
			const item = items.at(-1);
			while (at < next) item.lines.push(lines[at++].slice(item.column));
			continue;
		} else if (depth <= indent && (match || startsBlock(lines, at) || !lines[at - 1].trim())) {
			break;
		}
		const item = items[items.length - 1];
		item.lines.push(line.slice(Math.min(depth, item.column)));
		at++;
	}
	const html = items
		.map(item => {
			const task = item.lines[0].match(/^\[([ xX])\]\s+/);
			const box = task ? `<span class="task">${task[1] === " " ? "☐" : "☑"}</span> ` : "";
			if (task) item.lines[0] = item.lines[0].slice(task[0].length);
			const body = item.lines.length === 1 ? inline(item.lines[0]) : renderMarkdown(item.lines.join("\n"));
			return `<li>${box}${body}</li>`;
		})
		.join("");
	const startAttr = ordered && Number.parseInt(first[2], 10) !== 1 ? ` start="${Number.parseInt(first[2], 10)}"` : "";
	return [ordered ? `<ol${startAttr}>${html}</ol>` : `<ul>${html}</ul>`, at];
}

export function renderMarkdown(source) {
	const lines = source.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").split("\n");
	const out = [];
	let at = 0;
	while (at < lines.length) {
		const line = lines[at];
		if (!line.trim()) {
			at++;
			continue;
		}
		const fence = line.match(FENCE);
		if (fence) {
			// An unclosed fence (still streaming) runs to the end.
			const body = [];
			at++;
			while (at < lines.length && !lines[at].trim().startsWith(fence[1])) body.push(lines[at++]);
			at++;
			out.push(codeBlock(body.join("\n"), fence[2]));
			continue;
		}
		const heading = line.match(HEADING);
		if (heading) {
			out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
			at++;
			continue;
		}
		if (RULE.test(line)) {
			out.push("<hr>");
			at++;
			continue;
		}
		if (QUOTE.test(line)) {
			const quoted = [];
			while (at < lines.length && QUOTE.test(lines[at])) quoted.push(lines[at++].replace(QUOTE, ""));
			out.push(`<blockquote>${renderMarkdown(quoted.join("\n"))}</blockquote>`);
			continue;
		}
		if (isTableStart(lines, at)) {
			const [html, next] = table(lines, at);
			out.push(html);
			at = next;
			continue;
		}
		if (LIST_ITEM.test(line)) {
			const [html, next] = list(lines, at);
			out.push(html);
			at = next;
			continue;
		}
		const paragraph = [lines[at++]];
		while (at < lines.length && lines[at].trim() && !startsBlock(lines, at)) paragraph.push(lines[at++]);
		out.push(`<p>${inline(paragraph.join("\n")).replace(/\n/g, "<br>")}</p>`);
	}
	return out.join("");
}
