// logs and answers Gemini API calls: generateContent / streamGenerateContent
import http from 'node:http';
import fs from 'node:fs';
const port = Number(process.argv[2] ?? 4600),
	log = process.argv[3] ?? 'gem.log';
http
	.createServer((q, s) => {
		let b = '';
		q.on('data', (d) => (b += d));
		q.on('end', () => {
			fs.appendFileSync(log, `${q.method} ${q.url} ${b.length}\n${b.slice(0, 200000)}\n---\n`);
			s.setHeader('content-type', 'application/json');
			if (!/enerateContent/.test(q.url)) return s.end(JSON.stringify({ models: [] }));
			let r = {};
			try {
				r = JSON.parse(b);
			} catch {}
			const c = r.contents ?? [],
				flat = JSON.stringify(c),
				last = c[c.length - 1],
				isRes = JSON.stringify(last ?? {}).includes('functionResponse');
			const decl = (r.tools ?? []).flatMap((t) => t.functionDeclarations ?? []),
				sh = decl.find((d) => /run_command|shell|bash/.test(d.name));
			const run = flat.match(/RUN:(.+?)(?:\\n|"|<)/);
			let part;
			if (run && sh && !isRes && !flat.includes('functionResponse')) {
				const p = sh.parameters?.properties ?? sh.parametersJsonSchema?.properties ?? {};
				const a = {};
				for (const k of Object.keys(p)) {
					if (/command/i.test(k) && !/id|status/i.test(k)) a[k] = run[1].replace(/\\\\/g, '\\');
					else if (/cwd/i.test(k)) a[k] = process.env.CWD ?? '/tmp';
					else if (/wait|timeout|ms$/i.test(k)) a[k] = 5000;
					else if (/summary|action/i.test(k)) a[k] = 'run command';
				}
				part = { functionCall: { name: sh.name, args: a } };
			} else
				part = {
					text: isRes
						? 'TOOL:' + JSON.stringify(last).slice(0, 500)
						: 'WORDS:' + [...new Set(flat.match(/KOLIBRI-\d+/g) ?? [])].join(','),
				};
			const o = {
				candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
				usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
				modelVersion: 'mock',
			};
			if (/stream/.test(q.url)) {
				s.setHeader('content-type', 'text/event-stream');
				s.end(`data: ${JSON.stringify(o)}\n\n`);
			} else s.end(JSON.stringify(o));
		});
	})
	.listen(port, '127.0.0.1');
