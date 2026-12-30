import { describe, expect, it } from 'vitest';
import { parseSource } from './utils.js';

describe('module specifier errors', () => {
	it.each([
		['import { a } from 1;', 'String literal expected. (1:18)'],
		['export { a } from 1;', 'String literal expected. (1:18)'],
		['export * from x;', 'String literal expected. (1:14)'],
		['export * as ns from 1;', 'String literal expected. (1:20)'],
		['import { a } from;', 'Expression expected. (1:17)'],
		['export { a } from;', 'Expression expected. (1:17)'],
		['export * from;', 'Expression expected. (1:13)']
	])('reports %s', (source, message) => {
		expect(() => parseSource(source)).toThrow(message);
	});

	it('still accepts string module specifiers', () => {
		expect(() => parseSource("import { a } from 'a';")).not.toThrow();
		expect(() => parseSource("export { a } from 'a';")).not.toThrow();
		expect(() => parseSource("export * from 'a';")).not.toThrow();
		expect(() => parseSource("export * as ns from 'a';")).not.toThrow();
	});
});
