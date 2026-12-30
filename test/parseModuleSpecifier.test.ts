import { describe, expect, it } from 'vitest';
import { parseJsxSource, parseSource } from './utils.js';

describe('module specifier errors', () => {
	it.each([
		['import { a } from 1;', 'String literal expected. (1:18)'],
		['export { a } from 1;', 'String literal expected. (1:18)'],
		['export * from x;', 'String literal expected. (1:14)'],
		['export * as ns from 1;', 'String literal expected. (1:20)'],
		['import { a } from;', 'Expression expected. (1:17)'],
		['export { a } from;', 'Expression expected. (1:17)'],
		['export * from;', 'Expression expected. (1:13)'],
		["import { a } from\nimport { b } from 'b';", 'Expression expected. (2:0)'],
		['import { a } from\nenum E {}', 'Expression expected. (2:0)'],
		['import { a } from /src/utils.js;', 'String literal expected. (1:18)'],
		['import { a } from <any>"a";', 'String literal expected. (1:18)']
	])('reports %s', (source, message) => {
		expect(() => parseSource(source)).toThrow(message);
	});

	it('reports jsx starting instead of a module specifier', () => {
		expect(() => parseJsxSource('import { a } from <div />;')).toThrow(
			'String literal expected. (1:18)'
		);
	});

	it('still accepts string module specifiers', () => {
		expect(() => parseSource("import { a } from 'a';")).not.toThrow();
		expect(() => parseSource("export { a } from 'a';")).not.toThrow();
		expect(() => parseSource("export * from 'a';")).not.toThrow();
		expect(() => parseSource("export * as ns from 'a';")).not.toThrow();
	});
});
