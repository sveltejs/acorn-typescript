import { describe, expect, it } from 'vitest';
import { Parser } from 'acorn';
import { tsPlugin } from '../src/index.js';

const parser = Parser.extend(tsPlugin());

describe('decorator call arguments', () => {
	it('parses trailing commas in class and method decorator calls', () => {
		const ast = parser.parse('@D(a, b,) class X { @M(1,) method() {} }', {
			ecmaVersion: 'latest',
			sourceType: 'module'
		});
		const cls = ast.body[0] as any;
		expect(cls.decorators[0].expression.arguments.map((arg: any) => arg.name)).toEqual(['a', 'b']);
		expect(cls.body.body[0].decorators[0].expression.arguments[0].value).toBe(1);
	});

	it('rejects missing arguments', () => {
		expect(() => parser.parse('@D(a,,) class X {}', { ecmaVersion: 'latest' })).toThrow();
	});
});
