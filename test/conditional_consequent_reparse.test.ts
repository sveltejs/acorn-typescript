import { describe, expect, it } from 'vitest';
import { parseSource } from './utils.js';

// `a ? (p = a ? (p = ... b) : c => d) : c => d`
function nestedConsequent(depth: number): string {
	let expr = 'b';
	for (let i = 0; i < depth; i++) {
		expr = `a ? (p = ${expr}) : c => d`;
	}
	return expr;
}

describe('conditional consequent reparse', () => {
	it('parses a deeply nested parenthesized consequent within 500ms', () => {
		const depth = 25;
		const source = nestedConsequent(depth);
		const start = performance.now();
		const ast = parseSource(source);
		const elapsed = performance.now() - start;

		expect(elapsed).toBeLessThan(500);

		const statement = ast.body[0];
		if (statement.type !== 'ExpressionStatement') {
			throw new Error('expected an expression statement');
		}
		let node: any = statement.expression;
		for (let i = 0; i < depth; i++) {
			expect(node.type).toBe('ConditionalExpression');
			expect(node.test.name).toBe('a');
			expect(node.alternate.type).toBe('ArrowFunctionExpression');
			expect(node.alternate.params.map((param) => param.name)).toEqual(['c']);
			expect(node.alternate.returnType).toBeUndefined();
			expect(node.alternate.body.name).toBe('d');
			expect(node.consequent.type).toBe('AssignmentExpression');
			expect(node.consequent.left.name).toBe('p');
			node = node.consequent.right;
		}
		expect(node.type).toBe('Identifier');
		expect(node.name).toBe('b');
	});
});
