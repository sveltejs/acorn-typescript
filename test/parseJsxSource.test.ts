import { describe, expect, it } from 'vitest';
import { parseJsxSource } from './utils.js';

function parseJsxText(text: string): string {
	const source = `const element = <div>${text}</div>;`;
	const program = parseJsxSource(source) as any;
	const declaration = program.body[0].declarations[0];
	const element = declaration.init;
	return element.children[0].value;
}

describe('JSX entity decoding', () => {
	it('leaves inherited constructor names untouched', () => {
		expect(parseJsxText('&constructor;')).toBe('&constructor;');
	});

	it('leaves out-of-range code points untouched', () => {
		expect(parseJsxText('&#x110000;')).toBe('&#x110000;');
	});

	it('continues to decode named and basic-plane entities', () => {
		expect(parseJsxText('&amp;')).toBe('&');
		expect(parseJsxText('&nbsp;')).toBe('\u00a0');
		expect(parseJsxText('&#x41;')).toBe('A');
		expect(parseJsxText('&#65;')).toBe('A');
	});
});

describe('generic arrow functions in JSX', () => {
	function arrowTypeParameter(source: string): any {
		const program = parseJsxSource(source) as any;
		return program.body[0].declarations[0].init.typeParameters.params[0];
	}

	it('accepts a single type parameter with a default', () => {
		const param = arrowTypeParameter('const identity = <T = string>(value: T): T => value;');
		expect(param.default.type).toBe('TSStringKeyword');
	});

	it('still reserves a bare single type parameter', () => {
		expect(() => parseJsxSource('const identity = <T>(value: T): T => value;')).toThrow(
			/trailing comma/
		);
	});
});

describe('closing tag at the start of an expression', () => {
	it.each([
		['x = </>;', 'Unexpected token (1:5)'],
		['x = </a>;', 'Unexpected token (1:5)'],
		['function f() { x = </>; }', 'Unexpected token (1:20)']
	])('throws a syntax error for %s', (source, message) => {
		expect(() => parseJsxSource(source)).toThrow(SyntaxError);
		expect(() => parseJsxSource(source)).toThrow(message);
	});

	it('keeps the control case a syntax error', () => {
		expect(() => parseJsxSource('f(</>);')).toThrow(SyntaxError);
		expect(() => parseJsxSource('f(</>);')).toThrow('Unexpected token (1:3)');
	});
});
